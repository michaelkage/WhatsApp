import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
export const apiSessions = pgTable("api_sessions", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  deviceName: text("device_name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true })
}, (t) => [index("api_sessions_active_idx").on(t.expiresAt, t.revokedAt)]);
export const baileysAuth = pgTable("baileys_auth", {
  id: text("id").primaryKey(), data: text("data").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
});
export const messageJobs = pgTable("message_jobs", {
  id: text("id").primaryKey(),
  payload: text("payload").notNull(),
  status: text("status").notNull().default("PENDING"),
  attempts: integer("attempts").notNull().default(0),
  availableAt: timestamp("available_at", { withTimezone: true }).defaultNow().notNull(),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
}, (t) => [
  index("message_jobs_claim_idx").on(t.status, t.availableAt, t.createdAt),
  index("message_jobs_locked_idx").on(t.status, t.lockedAt),
  check("message_jobs_status_check", sql`${t.status} in ('PENDING','PROCESSING','COMPLETED','FAILED')`)
]);
export const chats = pgTable("chats", {
  jid: text("jid").primaryKey(), name: text("name").notNull(),
  isGroup: boolean("is_group").notNull().default(false),
  replyMode: text("reply_mode").notNull().default("DRAFT_ONLY"),
  autoSummaryThreshold: integer("auto_summary_threshold").notNull().default(30),
  customPrompt: text("custom_prompt"),
  summaryPersonalityEnabled: boolean("summary_personality_enabled"),
  replyPersonalityEnabled: boolean("reply_personality_enabled"),
  summaryTone: text("summary_tone"),
  replyTone: text("reply_tone"),
  lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
  lastReadAt: timestamp("last_read_at", { withTimezone: true }),
  isArchived: boolean("is_archived").notNull().default(false),
  isMuted: boolean("is_muted").notNull().default(false),
  digestEnabled: boolean("digest_enabled").notNull().default(false),
  canSend: boolean("can_send").notNull().default(false)
}, (t) => [
  index("chats_last_message_idx").on(t.lastMessageAt),
  check("chats_reply_mode_check", sql`${t.replyMode} in ('DRAFT_ONLY','AUTO_REPLY','IGNORE')`),
  check("chats_auto_summary_threshold_check", sql`${t.autoSummaryThreshold} between 5 and 500`)
]);
export const accountSettings = pgTable("account_settings", {
  id: text("id").primaryKey().default("default"),
  statusWatcherEnabled: boolean("status_watcher_enabled").notNull().default(false),
  readReceiptsEnabled: boolean("read_receipts_enabled").notNull().default(true),
  messageRetentionDays: integer("message_retention_days").notNull().default(7),
  summaryPersonalityEnabled: boolean("summary_personality_enabled").notNull().default(true),
  replyPersonalityEnabled: boolean("reply_personality_enabled").notNull().default(true),
  summaryTone: text("summary_tone").notNull().default("CASUAL"),
  replyTone: text("reply_tone").notNull().default("FRIENDLY"),
  lastConnectedAt: timestamp("last_connected_at", { withTimezone: true }),
  lastDisconnectedAt: timestamp("last_disconnected_at", { withTimezone: true }),
  lastMessageReceivedAt: timestamp("last_message_received_at", { withTimezone: true }),
  lastHistorySyncAt: timestamp("last_history_sync_at", { withTimezone: true }),
  lastHistorySyncCount: integer("last_history_sync_count"),
  lastHistorySyncReceivedCount: integer("last_history_sync_received_count"),
  lastHistorySyncSkippedCount: integer("last_history_sync_skipped_count"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
});
export const statusWatchers = pgTable("status_watchers", {
  jid: text("jid").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
});
export const messages = pgTable("messages", {
  id: text("id").primaryKey(),
  chatJid: text("chat_jid").notNull().references(() => chats.jid, { onDelete: "cascade" }),
  senderJid: text("sender_jid").notNull(), senderName: text("sender_name").notNull(),
  content: text("content").notNull(), fromMe: boolean("from_me").notNull().default(false),
  mediaType: text("media_type"), mediaMimeType: text("media_mime_type"), mediaThumbnail: text("media_thumbnail"), mediaDuration: integer("media_duration"), mediaFileName: text("media_file_name"), mediaPayload: text("media_payload"),
  transcriptionStatus: text("transcription_status").notNull().default("NOT_REQUESTED"), transcriptionText: text("transcription_text"), transcribedAt: timestamp("transcribed_at", { withTimezone: true }), transcriptionError: text("transcription_error"),
  isSummarized: boolean("is_summarized").notNull().default(false),
  quotedMessageId: text("quoted_message_id"),
  quotedSenderName: text("quoted_sender_name"),
  quotedContent: text("quoted_content"),
  quotedFromMe: boolean("quoted_from_me"),
  readAt: timestamp("read_at", { withTimezone: true }),
  receiptStatus: text("receipt_status").notNull().default("SENT"),
  receiptUpdatedAt: timestamp("receipt_updated_at", { withTimezone: true }),
  timestamp: timestamp("timestamp", { withTimezone: true }).notNull()
}, (t) => [
  index("messages_chat_time_idx").on(t.chatJid, t.timestamp),
  index("messages_chat_cursor_idx").on(t.chatJid, t.timestamp, t.id),
  index("messages_global_cursor_idx").on(t.timestamp, t.id),
  index("messages_unsummarized_idx").on(t.chatJid, t.isSummarized, t.timestamp)
]);
export const messageReactions = pgTable("message_reactions", {
  id: serial("id").primaryKey(),
  chatJid: text("chat_jid").notNull().references(() => chats.jid, { onDelete: "cascade" }),
  messageId: text("message_id").notNull(),
  reactorJid: text("reactor_jid").notNull(),
  reactorName: text("reactor_name").notNull(),
  emoji: text("emoji").notNull(),
  timestamp: timestamp("timestamp", { withTimezone: true }).defaultNow().notNull()
}, (t) => [
  uniqueIndex("message_reactions_message_reactor_idx").on(t.messageId, t.reactorJid),
  index("message_reactions_chat_message_idx").on(t.chatJid, t.messageId)
]);
export const aiOutputs = pgTable("ai_outputs", {
  id: serial("id").primaryKey(),
  chatJid: text("chat_jid").notNull().references(() => chats.jid, { onDelete: "cascade" }),
  triggerMessageId: text("trigger_message_id"), type: text("type").notNull(),
  content: text("content").notNull(), status: text("status").notNull().default("PENDING"),
  provider: text("provider"), model: text("model"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (t) => [
  index("ai_outputs_queue_idx").on(t.type, t.status, t.createdAt),
  index("ai_outputs_chat_idx").on(t.chatJid, t.createdAt),
  check("ai_outputs_type_check", sql`${t.type} in ('DRAFT','SUMMARY')`),
  check("ai_outputs_status_check", sql`${t.status} in ('PENDING','SENDING','SENT','AUTO_SENT','DISMISSED','UNCERTAIN')`)
]);
export const dailyDigests = pgTable("daily_digests", {
  id: serial("id").primaryKey(),
  reportDate: date("report_date", { mode: "string" }).notNull(),
  content: text("content").notNull(),
  groupJids: text("group_jids").array().notNull(),
  groupNames: text("group_names").array().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (t) => [
  index("daily_digests_created_idx").on(t.createdAt),
  index("daily_digests_report_date_idx").on(t.reportDate)
]);
export const scheduledMessages = pgTable("scheduled_messages", {
  id: serial("id").primaryKey(),
  chatJid: text("chat_jid").notNull().references(() => chats.jid, { onDelete: "cascade" }),
  content: text("content").notNull(),
  sendAt: timestamp("send_at", { withTimezone: true }).notNull(),
  status: text("status").notNull().default("SCHEDULED"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  recurrence: text("recurrence"),
  recurrenceDay: integer("recurrence_day"),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (t) => [
  index("scheduled_messages_due_idx").on(t.status, t.sendAt),
  index("scheduled_messages_chat_idx").on(t.chatJid, t.createdAt),
  check("scheduled_messages_status_check", sql`${t.status} in ('SCHEDULED','SENDING','SENT','FAILED','CANCELLED','UNCERTAIN')`)
]);
export const outboundMessages = pgTable("outbound_messages", {
  id: text("id").primaryKey(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  chatJid: text("chat_jid").notNull().references(() => chats.jid, { onDelete: "cascade" }),
  source: text("source").notNull(),
  sourceId: text("source_id"),
  content: text("content").notNull(),
  status: text("status").notNull().default("PENDING"),
  attempts: integer("attempts").notNull().default(0),
  whatsappMessageId: text("whatsapp_message_id"),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true })
}, (t) => [
  index("outbound_messages_status_idx").on(t.status, t.updatedAt),
  index("outbound_messages_chat_idx").on(t.chatJid, t.createdAt),
  check("outbound_messages_status_check", sql`${t.status} in ('PENDING','PROCESSING','SENT','UNCERTAIN')`)
]);
export const automationRules = pgTable("automation_rules", {
  id: serial("id").primaryKey(),
  chatJid: text("chat_jid").notNull().references(() => chats.jid, { onDelete: "cascade" }),
  name: text("name").notNull(),
  triggerKeyword: text("trigger_keyword").notNull(),
  responseText: text("response_text").notNull(),
  matchType: text("match_type").notNull().default("CONTAINS"),
  caseSensitive: boolean("case_sensitive").notNull().default(false),
  senderContains: text("sender_contains"),
  priority: integer("priority").notNull().default(100),
  cooldownSeconds: integer("cooldown_seconds").notNull().default(0),
  lastMatchedAt: timestamp("last_matched_at", { withTimezone: true }),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
}, (t) => [
  index("automation_rules_chat_enabled_idx").on(t.chatJid, t.enabled),
  index("automation_rules_priority_idx").on(t.chatJid, t.enabled, t.priority, t.createdAt),
  check("automation_rules_priority_check", sql`${t.priority} between 0 and 1000`),
  check("automation_rules_cooldown_check", sql`${t.cooldownSeconds} between 0 and 86400`)
]);
export const automationRuleRuns = pgTable("automation_rule_runs", {
  id: serial("id").primaryKey(),
  ruleId: integer("rule_id").notNull().references(() => automationRules.id, { onDelete: "cascade" }),
  triggerMessageId: text("trigger_message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  outputId: integer("output_id").references(() => aiOutputs.id, { onDelete: "set null" }),
  outcome: text("outcome").notNull(),
  detail: text("detail"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (t) => [
  index("automation_rule_runs_created_idx").on(t.createdAt),
  index("automation_rule_runs_rule_idx").on(t.ruleId, t.createdAt),
  index("automation_rule_runs_trigger_idx").on(t.triggerMessageId),
  check("automation_rule_runs_outcome_check", sql`${t.outcome} in ('DRAFT_CREATED','COOLDOWN_SKIPPED')`)
]);
export const aiActivity = pgTable("ai_activity", {
  id: serial("id").primaryKey(),
  chatJid: text("chat_jid").references(() => chats.jid, { onDelete: "set null" }),
  outputId: integer("output_id").references(() => aiOutputs.id, { onDelete: "set null" }),
  triggerMessageId: text("trigger_message_id"), action: text("action").notNull(),
  provider: text("provider"), model: text("model"), detail: text("detail"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (t) => [index("ai_activity_created_idx").on(t.createdAt)]);
export type Chat = typeof chats.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type AIOutput = typeof aiOutputs.$inferSelect;
