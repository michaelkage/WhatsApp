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

export async function registerConnectionRoutes(app: FastifyInstance): Promise<void> {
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
  app.get("/api/ai/preferences", async () => {
    const [settings] = await db.select().from(accountSettings).limit(1);
    return {
      summaryPersonalityEnabled: settings?.summaryPersonalityEnabled ?? true,
      replyPersonalityEnabled: settings?.replyPersonalityEnabled ?? true,
      summaryTone: settings?.summaryTone ?? "CASUAL",
      replyTone: settings?.replyTone ?? "FRIENDLY"
    };
  });
  app.patch("/api/ai/preferences", async (request, reply) => {
    const body = z.object({
      summaryPersonalityEnabled: z.boolean().optional(),
      replyPersonalityEnabled: z.boolean().optional(),
      summaryTone: z.enum(["CASUAL", "NEUTRAL", "PROFESSIONAL", "CONCISE", "PLAYFUL"]).optional(),
      replyTone: z.enum(["FRIENDLY", "WARM", "PROFESSIONAL", "CONCISE", "PLAYFUL"]).optional()
    }).strict().refine((value) => Object.keys(value).length > 0).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Choose at least one valid AI personality setting." });
    const [current] = await db.select().from(accountSettings).limit(1);
    const next = {
      summaryPersonalityEnabled: body.data.summaryPersonalityEnabled ?? current?.summaryPersonalityEnabled ?? true,
      replyPersonalityEnabled: body.data.replyPersonalityEnabled ?? current?.replyPersonalityEnabled ?? true,
      summaryTone: body.data.summaryTone ?? current?.summaryTone ?? "CASUAL",
      replyTone: body.data.replyTone ?? current?.replyTone ?? "FRIENDLY"
    };
    await db.insert(accountSettings).values({ id: "default", ...next })
      .onConflictDoUpdate({ target: accountSettings.id, set: { ...next, updatedAt: new Date() } });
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
}
