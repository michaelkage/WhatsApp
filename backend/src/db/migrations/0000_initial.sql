CREATE TABLE IF NOT EXISTS "baileys_auth" (
  "id" text PRIMARY KEY NOT NULL,
  "data" text NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS "chats" (
  "jid" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "is_group" boolean DEFAULT false NOT NULL,
  "reply_mode" text DEFAULT 'DRAFT_ONLY' NOT NULL CHECK ("reply_mode" IN ('DRAFT_ONLY','AUTO_REPLY','IGNORE')),
  "auto_summary_threshold" integer DEFAULT 30 NOT NULL CHECK ("auto_summary_threshold" BETWEEN 5 AND 500),
  "custom_prompt" text,
  "last_message_at" timestamptz,
  "last_read_at" timestamptz
);
CREATE TABLE IF NOT EXISTS "messages" (
  "id" text PRIMARY KEY NOT NULL,
  "chat_jid" text NOT NULL REFERENCES "chats"("jid") ON DELETE CASCADE,
  "sender_jid" text NOT NULL,
  "sender_name" text NOT NULL,
  "content" text NOT NULL,
  "from_me" boolean DEFAULT false NOT NULL,
  "is_summarized" boolean DEFAULT false NOT NULL,
  "timestamp" timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS "ai_outputs" (
  "id" serial PRIMARY KEY,
  "chat_jid" text NOT NULL REFERENCES "chats"("jid") ON DELETE CASCADE,
  "trigger_message_id" text,
  "type" text NOT NULL CHECK ("type" IN ('DRAFT','SUMMARY')),
  "content" text NOT NULL,
  "status" text DEFAULT 'PENDING' NOT NULL CHECK ("status" IN ('PENDING','SENDING','SENT','AUTO_SENT','DISMISSED')),
  "provider" text,
  "model" text,
  "created_at" timestamptz DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS "ai_activity" (
  "id" serial PRIMARY KEY,
  "chat_jid" text REFERENCES "chats"("jid") ON DELETE SET NULL,
  "output_id" integer REFERENCES "ai_outputs"("id") ON DELETE SET NULL,
  "trigger_message_id" text,
  "action" text NOT NULL,
  "provider" text,
  "model" text,
  "detail" text,
  "created_at" timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "chats_last_message_idx" ON "chats" ("last_message_at");
CREATE INDEX IF NOT EXISTS "messages_chat_time_idx" ON "messages" ("chat_jid","timestamp");
CREATE INDEX IF NOT EXISTS "messages_unsummarized_idx" ON "messages" ("chat_jid","is_summarized","timestamp");
CREATE INDEX IF NOT EXISTS "ai_outputs_queue_idx" ON "ai_outputs" ("type","status","created_at");
CREATE INDEX IF NOT EXISTS "ai_outputs_chat_idx" ON "ai_outputs" ("chat_jid","created_at");
CREATE INDEX IF NOT EXISTS "ai_activity_created_idx" ON "ai_activity" ("created_at");
