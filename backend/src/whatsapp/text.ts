import type { WAMessage } from "@whiskeysockets/baileys";
export function extractMessageText(message: WAMessage["message"]): string | null {
  if (!message) return null;
  const content = message.ephemeralMessage?.message ?? message.viewOnceMessage?.message ?? message;
  const text = content.conversation ?? content.extendedTextMessage?.text ??
    content.imageMessage?.caption ?? content.videoMessage?.caption ?? content.documentMessage?.caption;
  return typeof text === "string" && text.trim() ? text.trim().slice(0, 12_000) : null;
}
export function messageTimestampSeconds(message: WAMessage): number {
  const value: unknown = message.messageTimestamp;
  let seconds: number;

  if (typeof value === "number" || typeof value === "bigint" || typeof value === "string") {
    seconds = Number(value);
  } else if (value && typeof value === "object" && "toNumber" in value &&
    typeof (value as { toNumber?: unknown }).toNumber === "function") {
    try {
      seconds = (value as { toNumber: () => number }).toNumber();
    } catch {
      return Number.NaN;
    }
  } else {
    return Number.NaN;
  }

  // JavaScript Date supports timestamps up to 8.64e15 milliseconds.
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 8_640_000_000_000) {
    return Number.NaN;
  }
  return seconds;
}
