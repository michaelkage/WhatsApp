import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { WASocket } from "@whiskeysockets/baileys";
import { db } from "../db/index.js";
import { chats, messages, outboundMessages } from "../db/schema.js";
import { getOutboundDisposition, hasConfirmedWhatsAppMessageId } from "./delivery-state.js";

export type OutboundSource = "MANUAL" | "AI_REPLY" | "AUTO_REPLY" | "SCHEDULED";
export type OutboundDeliveryStatus = "SENT" | "UNCERTAIN" | "PROCESSING" | "NOT_CONNECTED" | "CONFLICT";

export interface OutboundSendRequest {
  idempotencyKey: string;
  chatJid: string;
  content: string;
  source: OutboundSource;
  sourceId?: string | null;
  quoted?: { key: Record<string, unknown>; message: { conversation: string } };
  quotedMessage?: { id: string; senderName: string; content: string; fromMe: boolean };
}

export interface OutboundSendResult {
  status: OutboundDeliveryStatus;
  messageId?: string | null;
  saved?: boolean;
  duplicate?: boolean;
  error?: string;
}

/**
 * A durable send ledger that makes HTTP/worker retries idempotent.
 *
 * The external WhatsApp send and the PostgreSQL commit cannot participate in
 * one atomic transaction. Therefore a process interruption after submission
 * is recorded as UNCERTAIN and is never automatically resent.
 */
export async function sendOutboundMessage(
  socket: WASocket | null,
  request: OutboundSendRequest
): Promise<OutboundSendResult> {
  if (!socket) return { status: "NOT_CONNECTED", error: "WhatsApp is not connected." };
  if (!request.chatJid || request.chatJid.length > 180 || !request.content.trim() || request.content.length > 4000 ||
      !["MANUAL", "AI_REPLY", "AUTO_REPLY", "SCHEDULED"].includes(request.source)) {
    return { status: "CONFLICT", error: "The message request is invalid." };
  }
  const idempotencyKey = request.idempotencyKey.trim();
  if (idempotencyKey.length < 8 || idempotencyKey.length > 200) {
    return { status: "CONFLICT", error: "A valid message request ID is required." };
  }

  await db.insert(outboundMessages).values({
    id: randomUUID(),
    idempotencyKey,
    chatJid: request.chatJid,
    source: request.source,
    sourceId: request.sourceId ?? null,
    content: request.content,
    status: "PENDING"
  }).onConflictDoNothing();

  const [existing] = await db.select().from(outboundMessages)
    .where(eq(outboundMessages.idempotencyKey, idempotencyKey)).limit(1);
  if (!existing) return { status: "CONFLICT", error: "Could not create a delivery record." };
  if (existing.chatJid !== request.chatJid || existing.content !== request.content || existing.source !== request.source || existing.sourceId !== (request.sourceId ?? null)) {
    return { status: "CONFLICT", error: "This request ID was already used for a different message." };
  }
  const disposition = getOutboundDisposition(
    existing.status as "PENDING" | "PROCESSING" | "SENT" | "UNCERTAIN",
    existing.updatedAt
  );
  if (disposition === "ALREADY_SENT") {
    return { status: "SENT", messageId: existing.whatsappMessageId, saved: true, duplicate: true };
  }
  if (disposition === "NEEDS_REVIEW") {
    if (existing.status === "PROCESSING") {
      await db.update(outboundMessages).set({
        status: "UNCERTAIN",
        lastError: "The delivery worker stopped after submission began. Check WhatsApp before retrying.",
        updatedAt: new Date()
      }).where(and(eq(outboundMessages.id, existing.id), eq(outboundMessages.status, "PROCESSING")));
    }
    return { status: "UNCERTAIN", messageId: existing.whatsappMessageId, error: "WhatsApp may already have delivered this message. Check the conversation before trying again." };
  }
  if (disposition === "IN_PROGRESS") {
    return { status: "PROCESSING", error: "This message is already being submitted to WhatsApp." };
  }

  const [claimed] = await db.update(outboundMessages).set({
    status: "PROCESSING",
    attempts: sql`${outboundMessages.attempts} + 1`,
    updatedAt: new Date(),
    lastError: null
  }).where(and(
    eq(outboundMessages.idempotencyKey, idempotencyKey),
    eq(outboundMessages.status, "PENDING")
  )).returning({ id: outboundMessages.id });
  if (!claimed) {
    const [current] = await db.select().from(outboundMessages)
      .where(eq(outboundMessages.idempotencyKey, idempotencyKey)).limit(1);
    if (current?.status === "SENT") return { status: "SENT", messageId: current.whatsappMessageId, saved: true, duplicate: true };
    if (current?.status === "UNCERTAIN") return { status: "UNCERTAIN", messageId: current.whatsappMessageId };
    return { status: "PROCESSING" };
  }

  let sent: Awaited<ReturnType<WASocket["sendMessage"]>>;
  try {
    sent = await socket.sendMessage(
      request.chatJid,
      { text: request.content },
      request.quoted ? { quoted: request.quoted as never } : undefined
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown WhatsApp send failure";
    await db.update(outboundMessages).set({
      status: "UNCERTAIN",
      lastError: detail.slice(0, 1000),
      updatedAt: new Date()
    }).where(eq(outboundMessages.id, claimed.id));
    return {
      status: "UNCERTAIN",
      error: "WhatsApp's delivery result is unknown. Check the conversation before trying again."
    };
  }

  const timestamp = new Date();
  const whatsappMessageId = sent?.key?.id ?? null;
  if (!hasConfirmedWhatsAppMessageId(whatsappMessageId)) {
    await db.update(outboundMessages).set({
      status: "UNCERTAIN",
      lastError: "WhatsApp returned without a message identifier; delivery cannot be confirmed safely.",
      updatedAt: timestamp
    }).where(eq(outboundMessages.id, claimed.id));
    return {
      status: "UNCERTAIN",
      saved: false,
      error: "WhatsApp did not return a message ID. Check the conversation before trying again."
    };
  }
  const messageId = whatsappMessageId;
  try {
    await db.transaction(async (tx) => {
      await tx.insert(messages).values({
        id: messageId,
        chatJid: request.chatJid,
        senderJid: socket.user?.id ?? request.chatJid,
        senderName: "You",
        content: request.content,
        quotedMessageId: request.quotedMessage?.id ?? null,
        quotedSenderName: request.quotedMessage?.senderName ?? null,
        quotedContent: request.quotedMessage?.content ?? null,
        quotedFromMe: request.quotedMessage?.fromMe ?? null,
        fromMe: true,
        timestamp,
        readAt: null,
        receiptStatus: "SENT"
      }).onConflictDoNothing();
      await tx.update(chats).set({ lastMessageAt: timestamp }).where(eq(chats.jid, request.chatJid));
      await tx.update(outboundMessages).set({
        status: "SENT",
        whatsappMessageId,
        lastError: null,
        sentAt: timestamp,
        updatedAt: timestamp
      }).where(eq(outboundMessages.id, claimed.id));
    });
    return { status: "SENT", messageId, saved: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Local message history could not be saved";
    await db.update(outboundMessages).set({
      status: "UNCERTAIN",
      whatsappMessageId,
      lastError: `WhatsApp accepted the send but local persistence failed: ${detail}`.slice(0, 1000),
      updatedAt: new Date()
    }).where(eq(outboundMessages.id, claimed.id)).catch(() => undefined);
    return {
      status: "UNCERTAIN",
      messageId,
      saved: false,
      error: "WhatsApp may have delivered the message, but its local history could not be confirmed. Check the conversation."
    };
  }
}
