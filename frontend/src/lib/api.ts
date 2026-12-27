export type ReplyMode = "DRAFT_ONLY" | "AUTO_REPLY" | "IGNORE";
export type Output = {
  id: number; chatJid: string; chatName: string; triggerMessageId: string | null;
  triggerMessageContent?: string | null; type: "DRAFT" | "SUMMARY"; content: string; status: string;
  provider: string | null; model: string | null; createdAt: string;
};
export type Chat = {
  jid: string; name: string; isGroup: boolean; replyMode: ReplyMode;
  autoSummaryThreshold: number; customPrompt: string | null; lastMessageAt: string | null;
  lastMessagePreview: string | null; lastMessageFromMe: boolean | null; lastMessageSenderName: string | null;
  isArchived: boolean; isMuted: boolean; digestEnabled: boolean;
  unreadCount: number; unsummarizedCount: number;
};
export type DailyDigest = {
  id: number; reportDate: string; content: string; groupJids: string[];
  groupNames: string[]; createdAt: string;
};
export type Activity = {
  id: number; action: string; detail: string | null; provider: string | null; model: string | null;
  createdAt: string; chatName: string | null; chatJid: string | null;
};
export type WhatsAppStatus = { state: "disconnected" | "connecting" | "qr_ready" | "connected"; qr: string | null; account?: { id: string; phoneNumber: string; name: string | null } | null; reconnectInSeconds?: number; lastDisconnectCode?: number | null };
export type MessageRecord = { id: string; chatJid: string; chatName: string; senderName: string; content: string; fromMe: boolean; timestamp: string; mediaType?: string | null; mediaMimeType?: string | null; mediaThumbnail?: string | null; mediaDuration?: number | null; mediaFileName?: string | null };
const BACKEND_KEY = "wa-assistant-backend";
const API_KEY = "wa-assistant-api-key";
export const savedConfig = () => ({
  backend: localStorage.getItem(BACKEND_KEY) ?? import.meta.env.VITE_BACKEND_URL ?? "",
  key: localStorage.getItem(API_KEY) ?? ""
});
export function saveConfig(backend: string, key: string) {
  localStorage.setItem(BACKEND_KEY, backend.replace(/\/$/, "")); localStorage.setItem(API_KEY, key);
}
export function clearConfig() { localStorage.removeItem(API_KEY); localStorage.removeItem(BACKEND_KEY); }
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const config = savedConfig();
  if (!config.backend) throw new Error("Add your backend URL first.");
  const response = await fetch(`${config.backend}${path}`, {
    ...init, headers: { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${config.key}`, ...init.headers }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? `Request failed (${response.status})`);
  return payload as T;
}