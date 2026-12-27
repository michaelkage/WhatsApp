import { and, asc, eq, sql } from "drizzle-orm";
import type { WAMessage } from "@whiskeysockets/baileys";
import { db } from "../db/index.js";
import { aiActivity, aiOutputs, automationRules, chats, messages } from "../db/schema.js";
import { draftReply } from "../ai/drafter.js";
import { summarizeThresholdGroup } from "../ai/summarizer.js";
import { aiConfig } from "../ai/provider.js";
import { extractMessageText, messageTimestampSeconds } from "./text.js";
import { getSocket } from "./socket.js";
const MAX_AGE_MS = 2 * 60_000;
type MediaDetails = { type: string | null; mimeType: string | null; thumbnail: string | null; duration: number | null; fileName: string | null };
function extractMediaDetails(message: WAMessage["message"]): MediaDetails {
  if (!message) return { type: null, mimeType: null, thumbnail: null, duration: null, fileName: null };
  const content = message.ephemeralMessage?.message ?? message.viewOnceMessage?.message ?? message;
  const payload = content.imageMessage ? { type: "IMAGE", value: content.imageMessage } :
    content.videoMessage ? { type: "VIDEO", value: content.videoMessage } :
    content.documentMessage ? { type: "DOCUMENT", value: content.documentMessage } :
    content.audioMessage ? { type: "AUDIO", value: content.audioMessage } :
    content.stickerMessage ? { type: "STICKER", value: content.stickerMessage } : null;
  if (!payload) return { type: null, mimeType: null, thumbnail: null, duration: null, fileName: null };
  const raw = "jpegThumbnail" in payload.value ? payload.value.jpegThumbnail : undefined;
  const thumbnail = raw && raw.length <= 48_000 ? Buffer.from(raw).toString("base64") : null;
  const details = payload.value as { seconds?: number; fileName?: string };
  return { type: payload.type, mimeType: payload.value.mimetype ?? null, thumbnail,
    duration: Number.isFinite(details.seconds) ? Math.max(0, Math.floor(details.seconds!)) : null,
    fileName: typeof details.fileName === "string" ? details.fileName.slice(0, 255) : null };
}

