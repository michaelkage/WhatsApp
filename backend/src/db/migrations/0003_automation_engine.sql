CREATE TABLE IF NOT EXISTS "scheduled_messages" (
  "id" serial PRIMARY KEY,
  "chat_jid" text NOT NULL REFERENCES "chats"("jid") ON DELETE CASCADE,
  "content" text NOT NULL,
  "send_at" timestamptz NOT NULL,
  "status" text DEFAULT 'SCHEDULED' NOT NULL CHECK ("status" IN ('SCHEDULED','SENDING','SENT','FAILED','CANCELLED')),
  "sent_at" timestamptz,
  "last_error" text,
  "created_at" timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "scheduled_messages_due_idx" ON "scheduled_messages" ("status","send_at");
CREATE INDEX IF NOT EXISTS "scheduled_messages_chat_idx" ON "scheduled_messages" ("chat_jid","created_at");

CREATE TABLE IF NOT EXISTS "automation_rules" (
  "id" serial PRIMARY KEY,
  "chat_jid" text NOT NULL REFERENCES "chats"("jid") ON DELETE CASCADE,
  "name" text NOT NULL,
  "trigger_keyword" text NOT NULL,
  "response_text" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "automation_rules_chat_enabled_idx" ON "automation_rules" ("chat_jid","enabled");
