import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq, gt, ilike, lte, lt, ne, or, sql } from "drizzle-orm";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { BufferJSON, downloadContentFromMessage } from "@whiskeysockets/baileys";
import { z } from "zod";
import { db } from "../db/index.js";
import { aiActivity, aiOutputs, apiSessions, automationRules, chats, dailyDigests, messageJobs, messages, scheduledMessages, statusWatchers } from "../db/schema.js";
import { draftReply } from "../ai/drafter.js";
import { generateText } from "ai";
import { aiConfig, getAIModel } from "../ai/provider.js";
import { summarizeEligibleGroups, summarizeGroup } from "../ai/summarizer.js";
import { getGroupSendPermission, getSocket, getWhatsAppStatus, logoutWhatsApp, requestOlderHistory, requestPairingCode, setStatusWatcherContact, startWhatsApp } from "../whatsapp/socket.js";
import { pruneOldMessages } from "../services/cleanup.js";
import { refreshGroupParticipantNames } from "../whatsapp/processor.js";

function nextScheduledOccurrence(previous: Date, recurrence: string): Date {
  const next = new Date(previous);
  if (recurrence === "DAILY") next.setUTCDate(next.getUTCDate() + 1);
  else if (recurrence === "WEEKLY") next.setUTCDate(next.getUTCDate() + 7);
  else if (recurrence === "MONTHLY") {
    const day = next.getUTCDate();
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    next.setUTCDate(Math.min(day, lastDay));
  }
  return next;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
const hashSessionToken = (token: string) => createHash("sha256").update(token).digest("hex");
async function auth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = request.headers.authorization?.replace(/^Bearer\\s+/i, "") ?? "";
  if (!token) { await reply.code(401).send({ error: "Unauthorized" }); return; }
  const [session] = await db.select({ id: apiSessions.id }).from(apiSessions).where(and(
    eq(apiSessions.tokenHash, hashSessionToken(token)),
    gt(apiSessions.expiresAt, new Date()),
    sql`${apiSessions.revokedAt} IS NULL`
  )).limit(1);
  if (session) {
    await db.update(apiSessions).set({ lastSeenAt: new Date() }).where(and(
      eq(apiSessions.id, session.id),
      lt(apiSessions.lastSeenAt, new Date(Date.now() - 5 * 60_000))
    ));
    return;
  }
  if (!safeEqual(token, process.env.APP_API_KEY ?? "")) await reply.code(401).send({ error: "Unauthorized" });
}
let activeMediaDownloads = 0;
const MAX_CONCURRENT_MEDIA_DOWNLOADS = 2;
const jidParams = z.object({ jid: z.string().min(3).max(180) });
const outputParams = z.object({ id: z.coerce.number().int().positive() });
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async (_request, reply) => reply.code(200).send({ status: "ok", whatsapp: getWhatsAppStatus().state }));
  app.addHook("preHandler", async (request, reply) => {
    if (request.url === "/health" || request.url === "/api/auth/session" || request.url === "/api/cron/daily-digest" || request.url === "/api/cron/dispatch") return;
    await auth(request, reply);
  });
  app.post("/api/auth/session", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const body = z.object({
      apiKey: z.string().min(24).max(512),
      deviceName: z.string().trim().min(1).max(80).default("Unknown device")
    }).strict().safeParse(request.body);
    if (!body.success || !safeEqual(body.data.apiKey, process.env.APP_API_KEY ?? "")) {
      return reply.code(401).send({ error: "The backend API key is incorrect." });
    }
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    await db.delete(apiSessions).where(lt(apiSessions.expiresAt, now));
    await db.insert(apiSessions).values({
      id, tokenHash: hashSessionToken(token),
      deviceName: body.data.deviceName.replace(/[\\r\\n\\t]/g, " ").slice(0, 80),
      createdAt: now, lastSeenAt: now, expiresAt
    });
    reply.header("Cache-Control", "no-store");
    return { token, expiresAt: expiresAt.toISOString(), sessionId: id };
  });
  app.get("/api/auth/sessions", async () => db.select({
    id: apiSessions.id, deviceName: apiSessions.deviceName,
    createdAt: apiSessions.createdAt, lastSeenAt: apiSessions.lastSeenAt,
    expiresAt: apiSessions.expiresAt
  }).from(apiSessions).where(and(
    gt(apiSessions.expiresAt, new Date()),
    sql`${apiSessions.revokedAt} IS NULL`
  )).orderBy(desc(apiSessions.lastSeenAt)));
  app.delete("/api/auth/sessions/:id", async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid device session." });
    const [revoked] = await db.update(apiSessions).set({ revokedAt: new Date() }).where(and(
      eq(apiSessions.id, params.data.id),
      sql`${apiSessions.revokedAt} IS NULL`
    )).returning({ id: apiSessions.id });
    if (!revoked) return reply.code(404).send({ error: "Device session not found or already revoked." });
    return { success: true };
  });
  app.get("/api/data/export", async (_request, reply) => {
    const [chatRows, messageRows, outputRows, digestRows, scheduledRows, ruleRows, activityRows, watcherRows] = await Promise.all([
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
      db.select().from(statusWatchers)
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
        automationRules: ruleRows, aiActivity: activityRows, statusWatchers: watcherRows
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
    });
    return { success: true, whatsappSessionPreserved: true };
  });
  app.get("/api/operations/queue", async () => {
    const jobs = await db.select({
      status: messageJobs.status,
      count: sql<number>`count(*)::int`
    }).from(messageJobs).groupBy(messageJobs.status);
    const memory = process.memoryUsage();
    return {
      jobs,
      uptimeSeconds: Math.floor(process.uptime()),
      memoryMb: {
        rss: Math.round(memory.rss / 1024 / 1024),
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024)
      },
      whatsapp: getWhatsAppStatus().state
    };
  });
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
      limit: z.coerce.number().int().min(1).max(200).default(100)
    }).parse(request.query);
    const filters = [];
    const search = query.q?.trim();
    if (search) filters.push(or(
      ilike(messages.content, `%${search}%`),
      ilike(messages.senderName, `%${search}%`),
      ilike(chats.name, `%${search}%`)
    )!);
    if (query.chatJid) filters.push(eq(messages.chatJid, query.chatJid));
    if (query.sender) filters.push(eq(messages.senderName, query.sender));
    const where = filters.length ? and(...filters) : undefined;
    return db.select({
      id: messages.id, chatJid: messages.chatJid, chatName: chats.name,
      senderName: messages.senderName, content: messages.content,
      fromMe: messages.fromMe, timestamp: messages.timestamp, mediaType: messages.mediaType,
      mediaMimeType: messages.mediaMimeType, mediaThumbnail: messages.mediaThumbnail,
      mediaDuration: messages.mediaDuration, mediaFileName: messages.mediaFileName
    }).from(messages).innerJoin(chats, eq(messages.chatJid, chats.jid))
      .where(where ? and(where, eq(chats.isMuted, false)) : eq(chats.isMuted, false)).orderBy(desc(messages.timestamp)).limit(query.limit);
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
    const filters = [eq(messages.chatJid, params.data.jid), eq(messages.fromMe, false)];
    if (chat.lastReadAt) filters.push(gt(messages.timestamp, chat.lastReadAt));
    const unread = await db.select({ id: messages.id, senderJid: messages.senderJid, timestamp: messages.timestamp }).from(messages)
      .where(and(...filters)).orderBy(asc(messages.timestamp)).limit(200);
    const current = getSocket();
    if (!current) return { success: true, whatsappRead: false, readCount: 0 };
    if (unread.length) {
      await current.readMessages(unread.map((message) => ({
        remoteJid: params.data.jid, id: message.id, fromMe: false,
        ...(params.data.jid.endsWith("@g.us") ? { participant: message.senderJid } : {})
      })));
      await db.update(chats).set({ lastReadAt: unread[unread.length - 1]!.timestamp }).where(eq(chats.jid, params.data.jid));
    }
    return { success: true, whatsappRead: true, readCount: unread.length };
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
    return db.select({
      id: messages.id, chatJid: messages.chatJid, senderJid: messages.senderJid,
      senderName: messages.senderName, content: messages.content, fromMe: messages.fromMe,
      timestamp: messages.timestamp, mediaType: messages.mediaType, mediaMimeType: messages.mediaMimeType,
      mediaThumbnail: messages.mediaThumbnail, mediaDuration: messages.mediaDuration,
      mediaFileName: messages.mediaFileName
    }).from(messages).where(and(...filters))
      .orderBy(desc(messages.timestamp), desc(messages.id)).limit(query.data.limit);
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
    const body = z.object({ emoji: z.string().min(1).max(16) }).safeParse(request.body);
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
      return { success: true };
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
    if (chat.isGroup) {
      try {
        const canSend = await getGroupSendPermission(params.data.jid);
        await db.update(chats).set({ canSend }).where(eq(chats.jid, params.data.jid));
        if (!canSend) return reply.code(403).send({ error: "Only group admins can send messages in this group." });
      } catch { return reply.code(503).send({ error: "Could not verify this group's sending permissions. Try again shortly." }); }
    }
    const socket = getSocket();
    if (!socket) return reply.code(503).send({ error: "WhatsApp is not connected" });
    let quoted: { key: Record<string, unknown>; message: { conversation: string } } | undefined;
    if (body.data.quotedMessageId) {
      const [quotedMessage] = await db.select().from(messages).where(and(eq(messages.chatJid, params.data.jid), eq(messages.id, body.data.quotedMessageId))).limit(1);
      if (!quotedMessage) return reply.code(404).send({ error: "The message you are replying to could not be found." });
      quoted = { key: { remoteJid: params.data.jid, id: quotedMessage.id, fromMe: quotedMessage.fromMe,
        ...(chat.isGroup && !quotedMessage.fromMe ? { participant: quotedMessage.senderJid } : {}) },
        message: { conversation: quotedMessage.content } };
    }
    let sent;
    try {
      sent = await socket.sendMessage(params.data.jid, { text: body.data.content }, quoted ? { quoted: quoted as never } : undefined);
    } catch (error) {
      request.log.error({ err: error }, "Manual WhatsApp message send failed");
      return reply.code(502).send({ error: "WhatsApp could not send this message. Check your connection and try again." });
    }
    const timestamp = new Date();
    const id = sent?.key?.id || `local-${randomUUID()}`;
    try {
      await db.insert(messages).values({
        id, chatJid: params.data.jid, senderJid: socket.user?.id ?? params.data.jid,
        senderName: "You", content: body.data.content, fromMe: true, timestamp
      }).onConflictDoNothing();
      await db.update(chats).set({ lastMessageAt: timestamp }).where(eq(chats.jid, params.data.jid));
      return { success: true, saved: true, id, timestamp };
    } catch (error) {
      request.log.error({ err: error, messageId: id }, "Message sent but local history persistence failed");
      return { success: true, saved: false, id, timestamp };
    }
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
      await tx.delete(chats).where(eq(chats.jid, params.data.jid));
    });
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
    const [chat] = await db.select({ isGroup: chats.isGroup, isMuted: chats.isMuted })
      .from(chats).where(eq(chats.jid, params.data.jid)).limit(1);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    if (!chat.isGroup) return reply.code(400).send({ error: "Only group chats can be summarized." });
    if (chat.isMuted) return reply.code(409).send({ error: "This chat is muted. Unmute it to generate a summary." });
    try {
      const id = await summarizeGroup(params.data.jid, "manual", 1);
      if (!id) return reply.code(409).send({ error: "No unsummarized group messages are available" });
      return { id };
    } catch (error) { request.log.error(error); return reply.code(502).send({ error: "Summary generation failed" }); }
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
    if (chat.isGroup) {
      try { if (!await getGroupSendPermission(chat.jid)) return reply.code(403).send({ error: "Only group admins can schedule messages in this group." }); }
      catch { return reply.code(503).send({ error: "Could not verify this group's sending permissions." }); }
    }
    const [created] = await db.insert(scheduledMessages).values({
      chatJid: chat.jid, content: body.data.content, sendAt,
      recurrence: body.data.recurrence === "NONE" ? null : body.data.recurrence
    }).returning({ id: scheduledMessages.id });
    return { success: true, id: created?.id };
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
  app.get("/api/automation-rules", async (request) => {
    const query = z.object({ chatJid: z.string().min(3).max(180).optional() }).parse(request.query);
    return db.select({
      id: automationRules.id, chatJid: automationRules.chatJid, chatName: chats.name,
      name: automationRules.name, triggerKeyword: automationRules.triggerKeyword,
      responseText: automationRules.responseText, matchType: automationRules.matchType,
      caseSensitive: automationRules.caseSensitive, senderContains: automationRules.senderContains, enabled: automationRules.enabled,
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
      senderContains: z.string().trim().max(120).optional()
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
      enabled: z.boolean().optional()
    }).strict().safeParse(request.body);
    if (!params.success || !body.success || !Object.keys(body.data).length) return reply.code(400).send({ error: "Invalid rule update." });
    const [updated] = await db.update(automationRules).set({ ...body.data, updatedAt: new Date() })
      .where(eq(automationRules.id, params.data.id)).returning({ id: automationRules.id });
    if (!updated) return reply.code(404).send({ error: "Rule not found." });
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
      status: z.enum(["PENDING", "SENT", "AUTO_SENT", "DISMISSED"]).optional(),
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
    const body = z.object({ editedContent: z.string().min(1).max(4000).optional() }).safeParse(request.body ?? {});
    if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid output request" });
    const [outputChat] = await db.select({ isGroup: chats.isGroup, fromMe: messages.fromMe }).from(aiOutputs)
      .innerJoin(chats, eq(aiOutputs.chatJid, chats.jid))
      .leftJoin(messages, eq(aiOutputs.triggerMessageId, messages.id))
      .where(and(eq(aiOutputs.id, params.data.id), eq(aiOutputs.type, "DRAFT"))).limit(1);
    if (!outputChat || outputChat.fromMe !== false) return reply.code(403).send({ error: "Only replies to incoming messages can be sent from suggestions." });
    if (outputChat?.isGroup) return reply.code(403).send({ error: "Replies cannot be sent to group chats from this assistant." });
    const [claimed] = await db.update(aiOutputs).set({ status: "SENDING" })
      .where(and(eq(aiOutputs.id, params.data.id), eq(aiOutputs.status, "PENDING"), eq(aiOutputs.type, "DRAFT"))).returning();
    if (!claimed) return reply.code(409).send({ error: "This draft is no longer sendable" });
    const { getSocket } = await import("../whatsapp/socket.js");
    const socket = getSocket();
    if (!socket) {
      await db.update(aiOutputs).set({ status: "PENDING" }).where(eq(aiOutputs.id, claimed.id));
      return reply.code(503).send({ error: "WhatsApp is not connected" });
    }
    const content = body.data.editedContent ?? claimed.content;
    try { await socket.sendMessage(claimed.chatJid, { text: content }); }
    catch (error) {
      request.log.error({ err: error }, "WhatsApp send outcome uncertain");
      return reply.code(502).send({ error: "Send outcome is uncertain. Check WhatsApp before taking further action." });
    }
    await db.update(aiOutputs).set({ content, status: "SENT" }).where(eq(aiOutputs.id, claimed.id));
    await db.insert(aiActivity).values({ chatJid: claimed.chatJid, outputId: claimed.id, triggerMessageId: claimed.triggerMessageId, action: "SENT" });
    return { success: true };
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
      const content = await draftReply(output.chatJid, trigger.content, trigger.id);
      await db.update(aiOutputs).set({ content, provider: aiConfig.provider, model: aiConfig.model }).where(and(eq(aiOutputs.id, output.id), eq(aiOutputs.status, "PENDING")));
      await db.insert(aiActivity).values({ chatJid: output.chatJid, outputId: output.id, action: "DRAFT_REGENERATED", provider: aiConfig.provider, model: aiConfig.model });
      return { content };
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
      const result = await generateText({
        model: getAIModel(),
        system: "You are checking that an AI text-generation provider is reachable. Reply with the exact words: AI connection successful.",
        prompt: "Return the requested confirmation.",
        maxOutputTokens: 24,
        abortSignal: AbortSignal.timeout(aiConfig.timeoutMs)
      });
      const latencyMs = Date.now() - startedAt;
      await db.insert(aiActivity).values({
        action: "AI_TEST", provider: aiConfig.provider, model: aiConfig.model,
        detail: `Provider responded in ${latencyMs} ms`
      });
      return { success: true, provider: aiConfig.provider, model: aiConfig.model, latencyMs, response: result.text.trim() };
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
    const due = await db.select().from(scheduledMessages)
      .where(and(
        lte(scheduledMessages.sendAt, now),
        or(
          eq(scheduledMessages.status, "SCHEDULED"),
          and(eq(scheduledMessages.status, "SENDING"), lte(scheduledMessages.lastAttemptAt, staleAttempt))
        )
      ))
      .orderBy(asc(scheduledMessages.sendAt)).limit(10);
    let sent = 0;
    let failed = 0;
    for (const item of due) {
      const [claimed] = await db.update(scheduledMessages)
        .set({ status: "SENDING", lastAttemptAt: new Date(), lastError: null })
        .where(and(eq(scheduledMessages.id, item.id), or(
          eq(scheduledMessages.status, "SCHEDULED"),
          and(eq(scheduledMessages.status, "SENDING"), lte(scheduledMessages.lastAttemptAt, staleAttempt))
        )))
        .returning();
      if (!claimed) continue;
      try {
        if (claimed.chatJid.endsWith("@g.us") && !await getGroupSendPermission(claimed.chatJid)) throw new Error("Only group admins can send messages in this group.");
        await socket.sendMessage(claimed.chatJid, { text: claimed.content });
        if (claimed.recurrence) {
          const next = nextScheduledOccurrence(claimed.sendAt, claimed.recurrence);
          await db.update(scheduledMessages).set({
            status: "SCHEDULED", sendAt: next, sentAt: new Date(), lastError: null
          }).where(eq(scheduledMessages.id, claimed.id));
        } else {
          await db.update(scheduledMessages).set({ status: "SENT", sentAt: new Date(), lastError: null })
            .where(eq(scheduledMessages.id, claimed.id));
        }
        await db.insert(aiActivity).values({ chatJid: claimed.chatJid, action: "SCHEDULED_MESSAGE_SENT", detail: "Scheduled message #" + claimed.id });
        sent++;
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 500) : "Unknown send failure";
        await db.update(scheduledMessages).set({ status: "FAILED", lastError: message })
          .where(eq(scheduledMessages.id, claimed.id));
        await db.insert(aiActivity).values({ chatJid: claimed.chatJid, action: "SCHEDULED_MESSAGE_FAILED", detail: "Scheduled message #" + claimed.id + ": " + message });
        failed++;
      }
    }
    return { success: true, checked: due.length, sent, failed };
  });
  app.post("/api/cron/daily-digest", async (request, reply) => {
    const secret = request.headers["x-cron-secret"];
    if (typeof secret !== "string" || !safeEqual(secret, process.env.CRON_SECRET ?? "")) return reply.code(401).send({ error: "Unauthorized" });
    const [summaries, pruned] = await Promise.all([summarizeEligibleGroups(), pruneOldMessages()]);
    return { success: true, summaries, pruned };
  });
}