let active = 0;
const queue: WAMessage[] = [];
const MAX_QUEUE = 300;
const groupNameCache = new Map<string, { name: string; expires: number }>();
export function enqueueIncomingMessage(message: WAMessage): void {
  if (queue.length >= MAX_QUEUE) { console.warn("WhatsApp processing queue full; dropping oldest queued event"); queue.shift(); }
  queue.push(message); drainQueue();
}
function drainQueue(): void {
  while (active < 3 && queue.length) {
    const next = queue.shift();
    if (!next) return;
    active++;
    void processIncomingMessage(next).catch((error) => console.error("Message worker failed:", error))
      .finally(() => { active--; drainQueue(); });
  }
}
async function resolveGroupName(jid: string): Promise<string> {
  const cached = groupNameCache.get(jid);
  if (cached && cached.expires > Date.now()) return cached.name;
  const subject = (await getSocket()?.groupMetadata(jid))?.subject || `Group · ${jid.split("@")[0]}`;
  if (groupNameCache.size > 500) groupNameCache.clear();
  groupNameCache.set(jid, { name: subject, expires: Date.now() + 300_000 });
  return subject;
}
export async function processIncomingMessage(message: WAMessage): Promise<void> {
  const jid = message.key.remoteJid;
  const id = message.key.id;
  if (!jid || !id || jid === "status@broadcast") return;
  const isGroup = jid.endsWith("@g.us");
  if (!isGroup && !jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) return;
  const media = extractMediaDetails(message.message);
  const mediaLabel = media.type === "IMAGE" ? "[Picture]" : media.type === "VOICE_NOTE" ? `[Voice note${media.duration ? ` · ${media.duration} seconds` : ""}]` : media.type === "STICKER" ? "[Sticker]" : media.type === "VIDEO" ? "[Video]" : media.type === "DOCUMENT" ? `[Document${media.fileName ? ` · ${media.fileName}` : ""}]` : media.type === "AUDIO" ? "[Audio]" : "";
  const content = extractMessageText(message.message) || mediaLabel;
  if (!content) return;
  const fromMe = message.key.fromMe === true;
  const senderJid = message.key.participant ?? jid;
  const senderName = message.pushName?.trim() || senderJid.split("@")[0] || "Unknown";
  const timestamp = new Date(messageTimestampSeconds(message) * 1000);
  try {
    let chatName = senderName;
    if (isGroup) { try { chatName = await resolveGroupName(jid); } catch { chatName = `Group · ${jid.split("@")[0]}`; } }
    await db.insert(chats).values({ jid, name: chatName, isGroup, lastMessageAt: timestamp })
      .onConflictDoUpdate({ target: chats.jid, set: { name: chatName, lastMessageAt: timestamp } });
    const inserted = await db.insert(messages).values({
      id, chatJid: jid, senderJid, senderName, content, fromMe, timestamp,
      mediaType: media.type, mediaMimeType: media.mimeType, mediaThumbnail: media.thumbnail,
      mediaDuration: media.duration, mediaFileName: media.fileName
    }).onConflictDoNothing().returning({ id: messages.id });
    if (!inserted.length) return;
    if (fromMe || Date.now() - timestamp.getTime() > MAX_AGE_MS || timestamp.getTime() > Date.now() + 60_000) return;
    const [chat] = await db.select().from(chats).where(eq(chats.jid, jid)).limit(1);
    if (!chat || chat.isMuted) return;
    if (isGroup) {
      void summarizeThresholdGroup(jid, chat.autoSummaryThreshold)
        .catch((error) => console.error("Threshold summary failed:", error));
      // Group conversations are context for summaries only. Never draft or send group replies.
      return;
    }
    if (chat.replyMode === "IGNORE") return;
    const rules = await db.select().from(automationRules)
      .where(and(eq(automationRules.chatJid, jid), eq(automationRules.enabled, true)))
      .orderBy(asc(automationRules.createdAt)).limit(20);
    const matchingRule = rules.find((rule) => {
      const haystack = rule.caseSensitive ? content : content.toLocaleLowerCase();
      const needle = rule.caseSensitive ? rule.triggerKeyword : rule.triggerKeyword.toLocaleLowerCase();
      const sender = rule.caseSensitive ? senderName : senderName.toLocaleLowerCase();
      const senderNeedle = rule.caseSensitive ? (rule.senderContains ?? "") : (rule.senderContains ?? "").toLocaleLowerCase();
      if (senderNeedle && !sender.includes(senderNeedle)) return false;
      if (rule.matchType === "EXACT") return haystack.trim() === needle.trim();
      if (rule.matchType === "STARTS_WITH") return haystack.trimStart().startsWith(needle);
      return haystack.includes(needle);
    });
    if (matchingRule) {
      const [output] = await db.insert(aiOutputs).values({
        chatJid: jid, triggerMessageId: id, type: "DRAFT", content: matchingRule.responseText,
        status: "PENDING", provider: "rules", model: "keyword-rule"
      }).returning({ id: aiOutputs.id });
      await db.insert(aiActivity).values({
        chatJid: jid, outputId: output?.id ?? null, triggerMessageId: id,
        action: "RULE_DRAFT_CREATED", detail: "Matched rule: " + matchingRule.name
      });
      return;
    }
    const reply = await draftReply(jid, content, id);
    if (!reply) return;
    const [latestChat] = await db.select({ replyMode: chats.replyMode, isMuted: chats.isMuted }).from(chats).where(eq(chats.jid, jid)).limit(1);
    if (!latestChat || latestChat.isMuted || latestChat.replyMode === "IGNORE") return;
    if (latestChat.replyMode === "AUTO_REPLY") {
      const socket = getSocket();
      if (!socket) return;
      await socket.sendPresenceUpdate("composing", jid);
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      try { await socket.sendMessage(jid, { text: reply }); }
      finally { await socket.sendPresenceUpdate("paused", jid).catch(() => undefined); }
      const [output] = await db.insert(aiOutputs).values({
        chatJid: jid, triggerMessageId: id, type: "DRAFT", content: reply,
        status: "AUTO_SENT", provider: aiConfig.provider, model: aiConfig.model
      }).returning({ id: aiOutputs.id });
      await db.insert(aiActivity).values({
        chatJid: jid, outputId: output?.id ?? null, triggerMessageId: id, action: "AUTO_SENT",
        provider: aiConfig.provider, model: aiConfig.model
      });
    } else {
      const [output] = await db.insert(aiOutputs).values({
        chatJid: jid, triggerMessageId: id, type: "DRAFT", content: reply,
        status: "PENDING", provider: aiConfig.provider, model: aiConfig.model
      }).returning({ id: aiOutputs.id });
      await db.insert(aiActivity).values({
        chatJid: jid, outputId: output?.id ?? null, triggerMessageId: id, action: "DRAFT_CREATED",
        provider: aiConfig.provider, model: aiConfig.model
      });
    }
  } catch (error) { console.error("Message processing failed:", error); }
}


