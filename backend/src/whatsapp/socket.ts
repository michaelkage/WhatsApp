import makeWASocket, { Browsers, DisconnectReason, type WASocket, type WAMessage, type WAMessageKey } from "@whiskeysockets/baileys";
import pino from "pino";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import { db, pool } from "../db/index.js";
import { accountSettings, statusWatchers, baileysAuth, messages, chats } from "../db/schema.js";
import { useNeonAuthState } from "./dbAuthState.js";
import { enqueueIncomingMessage, persistHistoryBatch, recordHistoryRecoveryProgress } from "./processor.js";
import { env } from "../config/env.js";
export type WhatsAppState = "disconnected" | "connecting" | "qr_ready" | "connected";
let socket: WASocket | null = null;
let state: WhatsAppState = "disconnected";
let qr: string | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let recoveryScheduleTimer: NodeJS.Timeout | null = null;
let reconnectAttempts = 0;
let reconnectAt = 0;
let lastDisconnectCode: number | null = null;
let starting = false;
let startPromise: Promise<void> | null = null;
let stopping = false;
let manualLogout = false;
let pairingRequestedAt = 0;
let lastChatResyncAt = 0;
const historyRequestCooldown = new Map<string, number>();
let pairingRequest: Promise<string> | null = null;
const watchedStatusContacts = new Set<string>();
let statusWatcherEnabled = false;
let readReceiptsEnabled = true;
function normalizeStatusJid(value: string): string { return value.trim().toLowerCase().replace(/:\d+@/, "@"); }
export function setStatusWatcherEnabled(enabled: boolean): void { statusWatcherEnabled = enabled; }
export function clearStatusWatcherContacts(): void {
  watchedStatusContacts.clear();
  statusWatcherEnabled = false;
}
export function setReadReceiptsEnabled(enabled: boolean): void { readReceiptsEnabled = enabled; }
export function areReadReceiptsEnabled(): boolean { return readReceiptsEnabled; }
export async function setStatusWatcherContact(jid: string, enabled: boolean): Promise<void> {
  if (enabled) {
    await db.insert(statusWatchers).values({ jid }).onConflictDoNothing();
    watchedStatusContacts.add(normalizeStatusJid(jid));
    statusWatcherEnabled = true;
    await db.insert(accountSettings).values({ id: "default", statusWatcherEnabled: true })
      .onConflictDoUpdate({ target: accountSettings.id, set: { statusWatcherEnabled: true, updatedAt: new Date() } });
  } else {
    await db.delete(statusWatchers).where(eq(statusWatchers.jid, jid));
    watchedStatusContacts.delete(normalizeStatusJid(jid));
    const remaining = await db.select({ jid: statusWatchers.jid }).from(statusWatchers).limit(1);
    if (!remaining.length) {
      statusWatcherEnabled = false;
      await db.update(accountSettings).set({ statusWatcherEnabled: false, updatedAt: new Date() });
    }
  }
}
const PAIRING_CODE_TTL_MS = 60_000;
const logger = pino({ level: env.LOG_LEVEL === "debug" ? "warn" : "silent" });
export function getSocket(): WASocket | null { return socket; }
type ReceiptStatus = "SENT" | "SERVER_ACK" | "DELIVERED" | "READ" | "PLAYED";
const receiptRanks: Record<ReceiptStatus, number> = { SENT: 1, SERVER_ACK: 2, DELIVERED: 3, READ: 4, PLAYED: 5 };
async function persistConnectionTelemetry(values: {
  lastConnectedAt?: Date;
  lastDisconnectedAt?: Date;
  lastHistorySyncAt?: Date;
  lastHistorySyncCount?: number;
  lastHistorySyncReceivedCount?: number;
  lastHistorySyncSkippedCount?: number;
}): Promise<void> {
  const updatedAt = new Date();
  await db.insert(accountSettings).values({
    id: "default", ...values, updatedAt
  }).onConflictDoUpdate({
    target: accountSettings.id,
    set: { ...values, updatedAt }
  });
}

