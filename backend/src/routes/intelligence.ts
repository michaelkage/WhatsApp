import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, gt, ilike, inArray, lte, lt, ne, or, sql } from "drizzle-orm";
import { BufferJSON, downloadContentFromMessage } from "@whiskeysockets/baileys";
import { z } from "zod";
import { db, pool } from "../db/index.js";
import { accountSettings, aiActivity, aiOutputs, automationRuleRuns, automationRules, chats, dailyDigests, messageJobs, messages, messageReactions, outboundMessages, scheduledMessages, statusWatchers } from "../db/schema.js";
import { draftReply, draftReplyDetailed } from "../ai/drafter.js";
import { generateAIText } from "../ai/runner.js";
import { refreshIntelligence } from "../services/semantic-intelligence.js";
import { runIntelligenceMaintenance } from "../services/intelligence-lifecycle.js";
import { summarizeEligibleGroups, summarizeChat } from "../ai/summarizer.js";
import { areReadReceiptsEnabled, clearStatusWatcherContacts, getGroupSendPermission, getSocket, getWhatsAppStatus, logoutWhatsApp, requestOlderHistory, requestPairingCode, setReadReceiptsEnabled, setStatusWatcherContact, setStatusWatcherEnabled, startWhatsApp } from "../whatsapp/socket.js";
import { pruneOldMessages } from "../services/cleanup.js";
import { refreshGroupParticipantNames } from "../whatsapp/processor.js";
import { evaluateSendPolicy } from "../whatsapp/send-policy.js";
import { sendOutboundMessage } from "../whatsapp/outbound.js";
import { nextScheduledOccurrence } from "../services/scheduling.js";
import { evaluateAutomationRules } from "../whatsapp/automation-engine.js";
import { authenticateApiRequest, registerAuthRoutes, safeEqual } from "./auth.js";

let activeMediaDownloads = 0;
const MAX_CONCURRENT_MEDIA_DOWNLOADS = 2;
const jidParams = z.object({ jid: z.string().min(3).max(180) });
const outputParams = z.object({ id: z.coerce.number().int().positive() });

