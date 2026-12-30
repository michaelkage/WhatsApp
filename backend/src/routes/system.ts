import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, gt, ilike, inArray, lte, lt, ne, or, sql } from "drizzle-orm";
import { BufferJSON, downloadContentFromMessage } from "@whiskeysockets/baileys";
import { z } from "zod";
import { db, pool } from "../db/index.js";
import { accountSettings, aiActivity, aiOutputs, automationRuleRuns, automationRules, chats, dailyDigests, messageJobs, messages, messageReactions, outboundMessages, scheduledMessages, statusWatchers } from "../db/schema.js";
import { draftReply, draftReplyDetailed } from "../ai/drafter.js";
import { generateAIText } from "../ai/runner.js";
import { summarizeEligibleGroups, summarizeChat } from "../ai/summarizer.js";
import { areReadReceiptsEnabled, clearStatusWatcherContacts, getGroupSendPermission, getSocket, getWhatsAppStatus, logoutWhatsApp, requestOlderHistory, requestHistoryAround, requestPairingCode, setReadReceiptsEnabled, setStatusWatcherContact, setStatusWatcherEnabled, startWhatsApp } from "../whatsapp/socket.js";
import { pruneOldMessages } from "../services/cleanup.js";
import { refreshGroupParticipantNames } from "../whatsapp/processor.js";
import { evaluateSendPolicy } from "../whatsapp/send-policy.js";
import { sendOutboundMessage } from "../whatsapp/outbound.js";
import { nextScheduledOccurrence } from "../services/scheduling.js";
import { evaluateAutomationRules } from "../whatsapp/automation-engine.js";
import { authenticateApiRequest, registerAuthRoutes, safeEqual } from "./auth.js";
import { registerRecoveryIntegrityRoutes } from "./recovery-integrity.js";

let activeMediaDownloads = 0;
const MAX_CONCURRENT_MEDIA_DOWNLOADS = 2;
const jidParams = z.object({ jid: z.string().min(3).max(180) });
const outputParams = z.object({ id: z.coerce.number().int().positive() });

