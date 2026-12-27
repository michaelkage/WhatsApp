import type { WAMessage } from "@whiskeysockets/baileys";
export function extractMessageText(message: WAMessage["message"]): string | null {
  if (!message) return null;
  const content = message.ephemeralMessage?.message ?? message.viewOnceMessage?.message ?? message;
  const text = content.conversation ?? content.extendedTextMessage?.text ??
    content.imageMessage?.caption ?? content.videoMessage?.caption ?? content.documentMessage?.caption;
  return typeof text === "string" && text.trim() ? text.trim().slice(0, 12_000) : null;
}
export function messageTimestampSeconds(message: WAMessage): number {
  const value = message.messageTimestamp;
  return typeof value === "number" ? value : Number(value ?? 0);
}
