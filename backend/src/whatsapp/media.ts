import { BufferJSON, type WAMessage } from "@whiskeysockets/baileys";

type MediaDetails = { type: string | null; mimeType: string | null; thumbnail: string | null; duration: number | null; fileName: string | null; payload: string | null };
function asMessageRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function unwrapMediaMessage(message: WAMessage["message"]): Record<string, unknown> | null {
  let content = asMessageRecord(message);
  const wrappers = [
    "ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2",
    "viewOnceMessageV2Extension", "documentWithCaptionMessage", "editedMessage"
  ];
  for (let depth = 0; content && depth < wrappers.length; depth++) {
    let nested: Record<string, unknown> | null = null;
    for (const key of wrappers) {
      const wrapper = asMessageRecord(content[key]);
      const candidate = asMessageRecord(wrapper?.message);
      if (candidate) { nested = candidate; break; }
    }
    if (!nested) break;
    content = nested;
  }
  return content;
}

export function extractMediaDetails(message: WAMessage["message"]): MediaDetails {
  const content = unwrapMediaMessage(message);
  if (!content) return { type: null, mimeType: null, thumbnail: null, duration: null, fileName: null, payload: null };
  const candidates: Array<{ type: string; value: Record<string, unknown> | null }> = [
    { type: "IMAGE", value: asMessageRecord(content.imageMessage) },
    { type: "VIDEO", value: asMessageRecord(content.videoMessage) },
    { type: "DOCUMENT", value: asMessageRecord(content.documentMessage) },
    { type: "AUDIO", value: asMessageRecord(content.audioMessage) },
    { type: "STICKER", value: asMessageRecord(content.stickerMessage) }
  ];
  const selected = candidates.find((candidate) => candidate.value);
  if (!selected?.value) return { type: null, mimeType: null, thumbnail: null, duration: null, fileName: null, payload: null };
  const media = selected.value;
  const type = selected.type === "AUDIO" && media.ptt === true ? "VOICE_NOTE" : selected.type;
  const raw = media.jpegThumbnail;
  const thumbnailBytes = Buffer.isBuffer(raw) ? raw
    : raw instanceof Uint8Array ? Buffer.from(raw)
    : typeof raw === "string" ? Buffer.from(raw, "base64") : null;
  const thumbnail = thumbnailBytes && thumbnailBytes.length <= 48_000 ? thumbnailBytes.toString("base64") : null;
  // Keep only WhatsApp's encrypted media envelope. Never persist the binary itself.
  const mediaContent = { ...media };
  delete mediaContent.jpegThumbnail;
  delete mediaContent.contextInfo;
  const mediaPayload = JSON.stringify({ type, content: mediaContent }, BufferJSON.replacer);
  const seconds = media.seconds;
  return {
    type,
    mimeType: typeof media.mimetype === "string" ? media.mimetype : null,
    thumbnail,
    duration: typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : null,
    fileName: typeof media.fileName === "string" ? media.fileName.slice(0, 255) : null,
    payload: mediaPayload.length <= 12_000 ? mediaPayload : null
  };
}
