export type ReplyMode = "DRAFT_ONLY" | "AUTO_REPLY" | "IGNORE";
export type Output = {
  id: number; chatJid: string; chatName: string; triggerMessageId: string | null;
  triggerMessageContent?: string | null; type: "DRAFT" | "SUMMARY"; content: string; status: string;
  provider: string | null; model: string | null; createdAt: string;
};
export type Chat = {
  jid: string; name: string; isGroup: boolean; canSend: boolean; replyMode: ReplyMode;
  autoSummaryThreshold: number; customPrompt: string | null;
  summaryPersonalityEnabled: boolean | null; replyPersonalityEnabled: boolean | null;
  summaryTone: string | null; replyTone: string | null; lastMessageAt: string | null;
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
export type MessageRecord = { id: string; chatJid: string; chatName: string; senderName: string; content: string; fromMe: boolean; readAt?: string | null; receiptStatus?: string; timestamp: string; mediaType?: string | null; mediaMimeType?: string | null; mediaThumbnail?: string | null; mediaDuration?: number | null; mediaFileName?: string | null };
const BACKEND_KEY = "wa-assistant-backend";
const API_KEY = "wa-assistant-api-key";
const ACCOUNTS_KEY = "wa-assistant-accounts";
const ACTIVE_ACCOUNT_KEY = "wa-assistant-active-account";
const ACCOUNT_LABEL_MIGRATION_KEY = "wa-assistant-account-labels-v1";
const SESSION_TOKEN_PREFIX = "wa-assistant-session:";
const SESSION_ID_PREFIX = "wa-assistant-session-id:";
const BOOTSTRAP_KEY_PREFIX = "wa-assistant-bootstrap:";
const SEND_REQUEST_PREFIX = "wa-assistant-send:";
async function sendRequestStorageKey(identity: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return SEND_REQUEST_PREFIX + hash;
}
export async function getSendRequestKey(identity: string): Promise<string> {
  const storageKey = await sendRequestStorageKey(identity);
  const existing = sessionStorage.getItem(storageKey);
  if (existing) return existing;
  const keys = Object.keys(sessionStorage).filter((key) => key.startsWith(SEND_REQUEST_PREFIX));
  while (keys.length >= 100) {
    const oldest = keys.shift();
    if (oldest) sessionStorage.removeItem(oldest);
  }
  const requestId = crypto.randomUUID();
  sessionStorage.setItem(storageKey, requestId);
  return requestId;
}
export async function clearSendRequestKey(identity: string): Promise<void> {
  sessionStorage.removeItem(await sendRequestStorageKey(identity));
}
export type AccountProfile = { id: string; name: string; backend: string };
export type DeviceSession = { id: string; deviceName: string; createdAt: string; lastSeenAt: string; expiresAt: string };
const bootstrapStorageKey = (id: string) => BOOTSTRAP_KEY_PREFIX + id;
const tokenStorageKey = (id: string) => SESSION_TOKEN_PREFIX + id;
const sessionIdStorageKey = (id: string) => SESSION_ID_PREFIX + id;
const legacyConfig = () => ({
  backend: localStorage.getItem(BACKEND_KEY) ?? import.meta.env.VITE_BACKEND_URL ?? "",
  key: localStorage.getItem(API_KEY) ?? ""
});
export function getAccountProfiles(): AccountProfile[] {
  try {
    const saved = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) ?? "[]") as Array<AccountProfile & { key?: string }>;
    if (Array.isArray(saved) && saved.length) {
      const valid = saved.filter((item) => item && typeof item.id === "string" && typeof item.backend === "string")
        .map((item) => {
          if (typeof item.key === "string" && item.key && !sessionStorage.getItem(bootstrapStorageKey(item.id)) && !localStorage.getItem(tokenStorageKey(item.id))) {
            sessionStorage.setItem(bootstrapStorageKey(item.id), item.key);
          }
          return { id: item.id, name: typeof item.name === "string" ? item.name : "WhatsApp account", backend: item.backend };
        });
      if (valid.length >= 2 && localStorage.getItem(ACCOUNT_LABEL_MIGRATION_KEY) !== "done") {
        valid[1] = { ...valid[1], name: "Molicious" };
        localStorage.setItem(ACCOUNT_LABEL_MIGRATION_KEY, "done");
      }
      localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(valid));
      localStorage.removeItem(API_KEY);
      return valid;
    }
  } catch { /* migrate legacy browser configuration below */ }
  const legacy = legacyConfig();
  if (legacy.backend) {
    const migrated = [{ id: "primary", name: "Primary account", backend: legacy.backend }];
    if (legacy.key) sessionStorage.setItem(bootstrapStorageKey("primary"), legacy.key);
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(migrated));
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "primary");
    localStorage.removeItem(API_KEY);
    localStorage.setItem(BACKEND_KEY, legacy.backend);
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
  const key = activeId ? sessionStorage.getItem(bootstrapStorageKey(activeId)) ?? (localStorage.getItem(tokenStorageKey(activeId)) ? "__SESSION__" : "") : "";
  return active ? { backend: active.backend, key } : legacyConfig();
};
export function saveConfig(backend: string, key: string) {
  const cleanBackend = backend.replace(/\/$/, "");
  const accounts = getAccountProfiles();
  const activeId = getActiveAccountId();
  if (activeId) {
    const updated = accounts.map((account) => account.id === activeId ? { ...account, backend: cleanBackend } : account);
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(updated));
    localStorage.removeItem(tokenStorageKey(activeId));
    localStorage.removeItem(sessionIdStorageKey(activeId));
    sessionStorage.setItem(bootstrapStorageKey(activeId), key);
  } else {
    const account = { id: "primary", name: "Primary account", backend: cleanBackend };
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify([account]));
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, account.id);
    sessionStorage.setItem(bootstrapStorageKey(account.id), key);
  }
  localStorage.setItem(BACKEND_KEY, cleanBackend);
  localStorage.removeItem(API_KEY);
}
export function addAccountProfile(name: string, backend: string, key: string): AccountProfile {
  const accounts = getAccountProfiles();
  const profile = { id: "account-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), name: name.trim(), backend: backend.replace(/\/$/, "") };
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify([...accounts, profile]));
  localStorage.setItem(ACTIVE_ACCOUNT_KEY, profile.id);
  sessionStorage.setItem(bootstrapStorageKey(profile.id), key);
  localStorage.setItem(BACKEND_KEY, profile.backend);
  localStorage.removeItem(API_KEY);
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
  localStorage.setItem(BACKEND_KEY, account.backend);
  localStorage.removeItem(API_KEY);
  return account;
}
export function removeAccountProfile(id: string): AccountProfile[] {
  const accounts = getAccountProfiles().filter((item) => item.id !== id);
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
  sessionStorage.removeItem(bootstrapStorageKey(id));
  localStorage.removeItem(tokenStorageKey(id));
  localStorage.removeItem(sessionIdStorageKey(id));
  if (localStorage.getItem(ACTIVE_ACCOUNT_KEY) === id) {
    const next = accounts[0];
    if (next) {
      localStorage.setItem(ACTIVE_ACCOUNT_KEY, next.id);
      localStorage.setItem(BACKEND_KEY, next.backend);
    } else {
      localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
      localStorage.removeItem(BACKEND_KEY);
    }
  }
  return accounts;
}
export function clearConfig() {
  const id = getActiveAccountId();
  if (id) {
    sessionStorage.removeItem(bootstrapStorageKey(id));
    localStorage.removeItem(tokenStorageKey(id));
    localStorage.removeItem(sessionIdStorageKey(id));
  }
  localStorage.removeItem(API_KEY);
  localStorage.removeItem(BACKEND_KEY);
}
export function hasActiveSession(): boolean {
  const id = getActiveAccountId();
  return Boolean(id && (localStorage.getItem(tokenStorageKey(id)) || sessionStorage.getItem(bootstrapStorageKey(id))));
}
export function getCurrentSessionId(): string | null {
  const id = getActiveAccountId();
  return id ? localStorage.getItem(sessionIdStorageKey(id)) : null;
}
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET" && typeof navigator !== "undefined" && !navigator.onLine) {
    throw new Error("You're offline. Nothing was sent or queued.");
  }
  const config = savedConfig();
  const accountId = getActiveAccountId();
  if (!config.backend || !accountId) throw new Error("Add your backend URL first.");
  let token = localStorage.getItem(tokenStorageKey(accountId));
  if (!token) {
    const bootstrapKey = sessionStorage.getItem(bootstrapStorageKey(accountId)) || config.key;
    if (!bootstrapKey || bootstrapKey === "__SESSION__") throw new Error("This device session has expired. Reconnect this account with its backend API key.");
    const login = await fetch(`${config.backend}/api/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: bootstrapKey, deviceName: navigator.userAgent.slice(0, 80) || "Browser device" })
    });
    const loginPayload = await login.json().catch(() => ({})) as { token?: string; sessionId?: string; error?: string };
    if (!login.ok || !loginPayload.token || !loginPayload.sessionId) throw new Error(loginPayload.error ?? "Could not create a secure device session.");
    token = loginPayload.token;
    localStorage.setItem(tokenStorageKey(accountId), token);
    localStorage.setItem(sessionIdStorageKey(accountId), loginPayload.sessionId);
    sessionStorage.removeItem(bootstrapStorageKey(accountId));
    window.dispatchEvent(new Event("wa-auth-established"));
  }
  const response = await fetch(`${config.backend}${path}`, {
    ...init,
    cache: "no-store",
    headers: {
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
      Authorization: `Bearer ${token}`
    }
  });
  if (response.status === 401) {
    localStorage.removeItem(tokenStorageKey(accountId));
    localStorage.removeItem(sessionIdStorageKey(accountId));
    window.dispatchEvent(new Event("wa-auth-expired"));
    const isMediaRequest = /\/messages\/[^/]+\/media(?:\?|$)/.test(path);
    throw new Error(isMediaRequest
      ? "Sticker or media access was rejected because this dashboard device session is no longer valid. Reconnect this account in Settings."
      : "This device session is no longer valid. Reconnect this account with its backend API key.");
  }
  return response;
}
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(path, init);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? `Request failed (${response.status})`);
  return payload as T;
}
