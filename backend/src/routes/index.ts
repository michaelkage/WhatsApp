import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db } from "../db/index.js";
import { aiActivity, aiOutputs, chats, messages } from "../db/schema.js";
import { draftReply } from "../ai/drafter.js";
import { aiConfig } from "../ai/provider.js";
import { summarizeEligibleGroups, summarizeGroup } from "../ai/summarizer.js";
import { getWhatsAppStatus, logoutWhatsApp, requestPairingCode } from "../whatsapp/socket.js";
import { pruneOldMessages } from "../services/cleanup.js";

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
async function auth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
  if (!safeEqual(token, process.env.APP_API_KEY ?? "")) await reply.code(401).send({ error: "Unauthorized" });
}
const jidParams = z.object({ jid: z.string().min(3).max(180) });
const outputParams = z.object({ id: z.coerce.number().int().positive() });

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async (_request, reply) => reply.code(200).send({ status: "ok", whatsapp: getWhatsAppStatus().state }));
  app.addHook("preHandler", async (request, reply) => {
    if (request.url === "/health" || request.url === "/api/cron/daily-digest") return;
    await auth(request, reply);
  });
  app.get("/api/whatsapp/status", async () => getWhatsAppStatus());
  app.post("/api/whatsapp/pair-code", async (request, reply) => {
    const parsed = z.object({ phoneNumber: z.string().min(8).max(24) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "A valid international phone number is required" });
    try { return { code: await requestPairingCode(parsed.data.phoneNumber) }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : "Pairing unavailable" }); }
  });
  app.post("/api/whatsapp/logout", async () => { await logoutWhatsApp(); return { success: true }; });
  app.get("/api/chats", async () => db.select({
    jid: chats.jid, name: chats.name, isGroup: chats.isGroup, replyMode: chats.replyMode,
    autoSummaryThreshold: chats.autoSummaryThreshold, customPrompt: chats.customPrompt,
    lastMessageAt: chats.lastMessageAt, lastReadAt: chats.lastReadAt,
    unreadCount: sql<number>`count(*) filter (where ${messages.fromMe} = false and ${messages.timestamp} > coalesce(${chats.lastReadAt}, 'epoch'::timestamptz))::int`,
    unsummarizedCount: sql<number>`count(*) filter (where ${messages.isSummarized} = false)::int`
  }).from(chats).leftJoin(messages, eq(messages.chatJid, chats.jid))
    .groupBy(chats.jid).orderBy(desc(chats.lastMessageAt)));
  app.patch("/api/chats/:jid", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    const body = z.object({
      replyMode: z.enum(["DRAFT_ONLY", "AUTO_REPLY", "IGNORE"]).optional(),
      autoSummaryThreshold: z.number().int().min(5).max(500).optional(),
      customPrompt: z.string().max(2000).nullable().optional()
    }).strict().safeParse(request.body);
    if (!params.success || !body.success || Object.keys(body.data).length === 0) return reply.code(400).send({ error: "Invalid chat update" });
    const [updated] = await db.update(chats).set(body.data).where(eq(chats.jid, params.data.jid)).returning();
    return updated ?? reply.code(404).send({ error: "Chat not found" });
  });
  app.post("/api/chats/:jid/read", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat" });
    await db.update(chats).set({ lastReadAt: new Date() }).where(eq(chats.jid, params.data.jid));
    return { success: true };
  });
  app.get("/api/chats/:jid/messages", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat" });
    return db.select().from(messages).where(eq(messages.chatJid, params.data.jid)).orderBy(desc(messages.timestamp)).limit(60);
  });
  app.post("/api/chats/:jid/summarize", async (request, reply) => {
    const params = jidParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid chat" });
    try {
      const id = await summarizeGroup(params.data.jid, "manual", 1);
      if (!id) return reply.code(409).send({ error: "No unsummarized group messages are available" });
      return { id };
    } catch (error) { request.log.error(error); return reply.code(502).send({ error: "Summary generation failed" }); }
  });
  app.get("/api/outputs", async (request) => {
    const query = z.object({
      type: z.enum(["DRAFT", "SUMMARY"]).optional(),
      status: z.enum(["PENDING", "SENT", "AUTO_SENT", "DISMISSED"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50)
    }).parse(request.query);
    const filters = [];
    if (query.type) filters.push(eq(aiOutputs.type, query.type));
    if (query.status) filters.push(eq(aiOutputs.status, query.status));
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
      // Keep SENDING: the transport may have accepted the message before the connection failed.
      // This prevents an accidental duplicate if the user retries without checking WhatsApp.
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
    const [trigger] = await db.select().from(messages).where(eq(messages.id, output.triggerMessageId ?? "")).limit(1);
    if (!trigger) return reply.code(404).send({ error: "Original message no longer exists" });
    try {
      const content = await draftReply(output.chatJid, trigger.content);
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
  app.get("/api/activity", async (request) => {
    const limit = z.coerce.number().int().min(1).max(100).default(40).parse((request.query as { limit?: string }).limit);
    return db.select({
      id: aiActivity.id, action: aiActivity.action, detail: aiActivity.detail,
      provider: aiActivity.provider, model: aiActivity.model, createdAt: aiActivity.createdAt,
      chatName: chats.name, chatJid: aiActivity.chatJid
    }).from(aiActivity).leftJoin(chats, eq(aiActivity.chatJid, chats.jid))
      .orderBy(desc(aiActivity.createdAt)).limit(limit);
  });
  app.post("/api/cron/daily-digest", async (request, reply) => {
    const secret = request.headers["x-cron-secret"];
    if (typeof secret !== "string" || !safeEqual(secret, process.env.CRON_SECRET ?? "")) return reply.code(401).send({ error: "Unauthorized" });
    const [summaries, pruned] = await Promise.all([summarizeEligibleGroups(), pruneOldMessages()]);
    return { success: true, summaries, pruned };
  });
}
