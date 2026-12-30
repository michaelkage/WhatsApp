import { and, asc, desc, eq, or, sql } from "drizzle-orm";
import { BufferJSON, type WAMessage } from "@whiskeysockets/baileys";
import { db, pool } from "../db/index.js";
import { accountSettings, aiActivity, aiOutputs, automationRuleRuns, automationRules, chats, messageJobs, messages, messageReactions, outboundMessages } from "../db/schema.js";
import { draftReplyDetailed } from "../ai/drafter.js";
import { summarizeThresholdGroup } from "../ai/summarizer.js";
import { extractMessageText, messageTimestampSeconds } from "./text.js";
import { getSocket } from "./socket.js";
import { evaluateSendPolicy } from "./send-policy.js";
import { sendOutboundMessage } from "./outbound.js";
import { evaluateAutomationRules } from "./automation-engine.js";
import { extractMediaDetails } from "./media.js";
const MAX_AGE_MS = 2 * 60_000;
type GroupInfo = { name: string; canSend: boolean; participantNames: Map<string, string>; expires: number };
const groupNameCache = new Map<string, GroupInfo>();
let workerTimer: NodeJS.Timeout | null = null;
let workerBusy = false;
let workerDrain: Promise<void> | null = null;
let lastJobCleanupAt = 0;
let lastSelfHealAt = 0;
const pendingEnqueueWrites = new Set<Promise<void>>();
const WORKER_CONCURRENCY = 3;
const MAX_JOB_PAYLOAD_BYTES = 512 * 1024;
const MAX_JOB_ATTEMPTS = 5;
const MESSAGE_JOB_ENQUEUE_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;
function isOwnDirectChat(jid: string): boolean {
  if (jid.endsWith("@g.us") || jid === "status@broadcast") return false;
  const user = getSocket()?.user as unknown as Record<string, unknown> | undefined;
  if (!user) return false;
  const normalize = (value: unknown) => String(value ?? "").trim().toLowerCase().replace(/:\d+@/, "@");
  const ownJids = [user.id, user.lid, user.phoneNumber].filter(Boolean).map(normalize);
  return ownJids.includes(normalize(jid));
}


let lastInboundTelemetryWriteAt = 0;

function recordLiveInboundMessage(): void {
  const now = Date.now();
  if (now - lastInboundTelemetryWriteAt < 15_000) return;
  lastInboundTelemetryWriteAt = now;
  const receivedAt = new Date(now);
  void db.insert(accountSettings).values({
    id: "default", lastMessageReceivedAt: receivedAt, updatedAt: receivedAt
  }).onConflictDoUpdate({
    target: accountSettings.id,
    set: { lastMessageReceivedAt: receivedAt, updatedAt: receivedAt }
  }).catch((error) => console.error("Could not update last inbound message time", error));
}

