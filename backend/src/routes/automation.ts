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

export async function registerAutomationRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/scheduled-messages", async (request) => {
    const query = z.object({
      chatJid: z.string().min(3).max(180).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50)
    }).parse(request.query);
    return db.select({
      id: scheduledMessages.id, chatJid: scheduledMessages.chatJid, chatName: chats.name,
      content: scheduledMessages.content, sendAt: scheduledMessages.sendAt, recurrence: scheduledMessages.recurrence, recurrenceDay: scheduledMessages.recurrenceDay, status: scheduledMessages.status,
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
      recurrence: body.data.recurrence === "NONE" ? null : body.data.recurrence,
      recurrenceDay: body.data.recurrence === "NONE" ? null : sendAt.getUTCDate()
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
      ...(body.data.sendAt
        ? { recurrenceDay: body.data.recurrence === "NONE" ? null : sendAt!.getUTCDate() }
        : body.data.recurrence && body.data.recurrence !== "NONE"
          ? { recurrenceDay: sql`EXTRACT(DAY FROM ${scheduledMessages.sendAt})::int` }
          : {}),
      ...(body.data.recurrence === "NONE" ? { recurrenceDay: null } : {}),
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
}