async function recordHistoryInboundReceipts(batch: WAMessage[], source: "APPEND" | "HISTORY_SYNC"): Promise<void> {
  const eligible = batch.filter((message) =>
    Boolean(message.key.id && message.key.remoteJid && message.key.remoteJid !== "status@broadcast")
  );
  if (!eligible.length) return;
  await pool.query(`
    INSERT INTO inbound_message_receipts (chat_jid,message_id,source,status,handled_at)
    SELECT incoming.chat_jid,incoming.message_id,$3,'HANDLED',now()
    FROM unnest($1::text[],$2::text[]) AS incoming(chat_jid,message_id)
    ON CONFLICT (chat_jid,message_id) DO UPDATE SET
      status=CASE WHEN inbound_message_receipts.status IN ('FAILED','REJECTED')
        THEN 'HANDLED' ELSE inbound_message_receipts.status END,
      handled_at=CASE WHEN inbound_message_receipts.status IN ('FAILED','REJECTED')
        THEN now() ELSE inbound_message_receipts.handled_at END
  `, [eligible.map((message) => message.key.remoteJid!), eligible.map((message) => message.key.id!), source]);
}
async function persistReceiptStatus(messageId: string, next: ReceiptStatus): Promise<void> {
  const rank = sql<number>`CASE ${messages.receiptStatus}
    WHEN 'SENT' THEN 1 WHEN 'SERVER_ACK' THEN 2 WHEN 'DELIVERED' THEN 3
    WHEN 'READ' THEN 4 WHEN 'PLAYED' THEN 5 ELSE 0 END`;
  await db.update(messages).set({
    receiptStatus: sql`CASE WHEN ${rank} <= ${receiptRanks[next]} THEN ${next} ELSE ${messages.receiptStatus} END`,
    receiptUpdatedAt: new Date()
  }).where(eq(messages.id, messageId));
}

