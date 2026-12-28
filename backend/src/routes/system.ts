import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, gt, ilike, inArray, lte, lt, ne, or, sql } from "drizzle-orm";
import { BufferJSON, downloadContentFromMessage } from "@whiskeysockets/baileys";
import { z } from "zod";
import { db, pool } from "../db/index.js";
import { accountSettings, aiActivity, aiOutputs, automationRuleRuns, automationRules, chats, dailyDigests, messageJobs, messages, messageReactions, outboundMessages, scheduledMessages, statusWatchers } from "../db/schema.js";
import { draftReply, draftReplyDetailed } from "../ai/drafter.js";
import { generateAIText } from "../ai/runner.js";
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

export async function registerSystemRoutes(app: FastifyInstance): Promise<void> {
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
