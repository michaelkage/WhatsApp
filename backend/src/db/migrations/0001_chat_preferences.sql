ALTER TABLE "chats"
  ADD COLUMN IF NOT EXISTS "is_archived" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "is_muted" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "digest_enabled" boolean NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS "chats_visibility_idx"
  ON "chats" ("is_archived", "is_muted", "last_message_at" DESC);
CREATE INDEX IF NOT EXISTS "chats_digest_enabled_idx"
  ON "chats" ("digest_enabled", "is_group");