export async function registerSystemRoutes(app: FastifyInstance): Promise<void> {
  await registerRecoveryIntegrityRoutes(app);
  app.get("/api/recovery/preferences", async () => {
    const result = await pool.query("SELECT automatic_recovery_enabled, max_reconnect_chats FROM history_recovery_preferences WHERE id = 1");
    const row = result.rows[0] ?? { automatic_recovery_enabled: false, max_reconnect_chats: 3 };
    return { automaticRecoveryEnabled: row.automatic_recovery_enabled, maxReconnectChats: row.max_reconnect_chats };
  });
  app.patch("/api/recovery/preferences", async (request, reply) => {
    const parsed = z.object({ automaticRecoveryEnabled: z.boolean(), maxReconnectChats: z.number().int().min(1).max(8).optional() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid recovery preferences." });
    const result = await pool.query(`
      INSERT INTO history_recovery_preferences (id, automatic_recovery_enabled, max_reconnect_chats, updated_at)
      VALUES (1, $1, coalesce($2, 3), now())
      ON CONFLICT (id) DO UPDATE SET automatic_recovery_enabled = EXCLUDED.automatic_recovery_enabled,
        max_reconnect_chats = coalesce($2, history_recovery_preferences.max_reconnect_chats), updated_at = now()
      RETURNING automatic_recovery_enabled, max_reconnect_chats
    `, [parsed.data.automaticRecoveryEnabled, parsed.data.maxReconnectChats ?? null]);
    return { automaticRecoveryEnabled: result.rows[0].automatic_recovery_enabled, maxReconnectChats: result.rows[0].max_reconnect_chats };
  });
  app.get("/api/recovery/chats", async () => {
    await pool.query(`
      WITH completed AS (
        UPDATE history_recovery_attempts SET completed_at = now(),
          outcome = CASE WHEN new_message_count > 0 THEN 'RECOVERED' ELSE 'NO_NEW_MESSAGES' END
        WHERE status = 'REQUESTED' AND completed_at IS NULL AND requested_at < now() - interval '2 minutes'
        RETURNING id,chat_jid,outcome,new_message_count,source
      )
      INSERT INTO history_recovery_events (chat_jid,attempt_id,event_type,source,message_count,detail)
      SELECT chat_jid,id,
        CASE WHEN outcome='RECOVERED' THEN 'MESSAGES_RECOVERED' ELSE 'NO_NEW_MESSAGES' END,
        source,new_message_count,
        CASE WHEN outcome='RECOVERED' THEN 'Recovery window closed after new message IDs were persisted.'
          ELSE 'Recovery window closed without any new message IDs being persisted.' END
      FROM completed
    `);
    const result = await pool.query(`
      WITH message_gaps AS (
        SELECT chat_jid, timestamp,
          EXTRACT(EPOCH FROM (timestamp - lag(timestamp) OVER (PARTITION BY chat_jid ORDER BY timestamp)))::bigint AS gap_seconds
        FROM messages WHERE timestamp >= now() - interval '90 days'
      ), gap_summary AS (
        SELECT chat_jid, max(gap_seconds) AS largest_gap_seconds,
          count(*) FILTER (WHERE gap_seconds >= 259200)::int AS large_gap_count
        FROM message_gaps GROUP BY chat_jid
      ), message_totals AS (
        SELECT chat_jid, count(*)::int AS message_count,
          min(timestamp) AS oldest_message_at, max(timestamp) AS newest_message_at
        FROM messages WHERE timestamp >= now() - interval '90 days' GROUP BY chat_jid
      ), latest_attempt AS (
        SELECT DISTINCT ON (chat_jid) chat_jid, status, requested_count, requested_at, received_count,
          new_message_count, outcome, completed_at, error, source, priority
        FROM history_recovery_attempts ORDER BY chat_jid, requested_at DESC
      )
      SELECT c.jid, c.name, c.is_group, mt.message_count, mt.oldest_message_at, mt.newest_message_at,
        coalesce(gs.largest_gap_seconds, 0)::bigint AS largest_gap_seconds,
        coalesce(gs.large_gap_count, 0)::int AS large_gap_count,
        la.status AS last_status, la.requested_count AS last_requested_count,
        la.requested_at AS last_requested_at, la.received_count AS last_received_count,
        la.new_message_count AS new_message_count, la.outcome AS last_outcome,
        la.completed_at AS last_completed_at, la.error AS last_error, la.source AS last_source,
        la.priority AS last_priority
      FROM chats c JOIN message_totals mt ON mt.chat_jid = c.jid
      LEFT JOIN gap_summary gs ON gs.chat_jid = c.jid
      LEFT JOIN latest_attempt la ON la.chat_jid = c.jid
      WHERE mt.message_count >= 8 AND mt.newest_message_at >= now() - interval '90 days'
        AND coalesce(gs.largest_gap_seconds, 0) >= 259200
      ORDER BY coalesce(la.priority, 0) DESC, coalesce(la.requested_at, 'epoch'::timestamptz) ASC,
        gs.largest_gap_seconds DESC
      LIMIT 100
    `);
    return result.rows.map((row) => ({
      jid: row.jid, name: row.name, isGroup: row.is_group, messageCount: row.message_count,
      oldestMessageAt: row.oldest_message_at, newestMessageAt: row.newest_message_at,
      largestGapSeconds: Number(row.largest_gap_seconds), largeGapCount: row.large_gap_count,
      lastStatus: row.last_status, lastRequestedCount: row.last_requested_count,
      lastRequestedAt: row.last_requested_at, lastReceivedCount: row.last_received_count,
      newMessageCount: row.new_message_count, lastOutcome: row.last_outcome,
      lastCompletedAt: row.last_completed_at, lastError: row.last_error,
      lastSource: row.last_source, lastPriority: row.last_priority
    }));
  });
  app.get("/api/recovery/integrity", async () => {
    const result = await pool.query(`
      WITH totals AS (
        SELECT count(*)::int AS chats_scanned,
          count(*) FILTER (WHERE gap_seconds >= 259200)::int AS chats_with_gaps,
          coalesce(sum(gap_count), 0)::int AS total_large_gaps,
          coalesce(sum(message_count), 0)::int AS messages_scanned
        FROM (
          SELECT chat_jid, count(*)::int AS message_count,
            max(gap_seconds) AS max_gap,
            count(*) FILTER (WHERE gap_seconds >= 259200)::int AS gap_count
          FROM (
            SELECT chat_jid, EXTRACT(EPOCH FROM (timestamp - lag(timestamp) OVER (PARTITION BY chat_jid ORDER BY timestamp))) AS gap_seconds
            FROM messages WHERE timestamp >= now() - interval '90 days'
          ) gaps GROUP BY chat_jid
        ) per_chat
      )
      SELECT chats_scanned, chats_with_gaps, total_large_gaps, messages_scanned FROM totals
    `);
    return result.rows[0] ?? { chats_scanned: 0, chats_with_gaps: 0, total_large_gaps: 0, messages_scanned: 0 };
  });
  app.post("/api/recovery/range", async (request, reply) => {
    const body=z.object({chatJid:z.string().min(3).max(180),from:z.string().datetime({offset:true}),to:z.string().datetime({offset:true}),count:z.coerce.number().int().min(10).max(100).default(50)}).strict().safeParse(request.body);
    if(!body.success) return reply.code(400).send({error:"Choose a conversation and a valid date range."});
    const from=new Date(body.data.from),to=new Date(body.data.to);
    if(from>=to || to.getTime()-from.getTime()>90*86400000 || to>new Date()) return reply.code(400).send({error:"The recovery period must be in order, in the past, and no longer than 90 days."});
    try {
      const chat=await pool.query("SELECT jid FROM chats WHERE jid=$1",[body.data.chatJid]);
      if(!chat.rowCount) return reply.code(404).send({error:"Conversation not found."});
      const baseline=await pool.query<{message_count:number;latest_at:Date|null}>("SELECT count(*)::int AS message_count,max(timestamp) AS latest_at FROM messages WHERE chat_jid=$1",[body.data.chatJid]);
      const requested=await requestHistoryAround(body.data.chatJid,to,body.data.count);
      const attempt=await pool.query<{id:number}>(`INSERT INTO history_recovery_attempts
        (chat_jid,status,requested_count,requested_at,request_id,baseline_message_count,baseline_latest_at,source,priority)
        VALUES ($1,'REQUESTED',$2,now(),$3,$4,$5,'RANGE',50) RETURNING id`,
        [body.data.chatJid,body.data.count,requested.requestId,baseline.rows[0]?.message_count??0,baseline.rows[0]?.latest_at??null]);
      await pool.query(`INSERT INTO history_recovery_events (chat_jid,attempt_id,event_type,source,detail)
        VALUES ($1,$2,'REQUESTED','RANGE',$3)`,
        [body.data.chatJid,attempt.rows[0]?.id,`Requested older history using saved anchor ${requested.anchorAt.toISOString()}; target period ${from.toISOString()} to ${to.toISOString()}.`]);
      return {success:true,status:"REQUESTED",requestId:requested.requestId,attemptId:attempt.rows[0]?.id,anchorAt:requested.anchorAt.toISOString()};
    } catch(error) { return reply.code(409).send({error:error instanceof Error?error.message:"Date-range recovery could not be started."}); }
  });
  app.post("/api/recovery/run", async (request, reply) => {
    const body = z.object({
      chatJids: z.array(z.string().min(3).max(180)).min(1).max(8),
      count: z.coerce.number().int().min(10).max(50).default(50)
    }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Choose between 1 and 8 conversations." });
    if (new Set(body.data.chatJids).size !== body.data.chatJids.length) {
      return reply.code(400).send({ error: "Choose unique conversations only." });
    }
    const outcomes: Array<{ jid: string; status: string; requestId?: string; error?: string }> = [];
    for (const jid of body.data.chatJids) {
      try {
        const chat = await pool.query("SELECT jid FROM chats WHERE jid = $1", [jid]);
        if (!chat.rowCount) throw new Error("Conversation no longer exists.");
        const baseline = await pool.query("SELECT count(*)::int AS message_count, max(timestamp) AS latest_at FROM messages WHERE chat_jid = $1", [jid]);
        const requestId = await requestOlderHistory(jid, body.data.count);
        const attempt = await pool.query<{id:number}>(`INSERT INTO history_recovery_attempts
          (chat_jid, status, requested_count, requested_at, request_id, baseline_message_count, baseline_latest_at, source, priority)
          VALUES ($1, 'REQUESTED', $2, now(), $3, $4, $5, 'MANUAL', 0) RETURNING id`,
          [jid, body.data.count, requestId, baseline.rows[0].message_count, baseline.rows[0].latest_at]);
        await pool.query(`
          INSERT INTO history_recovery_events (chat_jid,attempt_id,event_type,source,detail)
          VALUES ($1,$2,'REQUESTED','MANUAL','WhatsApp accepted the history request; awaiting returned messages.')
        `, [jid,attempt.rows[0]?.id]);
        outcomes.push({ jid, status: "REQUESTED", requestId });
      } catch (error) {
        const message = error instanceof Error ? error.message : "History request failed.";
        const failed = await pool.query<{id:number}>(`INSERT INTO history_recovery_attempts (chat_jid, status, requested_count, requested_at, error, outcome, completed_at, source)
          VALUES ($1, 'FAILED', $2, now(), $3, 'FAILED', now(), 'MANUAL') RETURNING id`,
          [jid, body.data.count, message.slice(0, 500)]).catch(() => ({rows:[] as Array<{id:number}>}));
        if (failed.rows[0]?.id) await pool.query(`
          INSERT INTO history_recovery_events (chat_jid,attempt_id,event_type,source,detail)
          VALUES ($1,$2,'REQUEST_FAILED','MANUAL',$3)
        `, [jid,failed.rows[0]?.id,message.slice(0,400)]).catch(() => undefined);
        outcomes.push({ jid, status: "FAILED", error: message });
      }
    }
    return { success: outcomes.some((item) => item.status === "REQUESTED"), outcomes };
  });
  app.get("/api/data/export", async (_request, reply) => {
    const [chatRows, messageRows, outputRows, digestRows, scheduledRows, ruleRows, activityRows, watcherRows, outboundRows, settingsRows] = await Promise.all([
      db.select().from(chats),
      db.select({
        id: messages.id, chatJid: messages.chatJid, senderJid: messages.senderJid,
        senderName: messages.senderName, content: messages.content, fromMe: messages.fromMe,
        mediaType: messages.mediaType, mediaMimeType: messages.mediaMimeType,
        mediaDuration: messages.mediaDuration, mediaFileName: messages.mediaFileName,
        isSummarized: messages.isSummarized, timestamp: messages.timestamp
      }).from(messages),
      db.select().from(aiOutputs),
      db.select().from(dailyDigests),
      db.select().from(scheduledMessages),
      db.select().from(automationRules),
      db.select().from(aiActivity),
      db.select().from(statusWatchers),
      db.select().from(outboundMessages),
      db.select().from(accountSettings)
    ]);
    reply.header("Cache-Control", "private, no-store");
    reply.header("Content-Disposition", 'attachment; filename="whatsapp-workspace-export.json"');
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      note: "WhatsApp authentication credentials, media download keys and original media binaries are intentionally excluded.",
      data: {
        chats: chatRows, messages: messageRows, aiOutputs: outputRows,
        dailyDigests: digestRows, scheduledMessages: scheduledRows,
        automationRules: ruleRows, aiActivity: activityRows, statusWatchers: watcherRows, outboundMessages: outboundRows,
        accountSettings: settingsRows
      }
    };
  });
  app.post("/api/data/clear", async (request, reply) => {
    const body = z.object({ confirmation: z.literal("CLEAR_LOCAL_WORKSPACE") }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Type the exact confirmation phrase to clear this workspace." });
    await db.transaction(async (tx) => {
      await tx.delete(aiActivity);
      await tx.delete(aiOutputs);
      await tx.delete(scheduledMessages);
      await tx.delete(automationRules);
      await tx.delete(dailyDigests);
      await tx.delete(statusWatchers);
      await tx.delete(messageJobs);
      await tx.delete(messages);
      await tx.delete(chats);
      await tx.update(accountSettings).set({ statusWatcherEnabled: false, updatedAt: new Date() });
    });
    clearStatusWatcherContacts();
    return { success: true, whatsappSessionPreserved: true };
  });
  app.get("/api/operations/inbound/recent", async (request) => {
    const query=z.object({limit:z.coerce.number().int().min(1).max(60).default(30)}).parse(request.query);
    const result=await pool.query(`SELECT r.chat_jid,coalesce(c.name,r.chat_jid) AS chat_name,r.source,r.status,r.received_at,r.last_error
      FROM inbound_message_receipts r LEFT JOIN chats c ON c.jid=r.chat_jid
      ORDER BY r.received_at DESC LIMIT $1`,[query.limit]);
    return {events:result.rows};
  });
  app.get("/api/operations/queue", async () => {
    const [jobs, outbound, scheduled, queueState, settings] = await Promise.all([
      db.select({
        status: messageJobs.status,
        count: sql<number>`count(*)::int`
      }).from(messageJobs).groupBy(messageJobs.status),
      db.select({
        status: outboundMessages.status,
        count: sql<number>`count(*)::int`
      }).from(outboundMessages).groupBy(outboundMessages.status),
      db.select({
        status: scheduledMessages.status,
        count: sql<number>`count(*)::int`
      }).from(scheduledMessages).groupBy(scheduledMessages.status),
      pool.query<{ oldest_pending_seconds: number | null; processing_count: number; oldest_processing_seconds: number | null; stale_processing_count: number }>(`
        SELECT
          EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status = 'PENDING')))::int AS oldest_pending_seconds,
          count(*) FILTER (WHERE status = 'PROCESSING')::int AS processing_count,
          EXTRACT(EPOCH FROM (now() - min(locked_at) FILTER (WHERE status = 'PROCESSING')))::int AS oldest_processing_seconds,
          count(*) FILTER (WHERE status = 'PROCESSING' AND locked_at < now() - interval '5 minutes')::int AS stale_processing_count
        FROM message_jobs
      `),
      db.select({
        lastConnectedAt: accountSettings.lastConnectedAt,
        lastDisconnectedAt: accountSettings.lastDisconnectedAt,
        lastMessageReceivedAt: accountSettings.lastMessageReceivedAt,
        lastHistorySyncAt: accountSettings.lastHistorySyncAt,
        lastHistorySyncCount: accountSettings.lastHistorySyncCount,
        lastHistorySyncReceivedCount: accountSettings.lastHistorySyncReceivedCount,
        lastHistorySyncSkippedCount: accountSettings.lastHistorySyncSkippedCount
      }).from(accountSettings).where(eq(accountSettings.id, "default")).limit(1)
    ]);
    const memory = process.memoryUsage();
    return {
      jobs, outbound, scheduled,
      queue: {
        oldestPendingSeconds: queueState.rows[0]?.oldest_pending_seconds ?? null,
        processingCount: queueState.rows[0]?.processing_count ?? 0,
        oldestProcessingSeconds: queueState.rows[0]?.oldest_processing_seconds ?? null,
        staleProcessingCount: queueState.rows[0]?.stale_processing_count ?? 0
      },
      database: "connected",
      pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      uptimeSeconds: Math.floor(process.uptime()),
      memoryMb: {
        rss: Math.round(memory.rss / 1024 / 1024),
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024)
      },
      whatsapp: getWhatsAppStatus().state,
      connection: settings[0] ?? {
        lastConnectedAt: null,
        lastDisconnectedAt: null,
        lastMessageReceivedAt: null,
        lastHistorySyncAt: null,
        lastHistorySyncCount: null,
        lastHistorySyncReceivedCount: null,
        lastHistorySyncSkippedCount: null
      }
    };
  });
  app.get("/api/operations/outbound/uncertain", async () => db.select({
    id: outboundMessages.id,
    chatJid: outboundMessages.chatJid,
    chatName: chats.name,
    source: outboundMessages.source,
    sourceId: outboundMessages.sourceId,
    content: outboundMessages.content,
    lastError: outboundMessages.lastError,
    updatedAt: outboundMessages.updatedAt
  }).from(outboundMessages).innerJoin(chats, eq(outboundMessages.chatJid, chats.jid))
    .where(eq(outboundMessages.status, "UNCERTAIN"))
    .orderBy(desc(outboundMessages.updatedAt)).limit(50));
  app.get("/api/operations/queue/failed", async () => db.select({
    id: messageJobs.id, attempts: messageJobs.attempts,
    lastError: messageJobs.lastError, createdAt: messageJobs.createdAt
  }).from(messageJobs).where(eq(messageJobs.status, "FAILED"))
    .orderBy(desc(messageJobs.createdAt)).limit(25));
  app.post("/api/operations/queue/:id/retry", async (request, reply) => {
    const params = z.object({ id: z.string().min(1).max(200) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid queue job." });
    const [job] = await db.update(messageJobs).set({
      status: "PENDING", attempts: 0, availableAt: new Date(),
      lockedAt: null, lastError: null, updatedAt: new Date()
    }).where(and(eq(messageJobs.id, params.data.id), eq(messageJobs.status, "FAILED")))
      .returning({ id: messageJobs.id });
    if (!job) return reply.code(409).send({ error: "This job is not in a retryable failed state." });
    return { success: true, id: job.id };
  });
}
