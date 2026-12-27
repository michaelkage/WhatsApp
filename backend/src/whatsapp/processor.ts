import { and, eq, sql } from "drizzle-orm";
import type { WAMessage } from "@whiskeysockets/baileys";
import { db } from "../db/index.js";
import { aiActivity, aiOutputs, chats, messages } from "../db/schema.js";
import { draftReply } from "../ai/drafter.js";
import { summarizeGroup } from "../ai/summarizer.js";
import { aiConfig } from "../ai/provider.js";
import { extractMessageText, messageTimestampSeconds } from "./text.js";
import { getSocket } from "./socket.js";
const MAX_AGE_MS = 2 * 60_000;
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
  const content = extractMessageText(message.message);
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
      id, chatJid: jid, senderJid, senderName, content, fromMe, timestamp
    }).onConflictDoNothing().returning({ id: messages.id });
    if (!inserted.length) return;
    if (fromMe || Date.now() - timestamp.getTime() > MAX_AGE_MS || timestamp.getTime() > Date.now() + 60_000) return;
    const [chat] = await db.select().from(chats).where(eq(chats.jid, jid)).limit(1);
    if (!chat) return;
    if (isGroup) {
      const [count] = await db.select({ value: sql<number>`count(*)::int` }).from(messages)
        .where(and(eq(messages.chatJid, jid), eq(messages.isSummarized, false)));
      if ((count?.value ?? 0) >= chat.autoSummaryThreshold) {
        void summarizeGroup(jid, "threshold", chat.autoSummaryThreshold)
          .catch((error) => console.error("Threshold summary failed:", error));
      }
    }
    if (chat.replyMode === "IGNORE") return;
    const reply = await draftReply(jid, content);
    if (!reply) return;
    const [latestChat] = await db.select({ replyMode: chats.replyMode }).from(chats).where(eq(chats.jid, jid)).limit(1);
    if (!latestChat || latestChat.replyMode === "IGNORE") return;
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