type HistoryChatRecord = { id?: string | null; name?: string | null };
type HistoryContactRecord = { id?: string | null; name?: string | null; notify?: string | null; verifiedName?: string | null };

/**
 * Persist history-sync chunks as context only. Historical messages must never
 * trigger draft generation or automatic replies.
 */
export async function persistHistoryBatch(
  historyChats: HistoryChatRecord[],
  historyMessages: WAMessage[],
  historyContacts: HistoryContactRecord[]
): Promise<void> {
  const contactNames = new Map<string, string>();
  for (const contact of historyContacts) {
    if (!contact.id) continue;
    const name = contact.name?.trim() || contact.notify?.trim() || contact.verifiedName?.trim();
    if (name) contactNames.set(contact.id, name);
  }

  const chatNames = new Map<string, string>();
  for (const chat of historyChats) {
    const jid = chat.id;
    if (!jid || jid === "status@broadcast") continue;
    const isGroup = jid.endsWith("@g.us");
    if (!isGroup && !jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) continue;
    const knownName = chat.name?.trim() || contactNames.get(jid);
    const name = knownName ||
      (isGroup ? `Group · ${jid.split("@")[0]}` : jid.split("@")[0] || "Unknown");
    chatNames.set(jid, name);
    const insert = db.insert(chats).values({ jid, name, isGroup });
    if (knownName) {
      await insert.onConflictDoUpdate({ target: chats.jid, set: { name } });
    } else {
      await insert.onConflictDoNothing();
    }
  }

  const rows: Array<typeof messages.$inferInsert> = [];
  const latestByChat = new Map<string, Date>();
  for (const message of historyMessages) {
    const jid = message.key.remoteJid;
    const id = message.key.id;
    if (!jid || !id || jid === "status@broadcast") continue;
    const isGroup = jid.endsWith("@g.us");
    if (!isGroup && !jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) continue;
    const media = extractMediaDetails(message.message);
    const content = extractMessageText(message.message) || (media.type ? `[${media.type}]` : "");
    if (!content) continue;
    const seconds = messageTimestampSeconds(message);
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    const timestamp = new Date(seconds * 1000);
    const senderJid = message.key.participant ?? jid;
    const senderName = message.pushName?.trim() || contactNames.get(senderJid) ||
      senderJid.split("@")[0] || "Unknown";
    const chatName = chatNames.get(jid) || contactNames.get(jid) ||
      (isGroup ? `Group · ${jid.split("@")[0]}` : jid.split("@")[0] || "Unknown");

    await db.insert(chats).values({ jid, name: chatName, isGroup }).onConflictDoNothing();
    rows.push({
      id, chatJid: jid, senderJid, senderName, content,
      fromMe: message.key.fromMe === true, timestamp,
      mediaType: media.type, mediaMimeType: media.mimeType, mediaThumbnail: media.thumbnail
    });
    const previous = latestByChat.get(jid);
    if (!previous || timestamp > previous) latestByChat.set(jid, timestamp);
  }

  for (let offset = 0; offset < rows.length; offset += 50) {
    await db.insert(messages).values(rows.slice(offset, offset + 50)).onConflictDoNothing();
  }
  for (const [jid, timestamp] of latestByChat) {
    await db.update(chats).set({
      lastMessageAt: sql`greatest(coalesce(${chats.lastMessageAt}, ${timestamp}), ${timestamp})`
    }).where(eq(chats.jid, jid));
  }
  if (rows.length > 0) console.info("WhatsApp history messages saved", { chats: historyChats.length, messages: rows.length });
}
