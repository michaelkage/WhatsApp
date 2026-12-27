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
let pairingRequestedAt = 0;
let pairingRequest: Promise<string> | null = null;
const PAIRING_CODE_TTL_MS = 60_000;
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
      if (update.qr && !pairingRequestedAt) { qr = update.qr; state = "qr_ready"; }
      if (update.connection === "open") { state = "connected"; qr = null; pairingRequestedAt = 0; pairingRequest = null; reconnectAttempts = 0; }
      if (update.connection === "close") {
        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        socket = null; qr = null; state = "disconnected"; pairingRequestedAt = 0; pairingRequest = null;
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
  const digits = phoneNumber.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) throw new Error("Enter a valid international phone number, including country code.");
  if (getWhatsAppStatus().state === "connected") throw new Error("WhatsApp is already linked.");
  if (pairingRequest) return pairingRequest;
  if (pairingRequestedAt && Date.now() - pairingRequestedAt < PAIRING_CODE_TTL_MS) {
    throw new Error("A pairing code was already requested. Use that code or wait 60 seconds before requesting another.");
  }

  pairingRequest = (async () => {
    await startWhatsApp();
    const deadline = Date.now() + 15_000;
    while (!socket && Date.now() < deadline) {
      if (getWhatsAppStatus().state === "connected") throw new Error("WhatsApp is already linked.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const current = socket;
    if (!current) throw new Error("WhatsApp is still starting. Wait a few seconds and try again.");
    if (getWhatsAppStatus().state === "connected") throw new Error("WhatsApp is already linked.");

    // Phone-number pairing does not require a second screen or QR scan.
    // Baileys can issue the code as soon as its socket is initialized.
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
  reconnectTimer = null;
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
