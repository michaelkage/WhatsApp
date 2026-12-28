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
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async (_request, reply) => reply.code(200).send({ status: "ok", whatsapp: getWhatsAppStatus().state }));
  app.get("/health/ready", async (_request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ready", database: "connected", whatsapp: getWhatsAppStatus().state };
    } catch {
      return reply.code(503).send({ status: "not_ready", database: "unavailable", whatsapp: getWhatsAppStatus().state });
    }
  });
  app.addHook("preHandler", async (request, reply) => {
    if (request.url === "/health" || request.url === "/health/ready" || request.url === "/api/auth/session" || request.url === "/api/cron/daily-digest" || request.url === "/api/cron/dispatch") return;
    await authenticateApiRequest(request, reply);
  });
  await registerAuthRoutes(app);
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
    const [jobs, outbound, queueState] = await Promise.all([
      db.select({
        status: messageJobs.status,
        count: sql<number>`count(*)::int`
      }).from(messageJobs).groupBy(messageJobs.status),
      db.select({
        status: outboundMessages.status,
        count: sql<number>`count(*)::int`
      }).from(outboundMessages).groupBy(outboundMessages.status),
      pool.query<{ oldest_pending_seconds: number | null; processing_count: number }>(`
        SELECT EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status = 'PENDING')))::int AS oldest_pending_seconds,
          count(*) FILTER (WHERE status = 'PROCESSING')::int AS processing_count
        FROM message_jobs
      `)
    ]);
    const memory = process.memoryUsage();
    return {
      jobs, outbound,
      queue: { oldestPendingSeconds: queueState.rows[0]?.oldest_pending_seconds ?? null, processingCount: queueState.rows[0]?.processing_count ?? 0 },
      database: "connected",
      pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      uptimeSeconds: Math.floor(process.uptime()),
      memoryMb: {
        rss: Math.round(memory.rss / 1024 / 1024),
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024)
      },
      whatsapp: getWhatsAppStatus().state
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
  app.get("/api/whatsapp/status", async () => getWhatsAppStatus());
  app.get("/api/whatsapp/avatar", async (_request, reply) => {
    const current = getSocket();
    const ownId = current?.user?.id;
    if (!current || !ownId) return { url: null };
    try {
      const url = await current.profilePictureUrl(ownId, "image");
      reply.header("Cache-Control", "private, max-age=300");
      return { url: url ?? null };
    } catch {
      return { url: null };
    }
  });
  app.get("/api/privacy/settings", async () => {
    const [[settings], watched] = await Promise.all([
      db.select().from(accountSettings).limit(1),
      db.select({ jid: statusWatchers.jid }).from(statusWatchers).limit(1)
    ]);
    return {
      statusWatcherEnabled: settings?.statusWatcherEnabled ?? watched.length > 0,
      readReceiptsEnabled: settings?.readReceiptsEnabled ?? true,
      messageRetentionDays: settings?.messageRetentionDays ?? 7
    };
  });
  app.patch("/api/privacy/settings", async (request, reply) => {
    const body = z.object({
      statusWatcherEnabled: z.boolean().optional(),
      readReceiptsEnabled: z.boolean().optional(),
      messageRetentionDays: z.number().int().min(1).max(3650).optional()
    }).strict().refine((value) => Object.keys(value).length > 0).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Choose at least one valid privacy setting." });
    const [[current], watched] = await Promise.all([
      db.select().from(accountSettings).limit(1),
      db.select({ jid: statusWatchers.jid }).from(statusWatchers).limit(1)
    ]);
    const next = {
      statusWatcherEnabled: body.data.statusWatcherEnabled ?? current?.statusWatcherEnabled ?? watched.length > 0,
      readReceiptsEnabled: body.data.readReceiptsEnabled ?? current?.readReceiptsEnabled ?? true,
      messageRetentionDays: body.data.messageRetentionDays ?? current?.messageRetentionDays ?? 7
    };
    await db.insert(accountSettings).values({ id: "default", ...next })
      .onConflictDoUpdate({ target: accountSettings.id, set: { ...next, updatedAt: new Date() } });
    setStatusWatcherEnabled(next.statusWatcherEnabled);
    setReadReceiptsEnabled(next.readReceiptsEnabled);
    return next;
  });
  app.get("/api/status-watchers", async () => db.select({
    jid: chats.jid, name: chats.name,
    enabled: sql<boolean>`(${statusWatchers.jid} is not null)`
  }).from(chats).leftJoin(statusWatchers, eq(statusWatchers.jid, chats.jid))
    .where(and(eq(chats.isGroup, false), ne(chats.jid, "status@broadcast")))
    .orderBy(asc(chats.name)).limit(300));
  app.patch("/api/status-watchers/:jid", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    const body = z.object({ enabled: z.boolean() }).strict().safeParse(request.body);
    if (!params.success || !body.success || (!params.data.jid.endsWith("@s.whatsapp.net") && !params.data.jid.endsWith("@lid"))) {
      return reply.code(400).send({ error: "Choose a valid WhatsApp contact." });
    }
    const [contact] = await db.select({ isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!contact || contact.isGroup) return reply.code(404).send({ error: "Contact not found. Choose someone from your direct chats." });
    await setStatusWatcherContact(params.data.jid, body.data.enabled);
    return { jid: params.data.jid, enabled: body.data.enabled };
  });
  app.post("/api/whatsapp/connect", async () => { await startWhatsApp(); return getWhatsAppStatus(); });
  app.post("/api/whatsapp/pair-code", async (request, reply) => {
    const parsed = z.object({ phoneNumber: z.string().min(8).max(24) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "A valid international phone number is required" });
    try { return { code: await requestPairingCode(parsed.data.phoneNumber), expiresInSeconds: 60 }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : "Pairing unavailable" }); }
  });
  app.post("/api/whatsapp/logout", async () => { await logoutWhatsApp(); return { success: true }; });
  app.get("/api/messages", async (request) => {
    const query = z.object({
      q: z.string().trim().max(120).optional(),
      chatJid: z.string().min(3).max(180).optional(),
      sender: z.string().trim().min(1).max(120).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
      before: z.string().datetime().optional(),
      beforeId: z.string().min(1).max(200).optional()
    }).refine((value) => Boolean(value.before) === Boolean(value.beforeId), {
      message: "Both cursor fields are required together."
    }).parse(request.query);
    const filters = [];
    const search = query.q?.trim();
    if (search) {
      const exact = or(
        ilike(messages.content, `%${search}%`),
        ilike(messages.senderName, `%${search}%`),
        ilike(chats.name, `%${search}%`)
      )!;
      filters.push(search.length >= 3 ? or(
        exact, sql`${messages.content} % ${search}`,
        sql`${messages.senderName} % ${search}`, sql`${chats.name} % ${search}`
      )! : exact);
    }
    if (query.chatJid) filters.push(eq(messages.chatJid, query.chatJid));
    if (query.sender) filters.push(eq(messages.senderName, query.sender));
    if (query.before && query.beforeId) {
      const cursorTime = new Date(query.before);
      filters.push(or(lt(messages.timestamp, cursorTime),
        and(eq(messages.timestamp, cursorTime), lt(messages.id, query.beforeId)))!);
    }
    const where = filters.length ? and(...filters) : undefined;
    const score = search && search.length >= 3
      ? sql<number>`greatest(similarity(${messages.content}, ${search}), similarity(${messages.senderName}, ${search}), similarity(${chats.name}, ${search}))::float`
      : sql<number>`0::float`;
    return db.select({
      id: messages.id, chatJid: messages.chatJid, chatName: chats.name,
      senderName: messages.senderName, content: messages.content,
      fromMe: messages.fromMe, readAt: messages.readAt, receiptStatus: messages.receiptStatus,
      timestamp: messages.timestamp, mediaType: messages.mediaType,
      mediaMimeType: messages.mediaMimeType, mediaThumbnail: messages.mediaThumbnail,
      mediaDuration: messages.mediaDuration, mediaFileName: messages.mediaFileName, matchScore: score
    }).from(messages).innerJoin(chats, eq(messages.chatJid, chats.jid))
      .where(where ? and(where, eq(chats.isMuted, false)) : eq(chats.isMuted, false))
      .orderBy(desc(messages.timestamp), desc(messages.id)).limit(query.limit);
  });
  app.get("/api/chats", async () => db.select({
    jid: chats.jid, name: chats.name, isGroup: chats.isGroup, canSend: chats.canSend, replyMode: chats.replyMode,
    lastMessagePreview: sql<string | null>`(select ${messages.content} from messages where ${messages.chatJid} = ${chats.jid} order by ${messages.timestamp} desc limit 1)`,
    lastMessageSenderName: sql<string | null>`(select ${messages.senderName} from messages where ${messages.chatJid} = ${chats.jid} order by ${messages.timestamp} desc limit 1)`,
    lastMessageFromMe: sql<boolean | null>`(select ${messages.fromMe} from messages where ${messages.chatJid} = ${chats.jid} order by ${messages.timestamp} desc limit 1)`,
    autoSummaryThreshold: chats.autoSummaryThreshold, customPrompt: chats.customPrompt,
    lastMessageAt: chats.lastMessageAt, lastReadAt: chats.lastReadAt,
    isArchived: chats.isArchived, isMuted: chats.isMuted, digestEnabled: chats.digestEnabled,
    unreadCount: sql<number>`count(*) filter (where ${messages.fromMe} = false and ${messages.timestamp} > coalesce(${chats.lastReadAt}, 'epoch'::timestamptz))::int`,
    unsummarizedCount: sql<number>`count(*) filter (where ${messages.isSummarized} = false)::int`
  }).from(chats).leftJoin(messages, eq(messages.chatJid, chats.jid))
    .groupBy(chats.jid).orderBy(desc(chats.lastMessageAt)));
  app.patch("/api/chats/:jid", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    const body = z.object({
      replyMode: z.enum(["DRAFT_ONLY", "AUTO_REPLY", "IGNORE"]).optional(),
      autoSummaryThreshold: z.number().int().min(5).max(500).optional(),
      customPrompt: z.string().max(2000).nullable().optional(),
      isArchived: z.boolean().optional(),
      isMuted: z.boolean().optional(),
      digestEnabled: z.boolean().optional()
    }).strict().safeParse(request.body);
    if (!params.success || !body.success || Object.keys(body.data).length === 0) return reply.code(400).send({ error: "Invalid chat update" });
    const [existingChat] = await db.select({ isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!existingChat) return reply.code(404).send({ error: "Chat not found" });
    if (existingChat.isGroup && body.data.replyMode === "AUTO_REPLY") {
      return reply.code(400).send({ error: "Automatic replies are disabled for group chats. Groups can still be summarized." });
    }
    const [updated] = await db.update(chats).set(body.data).where(eq(chats.jid, params.data.jid)).returning();
    return updated ?? reply.code(404).send({ error: "Chat not found" });
  });
  app.post("/api/chats/:jid/read", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat" });
    const [chat] = await db.select({ lastReadAt: chats.lastReadAt }).from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    const readReceiptsEnabled = areReadReceiptsEnabled();
    const filters = [eq(messages.chatJid, params.data.jid), eq(messages.fromMe, false)];
    if (chat.lastReadAt) filters.push(gt(messages.timestamp, chat.lastReadAt));
    const unread = await db.select({ id: messages.id, senderJid: messages.senderJid, timestamp: messages.timestamp }).from(messages)
      .where(and(...filters)).orderBy(asc(messages.timestamp)).limit(200);
    const current = getSocket();
    let whatsappRead = false;
    if (unread.length) {
      const lastReadMessage = unread[unread.length - 1]!;
      // Local read state always advances when the dashboard conversation is opened.
      // The privacy switch controls only whether a WhatsApp read receipt is sent.
      const readAt = new Date();
      await db.update(messages).set({ readAt }).where(and(
        eq(messages.chatJid, params.data.jid), eq(messages.fromMe, false),
        lte(messages.timestamp, lastReadMessage.timestamp)
      ));
      await db.update(chats).set({ lastReadAt: lastReadMessage.timestamp }).where(eq(chats.jid, params.data.jid));
      if (readReceiptsEnabled && current) {
        try {
          await current.readMessages(unread.map((message) => ({
            remoteJid: params.data.jid, id: message.id, fromMe: false,
            ...(params.data.jid.endsWith("@g.us") ? { participant: message.senderJid } : {})
          })));
          whatsappRead = true;
        } catch (error) {
          request.log.warn({ err: error, chatJid: params.data.jid }, "WhatsApp read receipt could not be sent; local read state was saved");
        }
      }
    }
    return { success: true, localRead: true, whatsappRead, readCount: unread.length };
  });
  app.get("/api/chats/:jid/permissions", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat" });
    const [chat] = await db.select({ isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    if (!chat.isGroup) return { canSend: true };
    try {
      const canSend = await refreshGroupParticipantNames(params.data.jid);
      await db.update(chats).set({ canSend }).where(eq(chats.jid, params.data.jid));
      return { canSend };
    } catch (error) {
      request.log.warn({ err: error }, "Could not refresh group send permission");
      return reply.code(503).send({ error: "Could not verify this group's sending permissions. Try again shortly." });
    }
  });
  app.get("/api/chats/:jid/messages", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    const query = z.object({
      q: z.string().trim().max(120).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
      before: z.string().datetime().optional(),
      beforeId: z.string().min(1).max(200).optional()
    }).refine((value) => Boolean(value.before) === Boolean(value.beforeId), {
      message: "Both cursor fields are required together."
    }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: "Invalid chat message query" });
    const filters = [eq(messages.chatJid, params.data.jid)];
    if (query.data.q) filters.push(or(
      ilike(messages.content, `%${query.data.q}%`),
      ilike(messages.senderName, `%${query.data.q}%`)
    )!);
    if (query.data.before && query.data.beforeId) {
      const cursorTime = new Date(query.data.before);
      filters.push(or(
        lt(messages.timestamp, cursorTime),
        and(eq(messages.timestamp, cursorTime), lt(messages.id, query.data.beforeId))
      )!);
    }
    const rows = await db.select({
      id: messages.id, chatJid: messages.chatJid, senderJid: messages.senderJid,
      senderName: messages.senderName, content: messages.content, fromMe: messages.fromMe,
      quotedMessageId: messages.quotedMessageId, quotedSenderName: messages.quotedSenderName,
      quotedContent: messages.quotedContent, quotedFromMe: messages.quotedFromMe,
      readAt: messages.readAt, receiptStatus: messages.receiptStatus,
      timestamp: messages.timestamp, mediaType: messages.mediaType, mediaMimeType: messages.mediaMimeType,
      mediaThumbnail: messages.mediaThumbnail, mediaDuration: messages.mediaDuration,
      mediaFileName: messages.mediaFileName
    }).from(messages).where(and(...filters))
      .orderBy(desc(messages.timestamp), desc(messages.id)).limit(query.data.limit);
    if (!rows.length) return [];
    const reactionRows = await db.select({
      messageId: messageReactions.messageId, reactorJid: messageReactions.reactorJid,
      reactorName: messageReactions.reactorName, emoji: messageReactions.emoji,
      timestamp: messageReactions.timestamp
    }).from(messageReactions).where(inArray(messageReactions.messageId, rows.map((row) => row.id)))
      .orderBy(asc(messageReactions.timestamp));
    const reactionsByMessage = new Map<string, typeof reactionRows>();
    for (const reaction of reactionRows) {
      const current = reactionsByMessage.get(reaction.messageId) ?? [];
      current.push(reaction);
      reactionsByMessage.set(reaction.messageId, current);
    }
    return rows.map((row) => ({ ...row, reactions: reactionsByMessage.get(row.id) ?? [] }));
  });
  app.get("/api/chats/:jid/messages/:messageId", async (request, reply) => {
    const params = z.object({
      jid: z.string().min(3).max(180),
      messageId: z.string().min(1).max(200)
    }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid message lookup." });
    const [message] = await db.select({
      id: messages.id, chatJid: messages.chatJid, senderJid: messages.senderJid,
      senderName: messages.senderName, content: messages.content, fromMe: messages.fromMe,
      quotedMessageId: messages.quotedMessageId, quotedSenderName: messages.quotedSenderName,
      quotedContent: messages.quotedContent, quotedFromMe: messages.quotedFromMe,
      readAt: messages.readAt, receiptStatus: messages.receiptStatus,
      timestamp: messages.timestamp, mediaType: messages.mediaType, mediaMimeType: messages.mediaMimeType,
      mediaThumbnail: messages.mediaThumbnail, mediaDuration: messages.mediaDuration,
      mediaFileName: messages.mediaFileName
    }).from(messages).where(and(
      eq(messages.chatJid, params.data.jid), eq(messages.id, params.data.messageId)
    )).limit(1);
    if (!message) return reply.code(404).send({ error: "The original message is no longer available in this chat." });
    const reactions = await db.select({
      messageId: messageReactions.messageId, reactorJid: messageReactions.reactorJid,
      reactorName: messageReactions.reactorName, emoji: messageReactions.emoji,
      timestamp: messageReactions.timestamp
    }).from(messageReactions).where(and(
      eq(messageReactions.chatJid, params.data.jid),
      eq(messageReactions.messageId, params.data.messageId)
    )).orderBy(asc(messageReactions.timestamp));
    return { ...message, reactions };
  });
  app.get("/api/chats/:jid/media", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(60),
      type: z.enum(["IMAGE", "VIDEO", "AUDIO", "VOICE_NOTE", "DOCUMENT", "STICKER"]).optional(),
      before: z.string().datetime().optional(),
      beforeId: z.string().min(1).max(200).optional()
    }).refine((value) => Boolean(value.before) === Boolean(value.beforeId), {
      message: "Both cursor fields are required together."
    }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: "Invalid media gallery request." });
    const filters = [eq(messages.chatJid, params.data.jid), sql`${messages.mediaType} is not null`];
    if (query.data.type) filters.push(eq(messages.mediaType, query.data.type));
    if (query.data.before && query.data.beforeId) {
      const cursorTime = new Date(query.data.before);
      filters.push(or(lt(messages.timestamp, cursorTime),
        and(eq(messages.timestamp, cursorTime), lt(messages.id, query.data.beforeId)))!);
    }
    const rows = await db.select({
      id: messages.id, senderName: messages.senderName, content: messages.content,
      fromMe: messages.fromMe, timestamp: messages.timestamp, mediaType: messages.mediaType,
      mediaMimeType: messages.mediaMimeType, mediaThumbnail: messages.mediaThumbnail,
      mediaDuration: messages.mediaDuration, mediaFileName: messages.mediaFileName
    }).from(messages).where(and(...filters))
      .orderBy(desc(messages.timestamp), desc(messages.id)).limit(query.data.limit + 1);
    const hasMore = rows.length > query.data.limit;
    const items = rows.slice(0, query.data.limit);
    const last = items[items.length - 1];
    return { items, hasMore,
      nextCursor: hasMore && last ? { before: last.timestamp.toISOString(), beforeId: last.id } : null };
  });
  app.get("/api/chats/:jid/messages/:messageId/media", async (request, reply) => {
    const params = z.object({ jid: z.string().min(3).max(180), messageId: z.string().min(1).max(200) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid media request." });
    const [message] = await db.select({
      mediaType: messages.mediaType, mediaMimeType: messages.mediaMimeType,
      mediaFileName: messages.mediaFileName, mediaPayload: messages.mediaPayload
    }).from(messages).where(and(
      eq(messages.chatJid, params.data.jid), eq(messages.id, params.data.messageId)
    )).limit(1);
    if (!message) return reply.code(404).send({ error: "Message not found." });
    if (!message.mediaPayload || !message.mediaType) return reply.code(410).send({ error: "This media is no longer available from WhatsApp." });
    const mediaKind = ({ IMAGE: "image", VIDEO: "video", DOCUMENT: "document", AUDIO: "audio", VOICE_NOTE: "audio", STICKER: "sticker" } as Record<string, string>)[message.mediaType];
    if (!mediaKind) return reply.code(415).send({ error: "Unsupported media type." });
    if (activeMediaDownloads >= MAX_CONCURRENT_MEDIA_DOWNLOADS) {
      return reply.code(429).send({ error: "Two media files are already being prepared. Try again shortly." });
    }
    activeMediaDownloads++;
    try {
      const stored = JSON.parse(message.mediaPayload, BufferJSON.reviver) as { type?: string; content?: unknown };
      if (stored.type !== message.mediaType || !stored.content) return reply.code(410).send({ error: "Media information is incomplete." });
      const stream = await downloadContentFromMessage(stored.content as never, mediaKind as never);
      const limits: Record<string, number> = {
        STICKER: 1.5 * 1024 * 1024, IMAGE: 10 * 1024 * 1024,
        VIDEO: 20 * 1024 * 1024, AUDIO: 16 * 1024 * 1024,
        VOICE_NOTE: 16 * 1024 * 1024, DOCUMENT: 20 * 1024 * 1024
      };
      const maxBytes = limits[message.mediaType] ?? 10 * 1024 * 1024;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of stream) {
        const part = Buffer.from(chunk);
        totalBytes += part.byteLength;
        if (totalBytes > maxBytes) {
          return reply.code(413).send({ error: "This file is larger than the safe preview limit for its type." });
        }
        chunks.push(part);
      }
      if (!totalBytes) return reply.code(410).send({ error: "WhatsApp returned an empty media file." });
      const candidateMime = (message.mediaMimeType || "").split(";")[0]?.trim().toLowerCase() || "";
      const mime = message.mediaType === "STICKER" ? "image/webp" :
        message.mediaType === "IMAGE" && /^image\/(jpeg|png|webp|gif)$/.test(candidateMime) ? candidateMime :
        message.mediaType === "VIDEO" && /^video\/(mp4|3gpp|quicktime)$/.test(candidateMime) ? candidateMime :
        ["AUDIO", "VOICE_NOTE"].includes(message.mediaType) && /^audio\/(ogg|mpeg|mp4|webm|wav)$/.test(candidateMime) ? candidateMime :
        message.mediaType === "DOCUMENT" && /^(application\/pdf|text\/plain|application\/msword|application\/vnd\.(openxmlformats-officedocument|ms-excel|ms-powerpoint)|application\/zip)$/.test(candidateMime) ? candidateMime :
        "application/octet-stream";
      const safeName = (message.mediaFileName || "whatsapp-media").replace(/[\\r\\n"]/g, "_").slice(0, 120);
      const disposition = message.mediaType === "DOCUMENT" ? "attachment" : "inline";
      return reply.type(mime)
        .header("Cache-Control", "private, no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Length", String(totalBytes))
        .header("Content-Disposition", `${disposition}; filename="${safeName}"`)
        .send(Buffer.concat(chunks, totalBytes));
    } catch (error) {
      request.log.warn({ err: error }, "WhatsApp media download failed");
      return reply.code(502).send({ error: "WhatsApp could not retrieve this media. It may have expired." });
    } finally {
      activeMediaDownloads = Math.max(0, activeMediaDownloads - 1);
    }
  });
    app.post("/api/chats/:jid/messages/:messageId/reaction", async (request, reply) => {
    const params = z.object({ jid: z.string().min(3).max(180), messageId: z.string().min(1).max(200) }).safeParse(request.params);
    const body = z.object({ emoji: z.string().max(16) }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid reaction." });
    const [message] = await db.select().from(messages)
      .where(and(eq(messages.chatJid, params.data.jid), eq(messages.id, params.data.messageId))).limit(1);
    if (!message) return reply.code(404).send({ error: "Message not found in this conversation." });
    const socket = getSocket();
    if (!socket) return reply.code(503).send({ error: "WhatsApp is not connected." });
    try {
      await socket.sendMessage(params.data.jid, { react: {
        text: body.data.emoji,
        key: { remoteJid: params.data.jid, id: message.id, fromMe: message.fromMe,
          ...(params.data.jid.endsWith("@g.us") && !message.fromMe ? { participant: message.senderJid } : {}) }
      } });
      const reactorJid = socket.user?.id ?? "self";
      const reactionAt = new Date();
      if (!body.data.emoji) {
        await db.delete(messageReactions).where(and(
          eq(messageReactions.messageId, message.id), eq(messageReactions.reactorJid, reactorJid)
        ));
        return { success: true, reaction: null };
      }
      const savedReaction = {
        chatJid: params.data.jid, messageId: message.id, reactorJid,
        reactorName: "You", emoji: body.data.emoji, timestamp: reactionAt
      };
      await db.insert(messageReactions).values(savedReaction).onConflictDoUpdate({
        target: [messageReactions.messageId, messageReactions.reactorJid],
        set: { emoji: body.data.emoji, reactorName: "You", timestamp: reactionAt }
      });
      return { success: true, reaction: savedReaction };
    } catch (error) {
      request.log.error({ err: error }, "WhatsApp reaction failed");
      return reply.code(502).send({ error: "WhatsApp could not send this reaction." });
    }
  });
  app.get("/api/chats/:jid/avatar", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat" });
    const [chat] = await db.select({ isGroup: chats.isGroup }).from(chats)
      .where(eq(chats.jid, params.data.jid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    if (!chat.isGroup) return { url: null };
    const socket = getSocket();
    if (!socket) return reply.code(503).send({ error: "WhatsApp is not connected" });
    try {
      return { url: await socket.profilePictureUrl(params.data.jid, "image").catch(() => null) };
    } catch { return { url: null }; }
  });
  app.post("/api/chats/:jid/messages", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    const body = z.object({ content: z.string().trim().min(1).max(4000), quotedMessageId: z.string().min(1).max(200).optional() }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Enter a message of up to 4,000 characters." });
    const [chat] = await db.select({ name: chats.name, isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    let canSend = !chat.isGroup;
    if (chat.isGroup) {
      try {
        canSend = await getGroupSendPermission(params.data.jid);
        await db.update(chats).set({ canSend }).where(eq(chats.jid, params.data.jid));
      } catch { return reply.code(503).send({ error: "Could not verify this group's sending permissions. Try again shortly." }); }
    }
    const socket = getSocket();
    const decision = evaluateSendPolicy({ intent: "MANUAL", isGroup: chat.isGroup, canSend, connected: Boolean(socket) });
    if (!decision.allowed) return reply.code(decision.status).send({ error: decision.reason });
    if (!socket) return reply.code(503).send({ error: "WhatsApp is not connected." });
    let quoted: { key: Record<string, unknown>; message: { conversation: string } } | undefined;
    let quoteSnapshot: { id: string; senderName: string; content: string; fromMe: boolean } | undefined;
    if (body.data.quotedMessageId) {
      const [quotedMessage] = await db.select().from(messages).where(and(eq(messages.chatJid, params.data.jid), eq(messages.id, body.data.quotedMessageId))).limit(1);
      if (!quotedMessage) return reply.code(404).send({ error: "The message you are replying to could not be found." });
      quoted = { key: { remoteJid: params.data.jid, id: quotedMessage.id, fromMe: quotedMessage.fromMe,
        ...(chat.isGroup && !quotedMessage.fromMe ? { participant: quotedMessage.senderJid } : {}) },
        message: { conversation: quotedMessage.content } };
      quoteSnapshot = { id: quotedMessage.id, senderName: quotedMessage.senderName, content: quotedMessage.content, fromMe: quotedMessage.fromMe };
    }
    const idempotencyKey = request.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string") {
      return reply.code(400).send({ error: "Message request ID is missing. Refresh the composer and try again." });
    }
    const delivery = await sendOutboundMessage(socket, {
      idempotencyKey, chatJid: params.data.jid, content: body.data.content,
      source: "MANUAL", ...(quoted ? { quoted } : {}), ...(quoteSnapshot ? { quotedMessage: quoteSnapshot } : {})
    });
    if (delivery.status === "SENT") {
      return { success: true, saved: delivery.saved !== false, id: delivery.messageId, duplicate: delivery.duplicate === true };
    }
    if (delivery.status === "NOT_CONNECTED") return reply.code(503).send({ error: delivery.error });
    if (delivery.status === "UNCERTAIN") return reply.code(409).send({ error: delivery.error, delivery: "UNCERTAIN" });
    if (delivery.status === "PROCESSING") return reply.code(409).send({ error: "This message is already being submitted. Wait for its result." });
    return reply.code(409).send({ error: delivery.error ?? "This message request conflicts with an earlier send." });
  });
  app.post("/api/chats/:jid/messages/:messageId/generate-reply", async (request, reply) => {
    const params = z.object({ jid: z.string().min(3).max(180), messageId: z.string().min(1).max(200) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid message." });
    const [chat] = await db.select({ isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found." });
    if (chat.isGroup) return reply.code(403).send({ error: "AI reply generation is disabled in group chats." });
    const [trigger] = await db.select().from(messages).where(and(eq(messages.chatJid, params.data.jid), eq(messages.id, params.data.messageId))).limit(1);
    if (!trigger) return reply.code(404).send({ error: "Message not found." });
    if (trigger.fromMe) return reply.code(403).send({ error: "A reply can only be generated for a message sent to you." });
    try { return { content: await draftReply(params.data.jid, trigger.content, trigger.id) }; }
    catch (error) { request.log.error({ err: error }, "Contextual reply generation failed"); return reply.code(502).send({ error: "Could not generate a reply. Try again." }); }
  });
  app.delete("/api/chats/:jid/messages/:messageId", async (request, reply) => {
    const params = z.object({ jid: z.string().min(3).max(180), messageId: z.string().min(1).max(200) }).safeParse(request.params);
    const body = z.object({ scope: z.enum(["me", "everyone"]) }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Choose where to delete this message." });
    const [message] = await db.select().from(messages).where(and(eq(messages.chatJid, params.data.jid), eq(messages.id, params.data.messageId))).limit(1);
    if (!message) return reply.code(404).send({ error: "Message not found." });
    if (body.data.scope === "everyone" && !message.fromMe) return reply.code(403).send({ error: "You can only delete your own messages for everyone." });
    const socket = getSocket();
    if (!socket) return reply.code(503).send({ error: "WhatsApp is not connected." });
    const key = { remoteJid: params.data.jid, id: message.id, fromMe: message.fromMe,
      ...(params.data.jid.endsWith("@g.us") && !message.fromMe ? { participant: message.senderJid } : {}) };
    try {
      if (body.data.scope === "everyone") {
        await socket.sendMessage(params.data.jid, { delete: key });
        await db.update(messages).set({ content: "[Message deleted]", mediaType: null, mediaMimeType: null, mediaThumbnail: null, mediaDuration: null, mediaFileName: null })
          .where(and(eq(messages.chatJid, params.data.jid), eq(messages.id, params.data.messageId)));
      } else {
        await socket.chatModify({ deleteForMe: { key, deleteMedia: true, timestamp: message.timestamp.getTime() } }, params.data.jid);
        await db.delete(messages).where(and(eq(messages.chatJid, params.data.jid), eq(messages.id, params.data.messageId)));
      }
      return { success: true, scope: body.data.scope };
    } catch (error) {
      request.log.error({ err: error }, "WhatsApp message deletion failed");
      return reply.code(502).send({ error: "WhatsApp could not delete this message. Check the conversation and try again." });
    }
  });
  app.delete("/api/chats/:jid/cleanup", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat" });
    const [existing] = await db.select({ jid: chats.jid, name: chats.name })
      .from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!existing) return reply.code(404).send({ error: "Chat not found" });
    await db.transaction(async (tx) => {
      await tx.delete(aiActivity).where(eq(aiActivity.chatJid, params.data.jid));
      await tx.delete(statusWatchers).where(eq(statusWatchers.jid, params.data.jid));
      await tx.delete(chats).where(eq(chats.jid, params.data.jid));
    });
    await setStatusWatcherContact(params.data.jid, false);
    return { success: true, removed: existing.name, scope: "local_database_only" };
  });
  app.post("/api/chats/:jid/history", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    const body = z.object({ count: z.coerce.number().int().min(10).max(50).default(50) }).safeParse(request.body ?? {});
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid history request" });
    try {
      const requestId = await requestOlderHistory(params.data.jid, body.data.count);
      return { success: true, requestId, requested: body.data.count };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not request older messages";
      return reply.code(message.includes("not connected") ? 503 : 409).send({ error: message });
    }
  });
  app.post("/api/chats/:jid/summarize", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat" });
    const [chat] = await db.select({ isMuted: chats.isMuted })
      .from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    if (chat.isMuted) return reply.code(409).send({ error: "This chat is muted. Unmute it to generate a summary." });
    try {
      const result = await summarizeChat(params.data.jid, "manual", 1);
      if (!result) return reply.code(409).send({ error: "No unsummarized messages are available" });
      return { id: result.id, processedChats: 1, processedMessages: result.processedMessages };
    } catch (error) { request.log.error(error); return reply.code(502).send({ error: "Summary generation failed" }); }
  });
  app.get("/api/chats/:jid/insights", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    const query = z.object({ days: z.coerce.number().int().min(1).max(30).default(7) }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: "Invalid group insights request." });
    const [chat] = await db.select({ isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found." });
    if (!chat.isGroup) return reply.code(400).send({ error: "Insights are available for group chats only." });
    const days = query.data.days;
    const [participants, daily, totals] = await Promise.all([
      pool.query(`SELECT sender_name, count(*)::int AS message_count, max("timestamp") AS last_seen
        FROM messages WHERE chat_jid = $1 AND "timestamp" >= now() - ($2::int * interval '1 day')
        GROUP BY sender_name ORDER BY message_count DESC, sender_name ASC LIMIT 12`, [params.data.jid, days]),
      pool.query(`SELECT to_char(date_trunc('day', "timestamp"), 'YYYY-MM-DD') AS day, count(*)::int AS message_count
        FROM messages WHERE chat_jid = $1 AND "timestamp" >= now() - ($2::int * interval '1 day')
        GROUP BY date_trunc('day', "timestamp") ORDER BY date_trunc('day', "timestamp") ASC`, [params.data.jid, days]),
      pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE is_summarized = false)::int AS unsummarized
        FROM messages WHERE chat_jid = $1 AND "timestamp" >= now() - ($2::int * interval '1 day')`, [params.data.jid, days])
    ]);
    return {
      days, totalMessages: totals.rows[0]?.total ?? 0,
      unsummarizedMessages: totals.rows[0]?.unsummarized ?? 0,
      participants: participants.rows.map((row) => ({ name: row.sender_name, messageCount: row.message_count, lastSeen: row.last_seen })),
      dailyActivity: daily.rows
    };
  });
  app.get("/api/scheduled-messages", async (request) => {
    const query = z.object({
      chatJid: z.string().min(3).max(180).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50)
    }).parse(request.query);
    return db.select({
      id: scheduledMessages.id, chatJid: scheduledMessages.chatJid, chatName: chats.name,
      content: scheduledMessages.content, sendAt: scheduledMessages.sendAt, recurrence: scheduledMessages.recurrence, status: scheduledMessages.status,
      sentAt: scheduledMessages.sentAt, lastError: scheduledMessages.lastError, createdAt: scheduledMessages.createdAt
    }).from(scheduledMessages).innerJoin(chats, eq(scheduledMessages.chatJid, chats.jid))
      .where(query.chatJid ? eq(scheduledMessages.chatJid, query.chatJid) : undefined)
      .orderBy(asc(scheduledMessages.sendAt)).limit(query.limit);
  });
  app.post("/api/scheduled-messages", async (request, reply) => {
    const body = z.object({
      chatJid: z.string().min(3).max(180),
      content: z.string().trim().min(1).max(4000),
      sendAt: z.string().datetime({ offset: true }),
      recurrence: z.enum(["NONE", "DAILY", "WEEKLY", "MONTHLY"]).default("NONE")
    }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Choose a chat, message and valid send time." });
    const sendAt = new Date(body.data.sendAt);
    if (sendAt.getTime() < Date.now() + 10_000 || sendAt.getTime() > Date.now() + 365 * 86_400_000) {
      return reply.code(400).send({ error: "Scheduled time must be at least 10 seconds from now and within one year." });
    }
    const [chat] = await db.select({ jid: chats.jid, isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, body.data.chatJid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found." });
    let canSend = !chat.isGroup;
    if (chat.isGroup) {
      try { canSend = await getGroupSendPermission(chat.jid); }
      catch { return reply.code(503).send({ error: "Could not verify this group's sending permissions." }); }
    }
    const decision = evaluateSendPolicy({ intent: "SCHEDULED", isGroup: chat.isGroup, canSend, connected: false, phase: "CREATE" });
    if (!decision.allowed) return reply.code(decision.status).send({ error: decision.reason });
    const [created] = await db.insert(scheduledMessages).values({
      chatJid: chat.jid, content: body.data.content, sendAt,
      recurrence: body.data.recurrence === "NONE" ? null : body.data.recurrence
    }).returning({ id: scheduledMessages.id });
    return { success: true, id: created?.id };
  });
  app.patch("/api/scheduled-messages/:id", async (request, reply) => {
    const params = outputParams.safeParse(request.params);
    const body = z.object({
      content: z.string().trim().min(1).max(4000).optional(),
      sendAt: z.string().datetime({ offset: true }).optional(),
      recurrence: z.enum(["NONE", "DAILY", "WEEKLY", "MONTHLY"]).optional()
    }).strict().safeParse(request.body);
    if (!params.success || !body.success || !Object.keys(body.data).length) return reply.code(400).send({ error: "Provide a valid message, send time or repeat setting." });
    const sendAt = body.data.sendAt ? new Date(body.data.sendAt) : undefined;
    if (sendAt && (sendAt.getTime() < Date.now() + 10_000 || sendAt.getTime() > Date.now() + 365 * 86_400_000)) {
      return reply.code(400).send({ error: "Scheduled time must be at least 10 seconds from now and within one year." });
    }
    const update = {
      ...(body.data.content !== undefined ? { content: body.data.content } : {}),
      ...(sendAt ? { sendAt } : {}),
      ...(body.data.recurrence !== undefined ? { recurrence: body.data.recurrence === "NONE" ? null : body.data.recurrence } : {}),
      lastError: null
    };
    const [updated] = await db.update(scheduledMessages).set(update)
      .where(and(eq(scheduledMessages.id, params.data.id), eq(scheduledMessages.status, "SCHEDULED")))
      .returning({ id: scheduledMessages.id });
    if (!updated) return reply.code(409).send({ error: "Only a message that is still scheduled can be edited." });
    return { success: true };
  });
  app.patch("/api/scheduled-messages/:id/cancel", async (request, reply) => {
    const params = outputParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid scheduled message." });
    const [cancelled] = await db.update(scheduledMessages).set({ status: "CANCELLED" })
      .where(and(eq(scheduledMessages.id, params.data.id), eq(scheduledMessages.status, "SCHEDULED")))
      .returning({ id: scheduledMessages.id });
    if (!cancelled) return reply.code(409).send({ error: "This message is no longer waiting to be sent." });
    return { success: true };
  });
  app.post("/api/automation-rules/preview", async (request, reply) => {
    const body = z.object({
      chatJid: z.string().min(3).max(180),
      content: z.string().trim().min(1).max(4000),
      senderName: z.string().trim().min(1).max(120).default("Preview sender"),
      candidate: z.object({
        name: z.string().trim().min(1).max(80),
        triggerKeyword: z.string().trim().min(2).max(100),
        responseText: z.string().trim().min(1).max(2000),
        matchType: z.enum(["CONTAINS", "EXACT", "STARTS_WITH"]),
        caseSensitive: z.boolean(),
        senderContains: z.string().trim().max(120).nullable(),
        priority: z.number().int().min(0).max(1000),
        cooldownSeconds: z.number().int().min(0).max(86400)
      }).strict()
    }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Choose a chat and enter a sample incoming message." });
    const [chat] = await db.select({ isGroup: chats.isGroup, isMuted: chats.isMuted }).from(chats)
      .where(eq(chats.jid, body.data.chatJid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found." });
    if (chat.isGroup) return reply.code(400).send({ error: "Group reply rules are disabled." });
    const rules = await db.select().from(automationRules)
      .where(and(eq(automationRules.chatJid, body.data.chatJid), eq(automationRules.enabled, true)))
      .orderBy(desc(automationRules.priority), asc(automationRules.createdAt), asc(automationRules.id)).limit(50);
    const candidate = {
      ...body.data.candidate, id: -1, enabled: true, lastMatchedAt: null,
      createdAt: new Date(Date.now() + 1)
    };
    const evaluation = evaluateAutomationRules([...rules, candidate], body.data.content, body.data.senderName);
    const winner = chat.isMuted ? null : evaluation.winner;
    return {
      matchedRule: winner ? {
        id: winner.id, name: winner.name, priority: winner.priority, isPreviewCandidate: winner.id === -1
      } : null,
      matchingRuleIds: evaluation.matchingRuleIds, coolingDownRuleIds: evaluation.coolingDownRuleIds,
      muted: chat.isMuted,
      action: chat.isMuted ? "SUPPRESSED_MUTED" : winner ? "CREATE_DRAFT_FOR_APPROVAL" : "NO_RULE_MATCH"
    };
  });
  app.get("/api/automation-rules", async (request) => {
    const query = z.object({ chatJid: z.string().min(3).max(180).optional() }).parse(request.query);
    return db.select({
      id: automationRules.id, chatJid: automationRules.chatJid, chatName: chats.name,
      name: automationRules.name, triggerKeyword: automationRules.triggerKeyword,
      responseText: automationRules.responseText, matchType: automationRules.matchType,
      caseSensitive: automationRules.caseSensitive, senderContains: automationRules.senderContains,
      priority: automationRules.priority, cooldownSeconds: automationRules.cooldownSeconds,
      lastMatchedAt: automationRules.lastMatchedAt, enabled: automationRules.enabled,
      createdAt: automationRules.createdAt
    }).from(automationRules).innerJoin(chats, eq(automationRules.chatJid, chats.jid))
      .where(query.chatJid ? eq(automationRules.chatJid, query.chatJid) : undefined)
      .orderBy(desc(automationRules.createdAt)).limit(100);
  });
  app.post("/api/automation-rules", async (request, reply) => {
    const body = z.object({
      chatJid: z.string().min(3).max(180),
      name: z.string().trim().min(1).max(80),
      triggerKeyword: z.string().trim().min(2).max(100),
      responseText: z.string().trim().min(1).max(2000),
      matchType: z.enum(["CONTAINS", "EXACT", "STARTS_WITH"]).default("CONTAINS"),
      caseSensitive: z.boolean().default(false),
      senderContains: z.string().trim().max(120).optional(),
      priority: z.number().int().min(0).max(1000).default(100),
      cooldownSeconds: z.number().int().min(0).max(86400).default(0)
    }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "A chat, rule name, keyword and reply text are required." });
    const [chat] = await db.select({ isGroup: chats.isGroup }).from(chats).where(eq(chats.jid, body.data.chatJid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found." });
    if (chat.isGroup) return reply.code(400).send({ error: "Keyword reply rules are only available for individual chats. Group replies are disabled." });
    const [created] = await db.insert(automationRules).values(body.data).returning({ id: automationRules.id });
    return { success: true, id: created?.id };
  });
  app.patch("/api/automation-rules/:id", async (request, reply) => {
    const params = outputParams.safeParse(request.params);
    const body = z.object({
      name: z.string().trim().min(1).max(80).optional(),
      triggerKeyword: z.string().trim().min(2).max(100).optional(),
      responseText: z.string().trim().min(1).max(2000).optional(),
      matchType: z.enum(["CONTAINS", "EXACT", "STARTS_WITH"]).optional(),
      caseSensitive: z.boolean().optional(),
      senderContains: z.string().trim().max(120).nullable().optional(),
      priority: z.number().int().min(0).max(1000).optional(),
      cooldownSeconds: z.number().int().min(0).max(86400).optional(),
      enabled: z.boolean().optional()
    }).strict().safeParse(request.body);
    if (!params.success || !body.success || !Object.keys(body.data).length) return reply.code(400).send({ error: "Invalid rule update." });
    const [updated] = await db.update(automationRules).set({ ...body.data, updatedAt: new Date() })
      .where(eq(automationRules.id, params.data.id)).returning({ id: automationRules.id });
    if (!updated) return reply.code(404).send({ error: "Rule not found." });
    return { success: true };
  });
  app.get("/api/automation-rules/:id/runs", async (request, reply) => {
    const params = outputParams.safeParse(request.params);
    const query = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: "Invalid rule history request." });
    return db.select({
      id: automationRuleRuns.id, ruleId: automationRuleRuns.ruleId,
      triggerMessageId: automationRuleRuns.triggerMessageId, triggerContent: messages.content,
      outputId: automationRuleRuns.outputId, outcome: automationRuleRuns.outcome,
      detail: automationRuleRuns.detail, createdAt: automationRuleRuns.createdAt
    }).from(automationRuleRuns).leftJoin(messages, eq(automationRuleRuns.triggerMessageId, messages.id))
      .where(eq(automationRuleRuns.ruleId, params.data.id))
      .orderBy(desc(automationRuleRuns.createdAt)).limit(query.data.limit);
  });
  app.delete("/api/automation-rules/:id", async (request, reply) => {
    const params = outputParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid rule." });
    const [deleted] = await db.delete(automationRules).where(eq(automationRules.id, params.data.id)).returning({ id: automationRules.id });
    if (!deleted) return reply.code(404).send({ error: "Rule not found." });
    return { success: true };
  });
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
            sendAt: nextScheduledOccurrence(item.sendAt, item.recurrence, now),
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
            const next = nextScheduledOccurrence(claimed.sendAt, claimed.recurrence, now);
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
    return { success: true, summaries, pruned };
  });
}