export async function getGroupSendPermission(jid: string): Promise<boolean> {
  if (!jid.endsWith("@g.us")) return true;
  const current = socket;
  if (!current || state !== "connected") throw new Error("WhatsApp is not connected.");
  const metadata = await current.groupMetadata(jid);
  if (!metadata.announce) return true;
  const own = current.user as unknown as Record<string, unknown>;
  const normalize = (value: unknown) => String(value ?? "").trim().toLowerCase().replace(/:\d+@/, "@");
  const ownIds = new Set([own.id, own.lid, own.phoneNumber].filter(Boolean).map(normalize));
  return metadata.participants.some((participant) => {
    const member = participant as unknown as Record<string, unknown>;
    const matches = [member.id, member.phoneNumber].some((value) => ownIds.has(normalize(value)));
    return matches && (member.admin === "admin" || member.admin === "superadmin" || member.isAdmin === true || member.isSuperAdmin === true);
  });
}
export async function requestOlderHistory(jid: string, count = 50): Promise<string> {
  const current = socket;
  if (!current || state !== "connected") throw new Error("WhatsApp is not connected.");
  const lastRequest = historyRequestCooldown.get(jid) ?? 0;
  if (Date.now() - lastRequest < 30_000) {
    throw new Error("A history request for this chat was just sent. Wait 30 seconds before trying again.");
  }
  const [oldest] = await db.select({
    id: messages.id, senderJid: messages.senderJid,
    fromMe: messages.fromMe, timestamp: messages.timestamp
  }).from(messages).where(eq(messages.chatJid, jid))
    .orderBy(asc(messages.timestamp)).limit(1);
  if (!oldest) throw new Error("There are no saved messages in this chat to use as a history starting point.");
  const key: WAMessageKey = { remoteJid: jid, id: oldest.id, fromMe: oldest.fromMe };
  if (jid.endsWith("@g.us") && !oldest.fromMe) key.participant = oldest.senderJid;
  try {
    const requestId = await current.fetchMessageHistory(count, key, oldest.timestamp.getTime());
    historyRequestCooldown.set(jid, Date.now());
    console.info("WhatsApp older-history request accepted", { requestedMessages: count });
    if (historyRequestCooldown.size > 500) {
      for (const [chatJid, requestedAt] of historyRequestCooldown) {
        if (Date.now() - requestedAt > 60_000) historyRequestCooldown.delete(chatJid);
      }
    }
    return requestId;
  } catch (error) {
    historyRequestCooldown.delete(jid);
    throw error;
  }
}
export async function requestHistoryAround(jid: string, through: Date, count = 50): Promise<{requestId:string;anchorAt:Date}> {
  const current = socket;
  if (!current || state !== "connected") throw new Error("WhatsApp is not connected.");
  const lastRequest = historyRequestCooldown.get(jid) ?? 0;
  if (Date.now() - lastRequest < 30_000) throw new Error("A history request for this chat was just sent. Wait 30 seconds before trying again.");
  const [anchor] = await db.select({id:messages.id,senderJid:messages.senderJid,fromMe:messages.fromMe,timestamp:messages.timestamp})
    .from(messages).where(and(eq(messages.chatJid,jid),gte(messages.timestamp,through)))
    .orderBy(asc(messages.timestamp)).limit(1);
  if (!anchor) throw new Error("There is no saved message at or after the end of that period. WhatsApp history recovery needs a later saved message as its anchor.");
  const key: WAMessageKey = {remoteJid:jid,id:anchor.id,fromMe:anchor.fromMe};
  if (jid.endsWith("@g.us") && !anchor.fromMe) key.participant=anchor.senderJid;
  const requestId=await current.fetchMessageHistory(count,key,anchor.timestamp.getTime());
  historyRequestCooldown.set(jid,Date.now());
  return {requestId,anchorAt:anchor.timestamp};
}
async function scheduleHighPriorityGapRecovery(): Promise<void> {
  const preferences = await pool.query<{ automatic_recovery_enabled: boolean; max_reconnect_chats: number }>(
    "SELECT automatic_recovery_enabled, max_reconnect_chats FROM history_recovery_preferences WHERE id = 1"
  );
  const preference = preferences.rows[0];
  if (!preference?.automatic_recovery_enabled) return;
  const retryCandidates = await pool.query<{jid:string;message_count:number;latest_at:Date;retry_count:number}>(`
    SELECT a.chat_jid AS jid, count(m.id)::int AS message_count, max(m.timestamp) AS latest_at,
      1 AS retry_count
    FROM history_recovery_attempts a
    JOIN chats c ON c.jid=a.chat_jid
    JOIN messages m ON m.chat_jid=a.chat_jid
    WHERE a.id = (
      SELECT latest.id FROM history_recovery_attempts latest
      WHERE latest.chat_jid=a.chat_jid ORDER BY latest.requested_at DESC LIMIT 1
    )
      AND a.outcome='NO_NEW_MESSAGES' AND a.retry_count=0
      AND a.completed_at < now()-interval '12 hours'
      AND a.requested_at >= now()-interval '7 days'
      AND m.timestamp >= now()-interval '30 days'
    GROUP BY a.chat_jid
    ORDER BY max(m.timestamp) DESC
    LIMIT 1
  `);
  for (const chat of retryCandidates.rows) {
    try {
      const requestId = await requestOlderHistory(chat.jid, 30);
      const attempt = await pool.query<{id:number}>(`
        INSERT INTO history_recovery_attempts
          (chat_jid,status,requested_count,requested_at,request_id,baseline_message_count,baseline_latest_at,source,priority,retry_count)
        VALUES ($1,'REQUESTED',30,now(),$2,$3,$4,'RETRY',80,1) RETURNING id
      `, [chat.jid,requestId,chat.message_count,chat.latest_at]);
      await pool.query(`
        INSERT INTO history_recovery_events (chat_jid,attempt_id,event_type,source,detail)
        VALUES ($1,$2,'REQUESTED','RETRY','One bounded retry after an earlier recovery returned no new message IDs.')
      `, [chat.jid,attempt.rows[0]?.id]);
    } catch (error) {
      console.warn("Bounded recovery retry skipped", {
        reason: error instanceof Error ? error.message.slice(0, 160) : "Unknown error"
      });
    }
  }
  const candidates = await pool.query<{ jid: string; message_count: number; latest_at: Date; largest_gap_seconds: number }>(`
    WITH gaps AS (
      SELECT chat_jid, timestamp,
        EXTRACT(EPOCH FROM (timestamp - lag(timestamp) OVER (PARTITION BY chat_jid ORDER BY timestamp)))::int AS gap_seconds
      FROM messages WHERE timestamp >= now() - interval '90 days'
    ), summary AS (
      SELECT chat_jid, max(gap_seconds) AS largest_gap_seconds
      FROM gaps GROUP BY chat_jid
    )
    SELECT c.jid, count(m.id)::int AS message_count, max(m.timestamp) AS latest_at,
      summary.largest_gap_seconds
    FROM chats c JOIN messages m ON m.chat_jid = c.jid
    JOIN summary ON summary.chat_jid = c.jid
    WHERE m.timestamp >= now() - interval '30 days'
      AND summary.largest_gap_seconds >= 604800
      AND NOT EXISTS (
        SELECT 1 FROM history_recovery_attempts a
        WHERE a.chat_jid = c.jid AND a.requested_at > now() - interval '24 hours'
      )
    GROUP BY c.jid, summary.largest_gap_seconds
    HAVING count(m.id) >= 8
    ORDER BY summary.largest_gap_seconds DESC, max(m.timestamp) DESC
    LIMIT least($1, 2)
  `, [preference.max_reconnect_chats]);
  for (const chat of candidates.rows) {
    try {
      const requestId = await requestOlderHistory(chat.jid, 30);
      const attempt = await pool.query<{id:number}>(`
        INSERT INTO history_recovery_attempts
          (chat_jid, status, requested_count, requested_at, request_id, baseline_message_count, baseline_latest_at, source, priority)
        VALUES ($1, 'REQUESTED', 30, now(), $2, $3, $4, 'SCHEDULED', $5)
        RETURNING id
      `, [chat.jid, requestId, chat.message_count, chat.latest_at, Math.min(100, Math.floor(chat.largest_gap_seconds / 86400))]);
      await pool.query(`
        INSERT INTO history_recovery_events (chat_jid,attempt_id,event_type,source,detail)
        VALUES ($1,$2,'REQUESTED','SCHEDULED','Automatic high-priority gap recovery requested older history.')
      `, [chat.jid,attempt.rows[0]?.id]);
    } catch (error) {
      console.warn("Scheduled gap recovery skipped", {
        reason: error instanceof Error ? error.message.slice(0, 160) : "Unknown error"
      });
    }
  }
}

