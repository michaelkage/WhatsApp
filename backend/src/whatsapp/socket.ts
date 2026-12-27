import makeWASocket, { Browsers, DisconnectReason, type WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import { db } from "../db/index.js";
import { baileysAuth } from "../db/schema.js";
import { useNeonAuthState } from "./dbAuthState.js";
import { enqueueIncomingMessage } from "./processor.js";
import { env } from "../config/env.js";
export type WhatsAppState = "disconnected" | "connecting" | "qr_ready" | "connected";
let socket: WASocket | null = null;
let state: WhatsAppState = "disconnected";
let qr: string | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempts = 0;
let starting = false;
let stopping = false;
let manualLogout = false;
const logger = pino({ level: env.LOG_LEVEL === "debug" ? "warn" : "silent" });
export function getSocket(): WASocket | null { return socket; }
export function getWhatsAppStatus() { return { state, qr: state === "qr_ready" ? qr : null }; }
export async function startWhatsApp(): Promise<void> {
  if (!env.WHATSAPP_ENABLED || starting || stopping || socket) return;
  manualLogout = false;
  starting = true; state = "connecting";
  try {
    const { state: auth, saveCreds } = await useNeonAuthState();
    if (stopping || manualLogout) return;
    await saveCreds();
    if (stopping || manualLogout) return;
    const sock = makeWASocket({
      auth, logger, browser: Browsers.ubuntu("Chrome"),
      syncFullHistory: false, markOnlineOnConnect: false, emitOwnEvents: false,
      connectTimeoutMs: 20_000, defaultQueryTimeoutMs: 20_000
    });
    socket = sock;
    sock.ev.on("creds.update", () => { void saveCreds().catch((e) => console.error("Auth save failed:", e)); });
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify") return;
      for (const message of messages) enqueueIncomingMessage(message);
    });
    sock.ev.on("connection.update", (update) => {
      if (update.qr) { qr = update.qr; state = "qr_ready"; }
      if (update.connection === "open") { state = "connected"; qr = null; reconnectAttempts = 0; }
      if (update.connection === "close") {
        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        socket = null; qr = null; state = "disconnected";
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
  reconnectTimer = setTimeout(() => { reconnectTimer = null; void startWhatsApp().catch((e) => console.error("Reconnect failed:", e)); }, delay);
  reconnectTimer.unref();
}
export async function requestPairingCode(phoneNumber: string): Promise<string> {
  if (!socket || state !== "qr_ready") throw new Error("WhatsApp is still starting. Wait for the QR code to appear, then request a pairing code.");
  const digits = phoneNumber.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) throw new Error("Enter a valid international phone number");
  return socket.requestPairingCode(digits);
}
export async function stopWhatsApp(): Promise<void> {
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = socket; socket = null; qr = null; state = "disconnected";
  try { current?.end(new Error("Service shutting down")); } catch { /* already closed */ }
}
export async function logoutWhatsApp(): Promise<void> {
  manualLogout = true;
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = socket; socket = null; qr = null; state = "disconnected";
  try { if (current) await current.logout(); }
  finally {
    try { await db.delete(baileysAuth); }
    finally { stopping = false; }
  }
}