export async function registerIntelligenceRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/digests", async (request) => {
    const limit = z.coerce.number().int().min(1).max(60).default(30).parse((request.query as { limit?: string }).limit);
    return db.select({
      id: dailyDigests.id, reportDate: dailyDigests.reportDate, content: dailyDigests.content,
      groupJids: dailyDigests.groupJids, groupNames: dailyDigests.groupNames, createdAt: dailyDigests.createdAt
    }).from(dailyDigests).orderBy(desc(dailyDigests.createdAt)).limit(limit);
  });
  app.get("/api/outputs", async (request) => {
    const query = z.object({
      type: z.enum(["DRAFT", "SUMMARY"]).optional(),
      status: z.enum(["PENDING", "SENDING", "SENT", "AUTO_SENT", "DISMISSED", "UNCERTAIN"]).optional(),
      q: z.string().trim().max(120).optional(),
      chatJid: z.string().min(3).max(180).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50)
    }).parse(request.query);
    const filters = [];
    if (query.type) filters.push(eq(aiOutputs.type, query.type));
    if (query.status) filters.push(eq(aiOutputs.status, query.status));
    if (query.chatJid) filters.push(eq(aiOutputs.chatJid, query.chatJid));
    if (query.q) filters.push(or(ilike(aiOutputs.content, `%${query.q}%`), ilike(chats.name, `%${query.q}%`))!);
    filters.push(eq(chats.isMuted, false));
    if (query.type === "DRAFT") filters.push(eq(messages.fromMe, false));
    else filters.push(or(ne(aiOutputs.type, "DRAFT"), eq(messages.fromMe, false))!);
    return db.select({
      id: aiOutputs.id, chatJid: aiOutputs.chatJid, triggerMessageId: aiOutputs.triggerMessageId,
      type: aiOutputs.type, content: aiOutputs.content, status: aiOutputs.status,
      provider: aiOutputs.provider, model: aiOutputs.model, createdAt: aiOutputs.createdAt,
      chatName: chats.name, triggerMessageContent: messages.content
    }).from(aiOutputs).innerJoin(chats, eq(aiOutputs.chatJid, chats.jid))
      .leftJoin(messages, eq(aiOutputs.triggerMessageId, messages.id))
      .where(filters.length ? and(...filters) : undefined).orderBy(desc(aiOutputs.createdAt)).limit(query.limit);
  });
  app.post("/api/outputs/:id/send", async (request, reply) => {
    const params = outputParams.safeParse(request.params);
    const body = z.object({ editedContent: z.string().trim().min(1).max(4000).optional() }).safeParse(request.body ?? {});
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid output request" });
    const [output] = await db.select().from(aiOutputs)
      .where(and(eq(aiOutputs.id, params.data.id), eq(aiOutputs.type, "DRAFT"))).limit(1);
    if (!output) return reply.code(404).send({ error: "Reply suggestion not found." });
    if (output.status === "SENT" || output.status === "AUTO_SENT") return { success: true, duplicate: true };
    if (!["PENDING", "SENDING", "UNCERTAIN"].includes(output.status)) {
      return reply.code(409).send({ error: "This reply is no longer sendable." });
    }
    if (output.status === "UNCERTAIN") {
      const [priorDelivery] = await db.select({ id: outboundMessages.id }).from(outboundMessages)
        .where(eq(outboundMessages.idempotencyKey, `ai-output:${output.id}`)).limit(1);
      if (!priorDelivery) {
        return reply.code(409).send({ error: "This reply predates the delivery ledger and its outcome is unknown. Check WhatsApp before sending it again.", delivery: "UNCERTAIN" });
      }
    }
    const [outputChat] = await db.select({ isGroup: chats.isGroup, fromMe: messages.fromMe }).from(chats)
      .leftJoin(messages, eq(messages.id, output.triggerMessageId ?? ""))
      .where(eq(chats.jid, output.chatJid)).limit(1);
    if (!outputChat) return reply.code(404).send({ error: "Conversation not found." });
    const decision = evaluateSendPolicy({
      intent: "AI_REPLY", isGroup: outputChat.isGroup,
      incomingMessage: outputChat.fromMe === false, connected: Boolean(getSocket())
    });
    if (!decision.allowed) return reply.code(decision.status).send({ error: decision.reason });

    let content = output.content;
    if (output.status === "PENDING") {
      content = body.data.editedContent ?? output.content;
      const [claimed] = await db.update(aiOutputs).set({ status: "SENDING", content })
        .where(and(eq(aiOutputs.id, output.id), eq(aiOutputs.status, "PENDING"))).returning({ id: aiOutputs.id });
      if (!claimed) return reply.code(409).send({ error: "This reply is already being processed." });
    } else if (body.data.editedContent && body.data.editedContent !== output.content) {
      return reply.code(409).send({ error: "This reply already has a delivery attempt. Its text cannot be changed until the outcome is resolved." });
    }

    let delivery: Awaited<ReturnType<typeof sendOutboundMessage>>;
    try {
      delivery = await sendOutboundMessage(getSocket(), {
        idempotencyKey: `ai-output:${output.id}`,
        chatJid: output.chatJid,
        content,
        source: "AI_REPLY",
        sourceId: String(output.id)
      });
    } catch (error) {
      request.log.error({ err: error, outputId: output.id }, "AI reply delivery record failed");
      await db.update(aiOutputs).set({ status: "UNCERTAIN" }).where(eq(aiOutputs.id, output.id));
      return reply.code(409).send({ error: "The delivery record could not be confirmed. Check WhatsApp before trying again.", delivery: "UNCERTAIN" });
    }
    if (delivery.status === "SENT") {
      await db.update(aiOutputs).set({ status: "SENT", content }).where(eq(aiOutputs.id, output.id));
      await db.insert(aiActivity).values({
        chatJid: output.chatJid, outputId: output.id,
        triggerMessageId: output.triggerMessageId, action: "SENT"
      });
      return { success: true, duplicate: delivery.duplicate === true };
    }
    if (delivery.status === "UNCERTAIN") {
      await db.update(aiOutputs).set({ status: "UNCERTAIN" }).where(eq(aiOutputs.id, output.id));
      return reply.code(409).send({ error: delivery.error, delivery: "UNCERTAIN" });
    }
    if (delivery.status === "NOT_CONNECTED") {
      await db.update(aiOutputs).set({ status: "PENDING" }).where(and(eq(aiOutputs.id, output.id), eq(aiOutputs.status, "SENDING")));
      return reply.code(503).send({ error: delivery.error });
    }
    if (delivery.status === "PROCESSING") return reply.code(409).send({ error: "This reply is already being submitted. Wait for its result." });
    await db.update(aiOutputs).set({ status: "UNCERTAIN" }).where(eq(aiOutputs.id, output.id));
    return reply.code(409).send({ error: delivery.error ?? "This reply conflicts with an earlier delivery attempt." });
  });
  app.post("/api/outputs/:id/regenerate", async (request, reply) => {
    const params = outputParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid output" });
    const [output] = await db.select().from(aiOutputs).where(eq(aiOutputs.id, params.data.id)).limit(1);
    if (!output || output.status !== "PENDING" || output.type !== "DRAFT") return reply.code(409).send({ error: "Draft cannot be regenerated" });
    const [outputChat] = await db.select({ isGroup: chats.isGroup, fromMe: messages.fromMe }).from(chats)
      .leftJoin(messages, eq(messages.id, output.triggerMessageId ?? ""))
      .where(eq(chats.jid, output.chatJid)).limit(1);
    if (!outputChat || outputChat.fromMe !== false) return reply.code(403).send({ error: "Suggestions can only be generated for incoming messages." });
    if (outputChat?.isGroup) return reply.code(403).send({ error: "Replies cannot be generated for group chats." });
    const [trigger] = await db.select().from(messages).where(eq(messages.id, output.triggerMessageId ?? "")).limit(1);
    if (!trigger) return reply.code(404).send({ error: "Original message no longer exists" });
    try {
      const generated = await draftReplyDetailed(output.chatJid, trigger.content, trigger.id);
      await db.update(aiOutputs).set({
        content: generated.content, provider: generated.provider, model: generated.model
      }).where(and(eq(aiOutputs.id, output.id), eq(aiOutputs.status, "PENDING")));
      await db.insert(aiActivity).values({
        chatJid: output.chatJid, outputId: output.id, action: "DRAFT_REGENERATED",
        provider: generated.provider, model: generated.model
      });
      return { content: generated.content };
    } catch (error) { request.log.error(error); return reply.code(502).send({ error: "Regeneration failed" }); }
  });
  app.post("/api/outputs/:id/dismiss", async (request, reply) => {
    const params = outputParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid output" });
    const [updated] = await db.update(aiOutputs).set({ status: "DISMISSED" })
      .where(and(eq(aiOutputs.id, params.data.id), eq(aiOutputs.status, "PENDING"))).returning({ id: aiOutputs.id, chatJid: aiOutputs.chatJid });
    if (!updated) return reply.code(409).send({ error: "Output is no longer pending" });
    await db.insert(aiActivity).values({ chatJid: updated.chatJid, outputId: updated.id, action: "DISMISSED" });
    return { success: true };
  });
  app.post("/api/ai/test", async (request, reply) => {
    const startedAt = Date.now();
    try {
      const result = await generateAIText({
        instructions: "You are checking that an AI text-generation provider is reachable. Reply with the exact words: AI connection successful.",
        prompt: "Return the requested confirmation.",
        maxOutputTokens: 24
      });
      const latencyMs = Date.now() - startedAt;
      await db.insert(aiActivity).values({
        action: "AI_TEST", provider: result.provider, model: result.model,
        detail: `Provider responded in ${latencyMs} ms`
      });
      return { success: true, provider: result.provider, model: result.model, latencyMs, response: result.text.trim() };
    } catch (error) {
      request.log.error({ err: error }, "AI provider test failed");
      return reply.code(502).send({ error: "AI provider test failed. Check the provider key and model settings in Render." });
    }
  });
  app.get("/api/activity", async (request) => {
    const query = z.object({
      chatJid: z.string().min(3).max(180).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(40)
    }).parse(request.query);
    return db.select({
      id: aiActivity.id, action: aiActivity.action, detail: aiActivity.detail,
      provider: aiActivity.provider, model: aiActivity.model, createdAt: aiActivity.createdAt,
      chatName: chats.name, chatJid: aiActivity.chatJid
    }).from(aiActivity).leftJoin(chats, eq(aiActivity.chatJid, chats.jid))
      .where(query.chatJid
        ? eq(aiActivity.chatJid, query.chatJid)
        : or(eq(chats.isMuted, false), sql`${aiActivity.chatJid} is null`))
      .orderBy(desc(aiActivity.createdAt)).limit(query.limit);
  });
  app.post("/api/cron/dispatch", async (request, reply) => {
    const secret = request.headers["x-cron-secret"];
    if (typeof secret !== "string" || !safeEqual(secret, process.env.CRON_SECRET ?? "")) return reply.code(401).send({ error: "Unauthorized" });
    const socket = getSocket();
    if (!socket) return reply.code(503).send({ error: "WhatsApp is not connected. Due messages remain queued." });

    const now = new Date();
    const staleAttempt = new Date(Date.now() - 5 * 60_000);
    await pool.query("DELETE FROM outbound_messages WHERE status = 'SENT' AND sent_at < now() - interval '30 days'");
    await db.update(outboundMessages).set({
      status: "UNCERTAIN",
      lastError: "The delivery worker stopped after submission began. Check WhatsApp before retrying.",
      updatedAt: now
    }).where(and(eq(outboundMessages.status, "PROCESSING"), lt(outboundMessages.updatedAt, staleAttempt)));

    // Reconcile interrupted schedules only when the durable ledger proves delivery.
    const interrupted = await db.select().from(scheduledMessages).where(and(
      eq(scheduledMessages.status, "SENDING"),
      lte(scheduledMessages.lastAttemptAt, staleAttempt)
    )).limit(25);
    for (const item of interrupted) {
      const idempotencyKey = `scheduled:${item.id}:${item.sendAt.toISOString()}`;
      const [delivery] = await db.select().from(outboundMessages)
        .where(eq(outboundMessages.idempotencyKey, idempotencyKey)).limit(1);
      if (delivery?.status === "SENT") {
        if (item.recurrence) {
          await db.update(scheduledMessages).set({
            status: "SCHEDULED",
            sendAt: nextScheduledOccurrence(item.sendAt, item.recurrence, now, item.recurrenceDay ?? item.sendAt.getUTCDate()),
            sentAt: delivery.sentAt ?? now,
            lastError: null
          }).where(eq(scheduledMessages.id, item.id));
        } else {
          await db.update(scheduledMessages).set({
            status: "SENT", sentAt: delivery.sentAt ?? now, lastError: null
          }).where(eq(scheduledMessages.id, item.id));
        }
        await db.insert(aiActivity).values({
          chatJid: item.chatJid, action: "SCHEDULED_MESSAGE_RECONCILED",
          detail: "Confirmed delivery of scheduled message #" + item.id
        });
      } else {
        const reason = delivery?.lastError || "Delivery was interrupted and cannot be safely retried automatically. Check WhatsApp.";
        await db.update(scheduledMessages).set({ status: "UNCERTAIN", lastError: reason.slice(0, 500) })
          .where(eq(scheduledMessages.id, item.id));
      }
    }

    const due = await db.select().from(scheduledMessages)
      .where(and(lte(scheduledMessages.sendAt, now), eq(scheduledMessages.status, "SCHEDULED")))
      .orderBy(asc(scheduledMessages.sendAt)).limit(10);
    let sent = 0;
    let failed = 0;
    let uncertain = 0;
    for (const item of due) {
      const [claimed] = await db.update(scheduledMessages)
        .set({ status: "SENDING", lastAttemptAt: new Date(), lastError: null })
        .where(and(eq(scheduledMessages.id, item.id), eq(scheduledMessages.status, "SCHEDULED")))
        .returning();
      if (!claimed) continue;
      let submissionStarted = false;
      let deliveryConfirmed = false;
      try {
        const isGroup = claimed.chatJid.endsWith("@g.us");
        const canSend = isGroup ? await getGroupSendPermission(claimed.chatJid) : true;
        const decision = evaluateSendPolicy({ intent: "SCHEDULED", isGroup, canSend, connected: true, phase: "DELIVER" });
        if (!decision.allowed) throw new Error(decision.reason);
        submissionStarted = true;
        const delivery = await sendOutboundMessage(getSocket(), {
          idempotencyKey: `scheduled:${claimed.id}:${claimed.sendAt.toISOString()}`,
          chatJid: claimed.chatJid,
          content: claimed.content,
          source: "SCHEDULED",
          sourceId: String(claimed.id)
        });
        if (delivery.status === "SENT") {
          deliveryConfirmed = true;
          if (claimed.recurrence) {
            const next = nextScheduledOccurrence(claimed.sendAt, claimed.recurrence, now, claimed.recurrenceDay ?? claimed.sendAt.getUTCDate());
            await db.update(scheduledMessages).set({
              status: "SCHEDULED", sendAt: next, sentAt: new Date(), lastError: null
            }).where(eq(scheduledMessages.id, claimed.id));
          } else {
            await db.update(scheduledMessages).set({ status: "SENT", sentAt: new Date(), lastError: null })
              .where(eq(scheduledMessages.id, claimed.id));
          }
          await db.insert(aiActivity).values({
            chatJid: claimed.chatJid, action: "SCHEDULED_MESSAGE_SENT",
            detail: "Scheduled message #" + claimed.id
          }).catch((error) => request.log.warn({ err: error }, "Could not write scheduled-send activity"));
          sent++;
        } else if (delivery.status === "NOT_CONNECTED") {
          await db.update(scheduledMessages).set({ status: "SCHEDULED", lastError: delivery.error ?? "WhatsApp disconnected before delivery." })
            .where(eq(scheduledMessages.id, claimed.id));
        } else if (delivery.status === "PROCESSING") {
          // Another dispatcher already owns this idempotency key; stale recovery will reconcile it.
          await db.update(scheduledMessages).set({ status: "SENDING", lastError: delivery.error ?? null })
            .where(eq(scheduledMessages.id, claimed.id));
        } else {
          await db.update(scheduledMessages).set({
            status: "UNCERTAIN",
            lastError: (delivery.error ?? "Check WhatsApp before retrying.").slice(0, 500)
          }).where(eq(scheduledMessages.id, claimed.id));
          await db.insert(aiActivity).values({
            chatJid: claimed.chatJid, action: "SCHEDULED_MESSAGE_UNCERTAIN",
            detail: "Scheduled message #" + claimed.id + " needs delivery confirmation."
          });
          uncertain++;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 500) : "Unknown send failure";
        await db.update(scheduledMessages).set({
          status: deliveryConfirmed ? "SENDING" : submissionStarted ? "UNCERTAIN" : "FAILED",
          lastError: deliveryConfirmed
            ? "WhatsApp confirmed delivery; the schedule record will be reconciled automatically. " + message
            : submissionStarted ? "Delivery may have occurred. Check WhatsApp before retrying. " + message : message
        }).where(eq(scheduledMessages.id, claimed.id));
        await db.insert(aiActivity).values({
          chatJid: claimed.chatJid,
          action: deliveryConfirmed ? "SCHEDULED_MESSAGE_RECONCILIATION_PENDING" : submissionStarted ? "SCHEDULED_MESSAGE_UNCERTAIN" : "SCHEDULED_MESSAGE_FAILED",
          detail: "Scheduled message #" + claimed.id + ": " + message
        }).catch((activityError) => request.log.warn({ err: activityError }, "Could not write scheduled-send activity"));
        if (deliveryConfirmed || submissionStarted) uncertain++; else failed++;
      }
    }
    return { success: true, checked: due.length, sent, failed, uncertain };
  });
  app.post("/api/cron/daily-digest", async (request, reply) => {
    const secret = request.headers["x-cron-secret"];
    if (typeof secret !== "string" || !safeEqual(secret, process.env.CRON_SECRET ?? "")) return reply.code(401).send({ error: "Unauthorized" });
    const [summaries, pruned] = await Promise.all([summarizeEligibleGroups(), pruneOldMessages()]);
    let intelligence: Awaited<ReturnType<typeof refreshIntelligence>> | null = null;
    try {
      const due = await pool.query<{ chat_jid: string }>("SELECT chat_jid FROM intelligence_scopes WHERE enabled = true AND (last_refreshed_at IS NULL OR last_refreshed_at < now() - interval '24 hours') ORDER BY last_refreshed_at ASC NULLS FIRST LIMIT 4");
      if (due.rows.length) intelligence = await refreshIntelligence(due.rows.map((row) => row.chat_jid));
    } catch (error) {
      request.log.warn({ err: error }, "Scheduled memory refresh will retry on the next daily run");
    }
    let lifecycle: Awaited<ReturnType<typeof runIntelligenceMaintenance>> | null = null;
    try {
      lifecycle = await runIntelligenceMaintenance();
    } catch (error) {
      request.log.warn({ err: error }, "Proactive intelligence and memory maintenance will retry on the next daily run");
    }
    return { success: true, summaries, pruned, intelligence, lifecycle };
  });
}