async function scheduleReconnectHistoryRecovery(): Promise<void> {
  const preferences = await pool.query<{ automatic_recovery_enabled: boolean; max_reconnect_chats: number }>(
    "SELECT automatic_recovery_enabled, max_reconnect_chats FROM history_recovery_preferences WHERE id = 1"
  );
  const preference = preferences.rows[0];
  if (!preference?.automatic_recovery_enabled) return;
  const connection = await pool.query<{ last_disconnected_at: Date | null }>(
    "SELECT last_disconnected_at FROM account_settings WHERE id = 'default'"
  );
  const disconnectedAt = connection.rows[0]?.last_disconnected_at;
  if (!disconnectedAt || Date.now() - new Date(disconnectedAt).getTime() < 2 * 60_000) return;
  const candidates = await pool.query<{ jid: string; message_count: number; latest_at: Date }>(`
    SELECT c.jid, count(m.id)::int AS message_count, max(m.timestamp) AS latest_at
    FROM chats c JOIN messages m ON m.chat_jid = c.jid
    WHERE m.timestamp >= $1::timestamptz - interval '14 days'
      AND m.timestamp <= $1::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM history_recovery_attempts a
        WHERE a.chat_jid = c.jid AND a.requested_at > now() - interval '6 hours'
      )
    GROUP BY c.jid
    HAVING count(m.id) >= 5
    ORDER BY max(m.timestamp) DESC
    LIMIT $2
  `, [disconnectedAt, preference.max_reconnect_chats]);
  for (const chat of candidates.rows) {
    try {
      const requestId = await requestOlderHistory(chat.jid, 30);
      const attempt = await pool.query<{id:number}>(`
        INSERT INTO history_recovery_attempts
          (chat_jid, status, requested_count, requested_at, request_id, baseline_message_count, baseline_latest_at, source, priority)
        VALUES ($1, 'REQUESTED', 30, now(), $2, $3, $4, 'RECONNECT', 100)
        RETURNING id
      `, [chat.jid, requestId, chat.message_count, chat.latest_at]);
      await pool.query(`
        INSERT INTO history_recovery_events (chat_jid,attempt_id,event_type,source,detail)
        VALUES ($1,$2,'REQUESTED','RECONNECT','Reconnect recovery requested history after a recorded disconnect.')
      `, [chat.jid,attempt.rows[0]?.id]);
      console.info("Reconnect recovery requested", { priority: 100, requestedMessages: 30 });
    } catch (error) {
      console.warn("Reconnect recovery skipped", {
        reason: error instanceof Error ? error.message.slice(0, 160) : "Unknown error"
      });
    }
  }
}

