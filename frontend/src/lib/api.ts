export type ReplyMode = "DRAFT_ONLY" | "AUTO_REPLY" | "IGNORE";
export type Output = {
  id: number; chatJid: string; chatName: string; triggerMessageId: string | null;
  triggerMessageContent?: string | null; type: "DRAFT" | "SUMMARY"; content: string; status: string;
  provider: string | null; model: string | null; createdAt: string;
};
export type Chat = {
  jid: string; name: string; isGroup: boolean; canSend: boolean; replyMode: ReplyMode;
  autoSummaryThreshold: number; customPrompt: string | null; lastMessageAt: string | null;
  lastMessagePreview: string | null; lastMessageFromMe: boolean | null; lastMessageSenderName: string | null;
  isArchived: boolean; isMuted: boolean; digestEnabled: boolean;
  unreadCount: number; unsummarizedCount: number;
};
export type StatusWatcherContact = { jid: string; name: string; enabled: boolean };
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
const ACCOUNTS_KEY = "wa-assistant-accounts";
const ACTIVE_ACCOUNT_KEY = "wa-assistant-active-account";
const ACCOUNT_LABEL_MIGRATION_KEY = "wa-assistant-account-labels-v1";
export type AccountProfile = { id: string; name: string; backend: string; key: string };
const legacyConfig = () => ({
  backend: localStorage.getItem(BACKEND_KEY) ?? import.meta.env.VITE_BACKEND_URL ?? "",
  key: localStorage.getItem(API_KEY) ?? ""
});
export function getAccountProfiles(): AccountProfile[] {
  try {
    const saved = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) ?? "[]") as AccountProfile[];
    if (Array.isArray(saved) && saved.length) {
      const valid = saved.filter((item) => item && typeof item.id === "string" && typeof item.backend === "string" && typeof item.key === "string");
      if (valid.length >= 2 && localStorage.getItem(ACCOUNT_LABEL_MIGRATION_KEY) !== "done") {
        valid[1] = { ...valid[1], name: "Molicious" };
        localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(valid));
        localStorage.setItem(ACCOUNT_LABEL_MIGRATION_KEY, "done");
      }
      return valid;
    }
  } catch { /* migrate the legacy single-account settings below */ }
  const legacy = legacyConfig();
  if (legacy.backend && legacy.key) {
    const migrated = [{ id: "primary", name: "Primary account", backend: legacy.backend, key: legacy.key }];
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(migrated));
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "primary");
    return migrated;
  }
  return [];
}
export function getActiveAccountId(): string | null {
  const accounts = getAccountProfiles();
  const selected = localStorage.getItem(ACTIVE_ACCOUNT_KEY);
  return accounts.some((account) => account.id === selected) ? selected : accounts[0]?.id ?? null;
}
export const savedConfig = () => {
  const accounts = getAccountProfiles();
  const activeId = getActiveAccountId();
  const active = accounts.find((account) => account.id === activeId);
  return active ? { backend: active.backend, key: active.key } : legacyConfig();
};
export function saveConfig(backend: string, key: string) {
  const cleanBackend = backend.replace(/\/$/, "");
  const accounts = getAccountProfiles();
  const activeId = getActiveAccountId();
  if (activeId) {
    const updated = accounts.map((account) => account.id === activeId ? { ...account, backend: cleanBackend, key } : account);
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(updated));
  } else {
    const account = { id: "primary", name: "Primary account", backend: cleanBackend, key };
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify([account]));
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, account.id);
  }
  localStorage.setItem(BACKEND_KEY, cleanBackend); localStorage.setItem(API_KEY, key);
}
export function addAccountProfile(name: string, backend: string, key: string): AccountProfile {
  const accounts = getAccountProfiles();
  const profile = { id: "account-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), name: name.trim(), backend: backend.replace(/\/$/, ""), key };
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify([...accounts, profile]));
  localStorage.setItem(ACTIVE_ACCOUNT_KEY, profile.id);
  localStorage.setItem(BACKEND_KEY, profile.backend); localStorage.setItem(API_KEY, profile.key);
  return profile;
}
export function renameAccountProfile(id: string, name: string): AccountProfile[] {
  const cleanName = name.trim();
  if (!cleanName) return getAccountProfiles();
  const updated = getAccountProfiles().map((account) => account.id === id ? { ...account, name: cleanName } : account);
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(updated));
  return updated;
}
export function switchAccountProfile(id: string): AccountProfile | null {
  const account = getAccountProfiles().find((item) => item.id === id);
  if (!account) return null;
  localStorage.setItem(ACTIVE_ACCOUNT_KEY, id);
  localStorage.setItem(BACKEND_KEY, account.backend); localStorage.setItem(API_KEY, account.key);
  return account;
}
export function removeAccountProfile(id: string): AccountProfile[] {
  const accounts = getAccountProfiles().filter((item) => item.id !== id);
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
  if (localStorage.getItem(ACTIVE_ACCOUNT_KEY) === id) {
    const next = accounts[0];
    if (next) {
      localStorage.setItem(ACTIVE_ACCOUNT_KEY, next.id);
      localStorage.setItem(BACKEND_KEY, next.backend); localStorage.setItem(API_KEY, next.key);
    } else {
      localStorage.removeItem(ACTIVE_ACCOUNT_KEY); localStorage.removeItem(BACKEND_KEY); localStorage.removeItem(API_KEY);
    }
  }
  return accounts;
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