export function enqueueIncomingMessage(message: WAMessage): void {
  const id = message.key.id;
  const chatJid = message.key.remoteJid;
  if (!id || !chatJid || chatJid === "status@broadcast") return;
  if (message.key.fromMe !== true) recordLiveInboundMessage();
  const payload = JSON.stringify(message, BufferJSON.replacer);
  const payloadBytes = Buffer.byteLength(payload, "utf8");
  const write = (async () => {
    if (payloadBytes > MAX_JOB_PAYLOAD_BYTES) {
      await pool.query(`
        INSERT INTO inbound_message_receipts
          (chat_jid,message_id,source,status,payload_bytes,last_error)
        VALUES ($1,$2,'NOTIFY','REJECTED',$3,'Payload exceeded the durable queue size limit.')
        ON CONFLICT (chat_jid,message_id) DO UPDATE SET
          status='REJECTED', payload_bytes=EXCLUDED.payload_bytes,
          last_error=EXCLUDED.last_error
      `, [chatJid,id,payloadBytes]);
      console.error("Incoming WhatsApp event rejected by the durable queue size limit", { payloadBytes });
      return;
    }
    for (let attempt = 0; attempt <= MESSAGE_JOB_ENQUEUE_RETRY_DELAYS_MS.length; attempt++) {
      let client: import("pg").PoolClient | null = null;
      try {
        client = await pool.connect();
        await client.query("BEGIN");
        await client.query(`
          INSERT INTO inbound_message_receipts (chat_jid,message_id,source,status,payload_bytes)
          VALUES ($1,$2,'NOTIFY','CAPTURED',$3)
          ON CONFLICT (chat_jid,message_id) DO NOTHING
        `, [chatJid,id,payloadBytes]);
        const queued = await client.query(`
          INSERT INTO message_jobs (id,payload,status,attempts,available_at,created_at,updated_at)
          VALUES ($1,$2,'PENDING',0,now(),now(),now())
          ON CONFLICT (id) DO NOTHING
          RETURNING id
        `, [id,payload]);
        if (queued.rowCount) {
          await client.query(`
            UPDATE inbound_message_receipts
            SET status='QUEUED', queued_at=now(), attempts=0, last_error=NULL
            WHERE chat_jid=$1 AND message_id=$2
          `, [chatJid,id]);
        }
        await client.query("COMMIT");
        return;
      } catch (error) {
        if (client) await client.query("ROLLBACK").catch(() => undefined);
        if (attempt === MESSAGE_JOB_ENQUEUE_RETRY_DELAYS_MS.length) {
          console.error("Could not persist incoming WhatsApp event after retries", {
            attempts: attempt + 1, error
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, MESSAGE_JOB_ENQUEUE_RETRY_DELAYS_MS[attempt]));
      } finally {
        client?.release();
      }
    }
  })().catch((error) => {
    console.error("Inbound receipt persistence failed unexpectedly", { error });
  });
  pendingEnqueueWrites.add(write);
  void write.finally(() => pendingEnqueueWrites.delete(write));
}

async function claimMessageJob(): Promise<{ id: string; payload: string; attempts: number } | null> {
  const result = await pool.query<{ id: string; payload: string; attempts: number }>(`
    WITH candidate AS (
      SELECT id FROM message_jobs
      WHERE status = 'PENDING' AND available_at <= now()
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE message_jobs AS job
    SET status = 'PROCESSING', locked_at = now(),
        attempts = job.attempts + 1, updated_at = now()
    FROM candidate
    WHERE job.id = candidate.id
    RETURNING job.id, job.payload, job.attempts
  `);
  return result.rows[0] ?? null;
}

async function processMessageJob(job: { id: string; payload: string; attempts: number }): Promise<void> {
  const lease = setInterval(() => {
    void db.update(messageJobs).set({ lockedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(messageJobs.id, job.id), eq(messageJobs.status, "PROCESSING")))
      .catch((error) => console.error("Could not renew message job lease", { messageId: job.id, error }));
  }, 30_000);
  lease.unref();
  let receiptChatJid: string | null = null;
  try {
    const message = JSON.parse(job.payload, BufferJSON.reviver) as WAMessage;
    receiptChatJid = message.key.remoteJid ?? null;
    await processIncomingMessage(message);
    await db.update(messageJobs).set({
      status: "COMPLETED", lockedAt: null, lastError: null, updatedAt: new Date()
    }).where(eq(messageJobs.id, job.id));
    await pool.query(`
      UPDATE inbound_message_receipts
      SET status='HANDLED', handled_at=now(), attempts=$3, last_error=NULL
      WHERE chat_jid=$1 AND message_id=$2
    `, [message.key.remoteJid, job.id, job.attempts]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown processing error";
    const terminal = job.attempts >= MAX_JOB_ATTEMPTS;
    const delayMs = Math.min(5 * 60_000, 1_000 * 2 ** Math.min(job.attempts, 8));
    await pool.query(`
      UPDATE message_jobs
      SET status = $2,
          available_at = CASE WHEN $2 = 'PENDING' THEN now() + ($3 * interval '1 millisecond') ELSE available_at END,
          locked_at = NULL, last_error = $4, updated_at = now()
      WHERE id = $1
    `, [job.id, terminal ? "FAILED" : "PENDING", delayMs, message.slice(0, 1000)]);
    await pool.query(`
      UPDATE inbound_message_receipts
      SET status=$2, attempts=$3, last_error=$4
      WHERE message_id=$1 AND chat_jid=$5
    `, [job.id, terminal ? "FAILED" : "QUEUED", job.attempts, message.slice(0, 500), receiptChatJid]).catch(() => undefined);
    console.error("Durable WhatsApp message job failed", { attempt: job.attempts, terminal, error });
  } finally {
    clearInterval(lease);
  }
}

async function drainMessageJobs(): Promise<void> {
  if (!getSocket()) return;
  if (Date.now() - lastSelfHealAt >= 60_000) {
    lastSelfHealAt = Date.now();
    try {
      const healed = await pool.query(`
        WITH candidates AS (
          SELECT id FROM message_jobs
          WHERE status='FAILED' AND self_heal_attempts < 2
            AND updated_at < now() - interval '15 minutes'
            AND created_at > now() - interval '48 hours'
          ORDER BY updated_at ASC FOR UPDATE SKIP LOCKED LIMIT 8
        )
        UPDATE message_jobs AS job
        SET status='PENDING', attempts=0, available_at=now(), locked_at=NULL,
            self_heal_attempts=job.self_heal_attempts+1, updated_at=now()
        FROM candidates WHERE job.id=candidates.id RETURNING job.id
      `);
      if (healed.rowCount) {
        await pool.query(`UPDATE inbound_message_receipts SET status='QUEUED', last_error=NULL
          WHERE message_id = ANY($1::text[]) AND status='FAILED'`,
          [healed.rows.map((row: {id:string})=>row.id)]);
        console.info("Self-healing requeued failed inbound messages", { count: healed.rowCount });
      }
    } catch (error) { console.error("Self-healing queue sweep failed", error); }
  }
  if (Date.now() - lastJobCleanupAt > 6 * 60 * 60_000) {
    lastJobCleanupAt = Date.now();
    await pool.query(`DELETE FROM message_jobs WHERE (status = 'COMPLETED' AND updated_at < now() - interval '7 days') OR (status = 'FAILED' AND updated_at < now() - interval '30 days')`);
    await pool.query(`DELETE FROM inbound_message_receipts WHERE received_at < now() - interval '90 days'`);
  }
  if (workerBusy) return workerDrain ?? undefined;
  workerBusy = true;
  workerDrain = (async () => {
    try {
      const jobs: Array<{ id: string; payload: string; attempts: number }> = [];
      for (let i = 0; i < WORKER_CONCURRENCY; i++) {
        const job = await claimMessageJob();
        if (!job) break;
        jobs.push(job);
      }
      await Promise.all(jobs.map(processMessageJob));
    } finally {
      workerBusy = false;
      workerDrain = null;
    }
  })();
  return workerDrain;
}

export async function startMessageWorker(): Promise<void> {
  if (workerTimer) return;
  await pool.query(`
    UPDATE message_jobs SET status = 'PENDING', locked_at = NULL, updated_at = now()
    WHERE status = 'PROCESSING' AND locked_at < now() - interval '5 minutes'
  `);
  workerTimer = setInterval(() => {
    void drainMessageJobs().catch((error) => console.error("Message queue poll failed", error));
  }, 1_000);
  workerTimer.unref();
  void drainMessageJobs().catch((error) => console.error("Initial message queue drain failed", error));
}

export async function stopMessageWorker(): Promise<void> {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
  if (pendingEnqueueWrites.size) await Promise.all([...pendingEnqueueWrites]);
  if (workerDrain) await workerDrain;
}
export async function refreshGroupParticipantNames(jid: string): Promise<boolean> {
  const info = await resolveGroupInfo(jid, true);
  const stored = await db.select({ senderJid: messages.senderJid }).from(messages)
    .where(eq(messages.chatJid, jid)).orderBy(desc(messages.timestamp)).limit(1000);
  const updates = new Map<string, string>();
  for (const row of stored) {
    const sender = row.senderJid.toLowerCase().replace(/:\d+@/, "@");
    const name = info.participantNames.get(row.senderJid) || info.participantNames.get(sender);
    if (name) updates.set(row.senderJid, name);
  }
  await Promise.all([...updates.entries()].map(([senderJid, senderName]) =>
    db.update(messages).set({ senderName }).where(and(eq(messages.chatJid, jid), eq(messages.senderJid, senderJid)))
  ));
  return info.canSend;
}
async function resolveGroupInfo(jid: string, forceRefresh = false): Promise<GroupInfo> {
  const cached = groupNameCache.get(jid);
  if (!forceRefresh && cached && cached.expires > Date.now()) return cached;
  const current = getSocket();
  const metadata = await current?.groupMetadata(jid);
  const participantNames = new Map<string, string>();
  const own = current?.user as unknown as Record<string, unknown> | undefined;
  const normalize = (value: unknown) => String(value ?? "").trim().toLowerCase().replace(/:\d+@/, "@");
  const ownIds = new Set([own?.id, own?.lid, own?.phoneNumber].filter(Boolean).map(normalize));
  let isAdmin = false;
  for (const participant of metadata?.participants ?? []) {
    const member = participant as unknown as Record<string, unknown>;
    const id = String(member.id ?? "");
    const name = [member.name, member.notify, member.verifiedName, member.phoneNumber].find((value) => typeof value === "string" && value.trim()) as string | undefined;
    if (id && name) {
      participantNames.set(id, name.trim());
      participantNames.set(normalize(id), name.trim());
      if (member.phoneNumber) participantNames.set(normalize(member.phoneNumber), name.trim());
    }
    if ([member.id, member.phoneNumber].some((value) => ownIds.has(normalize(value))) &&
      (member.admin === "admin" || member.admin === "superadmin" || member.isAdmin === true || member.isSuperAdmin === true)) isAdmin = true;
  }
  const info: GroupInfo = {
    name: metadata?.subject || `Group · ${jid.split("@")[0]}`,
    canSend: !metadata?.announce || isAdmin,
    participantNames,
    expires: Date.now() + 300_000
  };
  if (groupNameCache.size > 500) groupNameCache.clear();
  groupNameCache.set(jid, info);
  return info;
}
export async function processIncomingMessage(message: WAMessage): Promise<void> {
  const jid = message.key.remoteJid;
  const id = message.key.id;
  if (!jid || !id || jid === "status@broadcast" || isOwnDirectChat(jid)) return;
  const isGroup = jid.endsWith("@g.us");
  const reaction = message.message?.reactionMessage;
  if (reaction?.key?.id) {
    const targetChatJid = reaction.key.remoteJid || jid;
    if (targetChatJid === jid) {
      const reactorJid = message.key.fromMe ? (getSocket()?.user?.id ?? "self") : (message.key.participant ?? jid);
      const reactorName = message.key.fromMe ? "You" : message.pushName?.trim() || reactorJid.split("@")[0] || "Unknown";
      const seconds = messageTimestampSeconds(message);
      const reactionAt = Number.isFinite(seconds) ? new Date(seconds * 1000) : new Date();
      if (!reaction.text) {
        await db.delete(messageReactions).where(and(
          eq(messageReactions.messageId, reaction.key.id),
          eq(messageReactions.reactorJid, reactorJid),
          eq(messageReactions.chatJid, targetChatJid)
        ));
      } else {
        await db.insert(messageReactions).values({
          chatJid: targetChatJid,
          messageId: reaction.key.id,
          reactorJid,
          reactorName,
          emoji: reaction.text,
          timestamp: reactionAt
        }).onConflictDoUpdate({
          target: [messageReactions.messageId, messageReactions.reactorJid],
          set: { emoji: reaction.text, reactorName, timestamp: reactionAt }
        });
      }
    }
    return;
  }
  if (!isGroup && !jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) return;
  const media = extractMediaDetails(message.message);
  const mediaLabel = media.type === "IMAGE" ? "[Picture]" : media.type === "VOICE_NOTE" ? `[Voice note${media.duration ? ` · ${media.duration} seconds` : ""}]` : media.type === "STICKER" ? "[Sticker]" : media.type === "VIDEO" ? "[Video]" : media.type === "DOCUMENT" ? `[Document${media.fileName ? ` · ${media.fileName}` : ""}]` : media.type === "AUDIO" ? "[Audio]" : "";
  const content = extractMessageText(message.message) || mediaLabel;
  if (!content) return;
  const fromMe = message.key.fromMe === true;
  const senderJid = message.key.participant ?? jid;
  const unwrappedMessage = message.message?.ephemeralMessage?.message ?? message.message?.viewOnceMessage?.message ?? message.message;
  const contextInfo = Object.values((unwrappedMessage ?? {}) as Record<string, unknown>)
    .map((part) => part && typeof part === "object" ? (part as { contextInfo?: Record<string, unknown> }).contextInfo : undefined)
    .find((value): value is Record<string, unknown> => Boolean(value));
  const quotedPayload = contextInfo?.quotedMessage as WAMessage["message"] | undefined;
  const quotedMessageId = typeof contextInfo?.stanzaId === "string" ? contextInfo.stanzaId : null;
  const quotedParticipant = typeof contextInfo?.participant === "string" ? contextInfo.participant : "";
  const normalizeJid = (value: string) => value.toLowerCase().replace(/:\\d+@/, "@");
  const ownJid = normalizeJid(String(getSocket()?.user?.id ?? ""));
  const quotedFromMe = quotedMessageId
    ? (quotedParticipant ? normalizeJid(quotedParticipant) === ownJid : !fromMe)
    : null;
  const quotedSenderName = quotedMessageId
    ? quotedFromMe ? "You" : quotedParticipant.split("@")[0] || (fromMe ? "Contact" : "You")
    : null;
  const quotedContent = quotedPayload ? (extractMessageText(quotedPayload) || "[Media message]") : null;
  let senderName = fromMe ? "You" : message.pushName?.trim() || senderJid.split("@")[0] || "Unknown";
  const messageSeconds = messageTimestampSeconds(message);
  const hasValidTimestamp = Number.isFinite(messageSeconds);
  // Keep malformed-timestamp messages in history at receive time, but never
  // let them trigger AI or automation based on an untrustworthy age.
  const timestamp = new Date((hasValidTimestamp ? messageSeconds : Date.now() / 1000) * 1000);
  if (!hasValidTimestamp) {
    console.warn("Incoming WhatsApp message had an invalid timestamp; using receive time", { messageId: id });
  }
  try {
    let chatName = senderName;
    let groupInfo: GroupInfo | null = null;
    if (isGroup) {
      try {
        groupInfo = await resolveGroupInfo(jid);
        chatName = groupInfo.name;
        if (!fromMe) senderName = groupInfo.participantNames.get(senderJid) || groupInfo.participantNames.get(senderJid.toLowerCase().replace(/:\d+@/, "@")) || message.pushName?.trim() || senderName;
      } catch { chatName = `Group · ${jid.split("@")[0]}`; }
    }
    await db.insert(chats).values({ jid, name: chatName, isGroup, canSend: groupInfo?.canSend ?? true, lastMessageAt: timestamp })
      .onConflictDoUpdate({ target: chats.jid, set: { name: chatName, canSend: groupInfo?.canSend ?? true, lastMessageAt: timestamp } });
    const inserted = await db.insert(messages).values({
      id, chatJid: jid, senderJid, senderName, content, fromMe, timestamp,
      quotedMessageId, quotedSenderName, quotedContent, quotedFromMe,
      readAt: null, receiptStatus: fromMe ? "SENT" : "RECEIVED",
      mediaType: media.type, mediaMimeType: media.mimeType, mediaThumbnail: media.thumbnail,
      mediaDuration: media.duration, mediaFileName: media.fileName, mediaPayload: media.payload
    }).onConflictDoNothing().returning({ id: messages.id });
    if (!inserted.length) {
      const [existingOutput] = await db.select({ id: aiOutputs.id, status: aiOutputs.status })
        .from(aiOutputs).where(and(eq(aiOutputs.triggerMessageId, id), eq(aiOutputs.type, "DRAFT"))).limit(1);
      if (existingOutput) {
        if (existingOutput.status === "SENDING") {
          const [delivery] = await db.select({
            status: outboundMessages.status, source: outboundMessages.source
          }).from(outboundMessages).where(or(
            eq(outboundMessages.idempotencyKey, `auto-reply:${id}`),
            eq(outboundMessages.idempotencyKey, `ai-output:${existingOutput.id}`)
          )).limit(1);
          if (delivery?.status === "SENT") {
            await db.update(aiOutputs).set({
              status: delivery.source === "AUTO_REPLY" ? "AUTO_SENT" : "SENT"
            }).where(eq(aiOutputs.id, existingOutput.id));
          } else {
            await db.update(aiOutputs).set({ status: "UNCERTAIN" }).where(eq(aiOutputs.id, existingOutput.id));
          }
        }
        return;
      }
    }
    if (fromMe || !hasValidTimestamp || Date.now() - timestamp.getTime() > MAX_AGE_MS || timestamp.getTime() > Date.now() + 60_000) return;
    const [chat] = await db.select().from(chats).where(eq(chats.jid, jid)).limit(1);
    if (!chat || chat.isMuted) return;
    if (isGroup) {
      if (chat.digestEnabled) {
        void summarizeThresholdGroup(jid, chat.autoSummaryThreshold)
          .catch((error) => console.error("Threshold summary failed:", error));
      }
      // Group conversations are context for summaries only. Never draft or send group replies.
      return;
    }
    if (chat.replyMode === "IGNORE") return;
    const rules = await db.select().from(automationRules)
      .where(and(eq(automationRules.chatJid, jid), eq(automationRules.enabled, true)))
      .orderBy(desc(automationRules.priority), asc(automationRules.createdAt), asc(automationRules.id)).limit(50);
    const evaluation = evaluateAutomationRules(rules, content, senderName);
    const matchingRule = evaluation.winner;
    if (matchingRule) {
      const matchedAt = new Date();
      await db.transaction(async (tx) => {
        // Reserve this rule/message pair first. The unique database constraint is
        // the cross-worker deduplication gate, including when cooldown is zero.
        const [reservation] = await tx.insert(automationRuleRuns).values({
          ruleId: matchingRule.id, triggerMessageId: id, outputId: null,
          outcome: "DRAFT_CREATED", detail: "Rule match reserved"
        }).onConflictDoNothing().returning({ id: automationRuleRuns.id });
        if (!reservation) return;

        const [claimed] = await tx.update(automationRules).set({ lastMatchedAt: matchedAt, updatedAt: matchedAt })
          .where(and(eq(automationRules.id, matchingRule.id),
            sql`${automationRules.cooldownSeconds} = 0 OR ${automationRules.lastMatchedAt} IS NULL OR ${automationRules.lastMatchedAt} <= ${matchedAt} - (${automationRules.cooldownSeconds} * interval '1 second')`))
          .returning({ id: automationRules.id });
        if (!claimed) {
          await tx.update(automationRuleRuns).set({
            outcome: "COOLDOWN_SKIPPED",
            detail: "A newer message already matched this rule within its cooldown."
          }).where(eq(automationRuleRuns.id, reservation.id));
          return;
        }

        const [output] = await tx.insert(aiOutputs).values({
          chatJid: jid, triggerMessageId: id, type: "DRAFT", content: matchingRule.responseText,
          status: "PENDING", provider: "rules", model: "keyword-rule"
        }).returning({ id: aiOutputs.id });
        if (!output) throw new Error("Could not persist the automation rule draft.");
        await tx.update(automationRuleRuns).set({
          outputId: output.id, detail: "Matched rule: " + matchingRule.name
        }).where(eq(automationRuleRuns.id, reservation.id));
        await tx.insert(aiActivity).values({
          chatJid: jid, outputId: output.id, triggerMessageId: id,
          action: "RULE_DRAFT_CREATED", detail: "Matched rule: " + matchingRule.name
        });
      });
      return;
    }
    const draft = await draftReplyDetailed(jid, content, id);
    const reply = draft.content;
    if (!reply) return;
    const [latestChat] = await db.select({ replyMode: chats.replyMode, isMuted: chats.isMuted, isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, jid)).limit(1);
    if (!latestChat || latestChat.isMuted || latestChat.replyMode === "IGNORE") return;
    if (latestChat.replyMode === "AUTO_REPLY") {
      const socket = getSocket();
      const decision = evaluateSendPolicy({
        intent: "AUTO_REPLY", isGroup: latestChat.isGroup, isMuted: latestChat.isMuted,
        replyMode: latestChat.replyMode, incomingMessage: !fromMe, connected: Boolean(socket)
      });
      if (!decision.allowed) throw new Error(decision.reason);
      if (!socket) throw new Error("WhatsApp disconnected before automatic reply delivery.");
      const [output] = await db.insert(aiOutputs).values({
        chatJid: jid, triggerMessageId: id, type: "DRAFT", content: reply,
        status: "SENDING", provider: draft.provider, model: draft.model
      }).returning({ id: aiOutputs.id });
      if (!output) return;
      await socket.sendPresenceUpdate("composing", jid);
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      let delivery: Awaited<ReturnType<typeof sendOutboundMessage>>;
      try {
        delivery = await sendOutboundMessage(getSocket(), {
          idempotencyKey: `auto-reply:${id}`,
          chatJid: jid,
          content: reply,
          source: "AUTO_REPLY",
          sourceId: id
        });
      } finally { await socket.sendPresenceUpdate("paused", jid).catch(() => undefined); }
      if (delivery.status === "SENT") {
        await db.update(aiOutputs).set({ status: "AUTO_SENT" }).where(eq(aiOutputs.id, output.id));
        await db.insert(aiActivity).values({
          chatJid: jid, outputId: output.id, triggerMessageId: id, action: "AUTO_SENT",
          provider: draft.provider, model: draft.model
        });
      } else if (delivery.status === "NOT_CONNECTED") {
        await db.update(aiOutputs).set({ status: "PENDING" }).where(eq(aiOutputs.id, output.id));
        await db.insert(aiActivity).values({
          chatJid: jid, outputId: output.id, triggerMessageId: id,
          action: "AUTO_REPLY_NOT_SENT", detail: "WhatsApp disconnected before delivery; the reply was kept as a draft."
        });
      } else {
        await db.update(aiOutputs).set({ status: "UNCERTAIN" }).where(eq(aiOutputs.id, output.id));
        await db.insert(aiActivity).values({
          chatJid: jid, outputId: output.id, triggerMessageId: id,
          action: "AUTO_REPLY_UNCERTAIN", detail: "Check WhatsApp before sending this reply again."
        });
      }
    } else {
      const [output] = await db.insert(aiOutputs).values({
        chatJid: jid, triggerMessageId: id, type: "DRAFT", content: reply,
        status: "PENDING", provider: draft.provider, model: draft.model
      }).returning({ id: aiOutputs.id });
      await db.insert(aiActivity).values({
        chatJid: jid, outputId: output?.id ?? null, triggerMessageId: id, action: "DRAFT_CREATED",
        provider: draft.provider, model: draft.model
      });
    }
  } catch (error) { console.error("Message processing failed:", error); throw error; }
}


type HistoryChatRecord = { id?: string | null; name?: string | null };
type HistoryContactRecord = { id?: string | null; name?: string | null; notify?: string | null; verifiedName?: string | null };

/**
 * Persist history-sync chunks as context only. Historical messages must never
 * trigger draft generation or automatic replies.
 */
export type HistoryBatchResult = {
  received: number;
  eligible: number;
  inserted: number;
  insertedByChat: Record<string, number>;
  skipped: number;
  skipReasons: {
    missingIdentity: number;
    unsupportedChat: number;
    emptyContent: number;
    invalidTimestamp: number;
  };
};

export async function recordHistoryRecoveryProgress(insertedByChat: Record<string, number>): Promise<void> {
  const entries = Object.entries(insertedByChat).filter(([, count]) => count > 0);
  for (const [jid, count] of entries) {
    const updated = await pool.query<{id:number}>(`
      UPDATE history_recovery_attempts
      SET received_count = received_count + $2,
          new_message_count = new_message_count + $2,
          status = 'REQUESTED', outcome = NULL
      WHERE id = (
        SELECT id FROM history_recovery_attempts
        WHERE chat_jid = $1 AND status = 'REQUESTED' AND completed_at IS NULL
          AND requested_at >= now() - interval '30 minutes'
        ORDER BY requested_at DESC LIMIT 1
      )
      RETURNING id
    `, [jid, count]);
    if (updated.rows[0]) {
      await pool.query(`
        INSERT INTO history_recovery_events (chat_jid, attempt_id, event_type, source, message_count, detail)
        VALUES ($1,$2,'MESSAGES_RECOVERED','WHATSAPP_HISTORY', $3, 'New message IDs were inserted from a returned history batch.')
      `, [jid, updated.rows[0].id, count]);
    }
  }
}

export async function persistHistoryBatch(
  historyChats: HistoryChatRecord[],
  historyMessages: WAMessage[],
  historyContacts: HistoryContactRecord[]
): Promise<HistoryBatchResult> {
  const contactNames = new Map<string, string>();
  for (const contact of historyContacts) {
    if (!contact.id) continue;
    const name = contact.name?.trim() || contact.notify?.trim() || contact.verifiedName?.trim();
    if (name) contactNames.set(contact.id, name);
  }

  const chatNames = new Map<string, string>();
  for (const chat of historyChats) {
    const jid = chat.id;
    if (!jid || jid === "status@broadcast" || isOwnDirectChat(jid)) continue;
    const isGroup = jid.endsWith("@g.us");
    if (!isGroup && !jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) continue;
    const knownName = chat.name?.trim() || contactNames.get(jid);
    const name = knownName ||
      (isGroup ? `Group · ${jid.split("@")[0]}` : jid.split("@")[0] || "Unknown");
    chatNames.set(jid, name);
    const insert = db.insert(chats).values({ jid, name, isGroup, canSend: !isGroup });
    if (isGroup) {
      if (knownName) await insert.onConflictDoUpdate({ target: chats.jid, set: { name } });
      else await insert.onConflictDoNothing();
    } else if (knownName) {
      await insert.onConflictDoUpdate({ target: chats.jid, set: { name, canSend: true } });
    } else {
      await insert.onConflictDoUpdate({ target: chats.jid, set: { canSend: true } });
    }
  }

  const rows: Array<typeof messages.$inferInsert> = [];
  const missingChats = new Map<string, typeof chats.$inferInsert>();
  const latestByChat = new Map<string, Date>();
  const skipReasons = {
    missingIdentity: 0,
    unsupportedChat: 0,
    emptyContent: 0,
    invalidTimestamp: 0
  };
  for (const message of historyMessages) {
    const jid = message.key.remoteJid;
    const id = message.key.id;
    if (!jid || !id || jid === "status@broadcast" || isOwnDirectChat(jid)) {
      skipReasons.missingIdentity++;
      continue;
    }
    const isGroup = jid.endsWith("@g.us");
    if (!isGroup && !jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) {
      skipReasons.unsupportedChat++;
      continue;
    }
    const media = extractMediaDetails(message.message);
    const content = extractMessageText(message.message) || (media.type ? `[${media.type}]` : "");
    if (!content) {
      skipReasons.emptyContent++;
      continue;
    }
    const seconds = messageTimestampSeconds(message);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      skipReasons.invalidTimestamp++;
      continue;
    }
    const timestamp = new Date(seconds * 1000);
    const senderJid = message.key.participant ?? jid;
    const fromMe = message.key.fromMe === true;
    const senderName = fromMe ? "You" : contactNames.get(senderJid) ||
      message.pushName?.trim() || senderJid.split("@")[0] || "Unknown";
    const chatName = chatNames.get(jid) || contactNames.get(jid) ||
      (isGroup ? `Group · ${jid.split("@")[0]}` : jid.split("@")[0] || "Unknown");

    // Some history chunks contain messages without a matching chat metadata
    // record. Collect those chats and insert them in batches below instead of
    // issuing one database round-trip per message.
    if (!chatNames.has(jid)) missingChats.set(jid, { jid, name: chatName, isGroup, canSend: !isGroup });
    rows.push({
      id, chatJid: jid, senderJid, senderName, content,
      fromMe, timestamp, readAt: null, receiptStatus: fromMe ? "SENT" : "RECEIVED",
      mediaType: media.type, mediaMimeType: media.mimeType, mediaThumbnail: media.thumbnail,
      mediaDuration: media.duration, mediaFileName: media.fileName, mediaPayload: media.payload
    });
    const previous = latestByChat.get(jid);
    if (!previous || timestamp > previous) latestByChat.set(jid, timestamp);
  }

  let inserted = 0;
  const insertedByChat: Record<string, number> = {};
  for (let offset = 0; offset < rows.length; offset += 500) {
    const batch = rows.slice(offset, offset + 500);
    const ids = batch.map((row) => row.id);
    if (!ids.length) continue;
    const existing = await pool.query<{ id: string }>(
      "SELECT id FROM messages WHERE id = ANY($1::text[])",
      [ids]
    );
    const existingIds = new Set(existing.rows.map((row) => row.id));
    for (const row of batch) {
      if (existingIds.has(row.id)) continue;
      inserted++;
      insertedByChat[row.chatJid] = (insertedByChat[row.chatJid] ?? 0) + 1;
    }
  }

  const missingChatRows = [...missingChats.values()];
  for (let offset = 0; offset < missingChatRows.length; offset += 100) {
    await db.insert(chats).values(missingChatRows.slice(offset, offset + 100)).onConflictDoNothing();
  }

  for (let offset = 0; offset < rows.length; offset += 50) {
    await db.insert(messages).values(rows.slice(offset, offset + 50)).onConflictDoUpdate({
      target: messages.id,
      // Older archived rows may predate media retrieval metadata. Backfill only
      // missing media fields when WhatsApp sends those messages again in a history batch.
      set: {
        mediaType: sql`coalesce(${messages.mediaType}, excluded.media_type)`,
        mediaMimeType: sql`coalesce(${messages.mediaMimeType}, excluded.media_mime_type)`,
        mediaThumbnail: sql`coalesce(${messages.mediaThumbnail}, excluded.media_thumbnail)`,
        mediaDuration: sql`coalesce(${messages.mediaDuration}, excluded.media_duration)`,
        mediaFileName: sql`coalesce(${messages.mediaFileName}, excluded.media_file_name)`,
        mediaPayload: sql`coalesce(${messages.mediaPayload}, excluded.media_payload)`,
        senderName: sql`CASE WHEN ${messages.fromMe} THEN 'You' ELSE excluded.sender_name END`
      }
    });
  }
  for (const [jid, timestamp] of latestByChat) {
    await db.update(chats).set({
      lastMessageAt: sql`greatest(coalesce(${chats.lastMessageAt}, ${timestamp}), ${timestamp})`
    }).where(eq(chats.jid, jid));
  }
  const skipped = Object.values(skipReasons).reduce((total, count) => total + count, 0);
  return {
    received: historyMessages.length,
    eligible: rows.length,
    inserted,
    insertedByChat,
    skipped,
    skipReasons
  };
}