export function getWhatsAppStatus() {
  const user = socket?.user;
  const userId = user?.id;
  const account = userId ? {
    id: userId,
    phoneNumber: userId.replace(/[:@].*$/, ""),
    name: user?.name ?? null
  } : null;
  return {
    state, qr: state === "qr_ready" ? qr : null, account,
    reconnectInSeconds: reconnectTimer ? Math.max(0, Math.ceil((reconnectAt - Date.now()) / 1000)) : 0,
    lastDisconnectCode
  };
}
export function startWhatsApp(): Promise<void> {
  if (startPromise) return startPromise;
  const pending = startWhatsAppInternal();
  startPromise = pending;
  void pending.finally(() => {
    if (startPromise === pending) startPromise = null;
  });
  return pending;
}
async function startWhatsAppInternal(): Promise<void> {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null; reconnectAt = 0;
  if (!env.WHATSAPP_ENABLED || starting || stopping || socket) return;
  manualLogout = false;
  starting = true; state = "connecting";
  try {
    const [settings] = await db.select().from(accountSettings).limit(1);
    const watchedContacts = await db.select({ jid: statusWatchers.jid }).from(statusWatchers);
    watchedStatusContacts.clear();
    for (const contact of watchedContacts) watchedStatusContacts.add(normalizeStatusJid(contact.jid));
    statusWatcherEnabled = settings?.statusWatcherEnabled ?? watchedContacts.length > 0;
    readReceiptsEnabled = settings?.readReceiptsEnabled ?? true;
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
      // unreadCount reaches zero when the primary phone or a linked device
      // marks the conversation read. Mirror that state in local history.
      for (const update of chatUpdates) {
        if (update.id && update.unreadCount === 0) {
          const readAt = new Date();
          void Promise.all([
            db.update(messages).set({ readAt })
              .where(and(eq(messages.chatJid, update.id), eq(messages.fromMe, false))),
            db.update(chats).set({ lastReadAt: readAt }).where(eq(chats.jid, update.id))
          ]).catch((error) => console.error("WhatsApp read-state sync failed:", error));
        }
      }
    });
    sock.ev.on("chats.upsert", (chatUpdates) => {
      void persistHistoryBatch(chatUpdates, [], []).catch((error) =>
        console.error("WhatsApp chat metadata sync failed:", error)
      );
    });
    sock.ev.on("messaging-history.set", ({ chats, contacts, messages, syncType }) => {
      void persistHistoryBatch(chats, messages, contacts).then(async (result) => {
        await recordHistoryInboundReceipts(messages, "HISTORY_SYNC");
        await recordHistoryRecoveryProgress(result.insertedByChat);
        await pool.query(`
          INSERT INTO history_sync_batches (source, sync_type, received_count, eligible_count, inserted_count, skipped_count, skip_reasons)
          VALUES ('HISTORY_SYNC', $1, $2, $3, $4, $5, $6::jsonb)
        `, [String(syncType ?? "unknown"), result.received, result.eligible, result.inserted, result.skipped, JSON.stringify(result.skipReasons)]);
        if (result.skipped > 0) {
          await pool.query(`
            INSERT INTO history_recovery_events (chat_jid,event_type,source,message_count,detail)
            VALUES (NULL,'SYNC_SKIPS_OBSERVED','BAILEYS_HISTORY_SYNC',$1,$2)
          `, [result.skipped, "Baileys reported skipped payloads in an account-level history batch."]);
        }
        await persistConnectionTelemetry({
          lastHistorySyncAt: new Date(),
          lastHistorySyncCount: result.eligible,
          lastHistorySyncReceivedCount: result.received,
          lastHistorySyncSkippedCount: result.skipped
        });
        if (messages.length > 0) {
          console.info("WhatsApp history sync batch processed", {
            syncType: syncType ?? "unknown",
            chats: chats.length,
            received: result.received,
            eligible: result.eligible,
            newlySaved: result.inserted,
            skipped: result.skipped,
            skipReasons: result.skipReasons
          });
        }
      }).catch((error) =>
        console.error("WhatsApp history import failed:", error)
      );
    });
    sock.ev.on("messaging-history.status", (event) => {
      console.info("WhatsApp history sync progress", {
        syncType: event.syncType,
        status: event.status,
        explicit: event.explicit
      });
    });
    sock.ev.on("messages.update", (updates) => {
      for (const { key, update } of updates) {
        if (!key.remoteJid || !key.id || key.fromMe !== true || update.status == null) continue;
        const status = Number(update.status);
        const receiptStatus = status >= 5 ? "PLAYED" : status >= 4 ? "READ" : status >= 3 ? "DELIVERED" : status >= 2 ? "SERVER_ACK" : "SENT";
        void persistReceiptStatus(key.id, receiptStatus)
          .catch((error) => console.error("WhatsApp message status sync failed:", error));
      }
    });
    sock.ev.on("message-receipt.update", (updates) => {
      for (const { key, receipt } of updates) {
        if (!key.remoteJid || !key.id || key.fromMe !== true) continue;
        const receiptStatus = receipt.playedTimestamp ? "PLAYED" : receipt.readTimestamp ? "READ" : receipt.receiptTimestamp ? "DELIVERED" : null;
        if (!receiptStatus) continue;
        void persistReceiptStatus(key.id, receiptStatus)
          .catch((error) => console.error("WhatsApp receipt sync failed:", error));
      }
    });
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      const persistable: WAMessage[] = [];
      let queuedLive = 0;
      let ignored = 0;
      for (const message of messages) {
        if (message.key.remoteJid === "status@broadcast") {
          ignored++;
          const statusKey = message.key as WAMessageKey & { participantAlt?: string };
          const authors = [statusKey.participant, statusKey.participantAlt]
            .filter((value): value is string => typeof value === "string" && value.length > 0)
            .map(normalizeStatusJid);
          if (statusWatcherEnabled && message.key.id && authors.some((author) => watchedStatusContacts.has(author))) {
            void sock.readMessages([message.key]).catch((error) => logger.warn({ err: error }, "Selected-contact status view failed"));
          }
          continue;
        }
        if (type === "notify") {
          enqueueIncomingMessage(message);
          queuedLive++;
        } else if (type === "append") persistable.push(message);
        else ignored++;
      }
      if (messages.length > 0) {
        console.info("WhatsApp message event received", {
          type,
          received: messages.length,
          queuedLive,
          append: persistable.length,
          ignored
        });
      }

      // Baileys sends offline/previously handled messages as "append". Store
      // them as conversation context only: never enqueue them for AI or rules.
      if (persistable.length > 0) {
        void persistHistoryBatch([], persistable, []).then(async (result) => {
          await recordHistoryInboundReceipts(persistable, "APPEND");
          await recordHistoryRecoveryProgress(result.insertedByChat);
          await pool.query(`
            INSERT INTO history_sync_batches (source, sync_type, received_count, eligible_count, inserted_count, skipped_count, skip_reasons)
            VALUES ('OFFLINE_APPEND', 'append', $1, $2, $3, $4, $5::jsonb)
          `, [result.received, result.eligible, result.inserted, result.skipped, JSON.stringify(result.skipReasons)]);
          if (result.skipped > 0) {
            await pool.query(`
              INSERT INTO history_recovery_events (chat_jid,event_type,source,message_count,detail)
              VALUES (NULL,'SYNC_SKIPS_OBSERVED','BAILEYS_APPEND',$1,$2)
            `, [result.skipped, "Baileys skipped payloads in an offline append batch."]);
          }
          await persistConnectionTelemetry({
            lastHistorySyncAt: new Date(),
            lastHistorySyncCount: result.eligible,
            lastHistorySyncReceivedCount: result.received,
            lastHistorySyncSkippedCount: result.skipped
          });
          console.info("WhatsApp offline message catch-up processed", {
            received: result.received,
            eligible: result.eligible,
            skipped: result.skipped,
            skipReasons: result.skipReasons
          });
        }).catch((error) => console.error("WhatsApp offline message catch-up failed:", error));
      }
    });
    sock.ev.on("connection.update", (update) => {
      if (socket !== sock) return;
      if (update.qr && !pairingRequestedAt) { qr = update.qr; state = "qr_ready"; }
      if (update.connection === "open") {
        state = "connected"; qr = null; pairingRequestedAt = 0; pairingRequest = null; reconnectAttempts = 0; lastDisconnectCode = null;
        void persistConnectionTelemetry({ lastConnectedAt: new Date() }).catch((error) =>
          console.error("Could not record WhatsApp connection time:", error)
        );
        const recoveryTimer = setTimeout(() => {
          if (socket === sock && state === "connected") void scheduleReconnectHistoryRecovery().catch((error) =>
            console.warn("Reconnect history recovery scheduler failed:", error)
          );
        }, 8_000);
        recoveryTimer.unref();
        if (recoveryScheduleTimer) clearInterval(recoveryScheduleTimer);
        recoveryScheduleTimer = setInterval(() => {
          if (socket === sock && state === "connected") void scheduleHighPriorityGapRecovery().catch((error) =>
            console.warn("Scheduled gap recovery failed:", error)
          );
        }, 30 * 60_000);
        recoveryScheduleTimer.unref();
        // Refresh chat-state patches for sessions that were linked before history
        // persistence existed. This avoids forcing an unlink/re-pair to sync metadata.
        if (Date.now() - lastChatResyncAt > 6 * 60 * 60 * 1000) {
          lastChatResyncAt = Date.now();
          const timer = setTimeout(() => {
            if (socket !== sock || state !== "connected") return;
            void sock.resyncAppState(["regular_low", "regular_high"], false).catch((error: unknown) =>
              console.error("WhatsApp chat-state resync failed:", error)
            );
          }, 2500);
          timer.unref();
        }
      }
      if (update.connection === "close") {
        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        socket = null; qr = null; state = "disconnected"; pairingRequestedAt = 0; pairingRequest = null; lastDisconnectCode = code ?? null;
        if (recoveryScheduleTimer) clearInterval(recoveryScheduleTimer);
        recoveryScheduleTimer = null;
        void persistConnectionTelemetry({ lastDisconnectedAt: new Date() }).catch((error) =>
          console.error("Could not record WhatsApp disconnection time:", error)
        );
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
  if (startPromise) await startPromise;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null; reconnectAt = 0;
  const current = socket;
  if (current) await persistConnectionTelemetry({ lastDisconnectedAt: new Date() }).catch((error) =>
    console.error("Could not record WhatsApp shutdown time:", error)
  );
  socket = null; qr = null; state = "disconnected"; pairingRequestedAt = 0; pairingRequest = null;
  try { current?.end(new Error("Service shutting down")); } catch { /* already closed */ }
}
export async function logoutWhatsApp(): Promise<void> {
  manualLogout = true;
  stopping = true;
  if (startPromise) await startPromise;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = socket;
  if (current) await persistConnectionTelemetry({ lastDisconnectedAt: new Date() }).catch((error) =>
    console.error("Could not record WhatsApp logout time:", error)
  );
  socket = null; qr = null; state = "disconnected"; pairingRequestedAt = 0; pairingRequest = null;
  try { if (current) await current.logout(); }
  finally {
    try { await db.delete(baileysAuth); }
    finally { stopping = false; }
  }
}
