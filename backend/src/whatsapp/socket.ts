import makeWASocket, { Browsers, DisconnectReason, type WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import { db } from "../db/index.js";
import { baileysAuth } from "../db/schema.js";
import { useNeonAuthState } from "./dbAuthState.js";
import { enqueueIncomingMessage, persistHistoryBatch } from "./processor.js";
import { env } from "../config/env.js";
export type WhatsAppState = "disconnected" | "connecting" | "qr_ready" | "connected";
let socket: WASocket | null = null;
let state: WhatsAppState = "disconnected";
let qr: string | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempts = 0;
let reconnectAt = 0;
let lastDisconnectCode: number | null = null;
let starting = false;
let stopping = false;
let manualLogout = false;
let pairingRequestedAt = 0;
let lastChatResyncAt = 0;
let pairingRequest: Promise<string> | null = null;
const PAIRING_CODE_TTL_MS = 60_000;
const logger = pino({ level: env.LOG_LEVEL === "debug" ? "warn" : "silent" });
export function getSocket(): WASocket | null { return socket; }
export function getWhatsAppStatus() { return { state, qr: state === "qr_ready" ? qr : null, reconnectInSeconds: reconnectTimer ? Math.max(0, Math.ceil((reconnectAt - Date.now()) / 1000)) : 0, lastDisconnectCode }; }
export async function startWhatsApp(): Promise<void> {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null; reconnectAt = 0;
  if (!env.WHATSAPP_ENABLED || starting || stopping || socket) return;
  manualLogout = false;
  starting = true; state = "connecting";
  try {
    const { state: auth, saveCreds } = await useNeonAuthState();
    if (stopping || manualLogout) return;
    await saveCreds();
    if (stopping || manualLogout) return;
    const sock = makeWASocket({
      auth, logger, browser: Browsers.macOS("Desktop"),
      syncFullHistory: false, markOnlineOnConnect: false, emitOwnEvents: false,
      connectTimeoutMs: 20_000, defaultQueryTimeoutMs: 20_000
    });
    socket = sock;
    sock.ev.on("creds.update", () => { void saveCreds().catch((e) => console.error("Auth save failed:", e)); });
    sock.ev.on("chats.update", (chatUpdates) => {
      void persistHistoryBatch(chatUpdates, [], []).catch((error) =>
        console.error("WhatsApp chat metadata update failed:", error)
      );
    });
    sock.ev.on("chats.upsert", (chatUpdates) => {
      void persistHistoryBatch(chatUpdates, [], []).catch((error) =>
        console.error("WhatsApp chat metadata sync failed:", error)
      );
    });
    sock.ev.on("messaging-history.set", ({ chats, contacts, messages, syncType }) => {
      void persistHistoryBatch(chats, messages, contacts).then(() => {
        if (messages.length > 0) {
          console.info("WhatsApp history sync batch saved", {
            syncType: syncType ?? "unknown",
            chats: chats.length,
            messages: messages.length
          });
        }
      }).catch((error) =>
        console.error("WhatsApp history import failed:", error)
      );
    });
    sock.ev.on("messaging-history.error", (event) => {
      console.error("WhatsApp history sync chunk failed", {
        syncType: event.syncType,
        chunkOrder: event.chunkOrder,
        attempts: event.attempts
      });
    });
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify") return;
      for (const message of messages) enqueueIncomingMessage(message);
    });
    sock.ev.on("connection.update", (update) => {
      if (update.qr && !pairingRequestedAt) { qr = update.qr; state = "qr_ready"; }
      if (update.connection === "open") {
        state = "connected"; qr = null; pairingRequestedAt = 0; pairingRequest = null; reconnectAttempts = 0; lastDisconnectCode = null;
        // Refresh chat-state patches for sessions that were linked before history
        // persistence existed. This avoids forcing an unlink/re-pair to sync metadata.
        if (Date.now() - lastChatResyncAt > 6 * 60 * 60 * 1000) {
          lastChatResyncAt = Date.now();
          const timer = setTimeout(() => {
            if (socket !== sock || state !== "connected") return;
            void sock.resyncAppState(["regular_low", "regular_high"], false).catch((error: unknown) =>
              console.error("WhatsApp chat-state resync failed:", error)
            );
            // A linked session does not replay its initial history on reconnect.
            // Ask the phone for a bounded recent-conversation snapshot instead.
            void sock.fetchRecentConversations(10, 10).then(() => {
              console.info("WhatsApp recent-conversation sync requested", {
                chats: 10,
                messagesPerChat: 10
              });
            }).catch((error: unknown) =>
              console.error("WhatsApp recent-conversation sync request failed:", error)
            );
          }, 2500);
          timer.unref();
        }
      }
      if (update.connection === "close") {
        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        socket = null; qr = null; state = "disconnected"; pairingRequestedAt = 0; pairingRequest = null; lastDisconnectCode = code ?? null;
        if (code === DisconnectReason.loggedOut) {
          void db.delete(baileysAuth).then(() => {
            if (!manualLogout && !stopping) scheduleReconnect();
          }).catch((e) => console.error("Auth cleanup failed:", e));
          return;
        }
        scheduleReconnect();
      }
    });
  } catch (error) {
    socket = null; state = "disconnected"; console.error("WhatsApp startup failed:", error); scheduleReconnect();
  } finally { starting = false; }
}
function scheduleReconnect(): void {
  if (stopping || manualLogout || reconnectTimer) return;
  const delay = Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempts++, 5));
  reconnectAt = Date.now() + delay;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; reconnectAt = 0; void startWhatsApp().catch((e) => console.error("Reconnect failed:", e)); }, delay);
  reconnectTimer.unref();
}
export async function requestPairingCode(phoneNumber: string): Promise<string> {
  const digits = phoneNumber.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) throw new Error("Enter a valid international phone number, including country code.");
  if (getWhatsAppStatus().state === "connected") throw new Error("WhatsApp is already linked.");
  if (pairingRequest) return pairingRequest;
  if (pairingRequestedAt && Date.now() - pairingRequestedAt < PAIRING_CODE_TTL_MS) {
    throw new Error("A pairing code was already requested. Use that code or wait 60 seconds before requesting another.");
  }

  pairingRequest = (async () => {
    if (!socket) await startWhatsApp();
    const deadline = Date.now() + 30_000;

    // Baileys must finish opening its socket and emit the pairing QR state
    // before requestPairingCode can safely send its pairing query.
    while (Date.now() < deadline) {
      if (getWhatsAppStatus().state === "connected") throw new Error("WhatsApp is already linked.");
      if (socket && (getWhatsAppStatus().state === "qr_ready" || pairingRequestedAt > 0)) break;
      if (!socket && !starting && !stopping && !reconnectTimer) await startWhatsApp();
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    const current = socket;
    if (!current || (state !== "qr_ready" && pairingRequestedAt === 0)) {
      throw new Error("WhatsApp could not prepare a pairing session. Wait a few seconds and try again.");
    }

    const code = await current.requestPairingCode(digits);
    pairingRequestedAt = Date.now();
    qr = null;
    state = "connecting";
    return code;
  })();

  try {
    return await pairingRequest;
  } finally {
    pairingRequest = null;
  }
}
export async function stopWhatsApp(): Promise<void> {
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null; reconnectAt = 0;
  const current = socket; socket = null; qr = null; state = "disconnected"; pairingRequestedAt = 0; pairingRequest = null;
  try { current?.end(new Error("Service shutting down")); } catch { /* already closed */ }
}
export async function logoutWhatsApp(): Promise<void> {
  manualLogout = true;
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = socket; socket = null; qr = null; state = "disconnected"; pairingRequestedAt = 0; pairingRequest = null;
  try { if (current) await current.logout(); }
  finally {
    try { await db.delete(baileysAuth); }
    finally { stopping = false; }
  }
}
