ALTER TABLE "scheduled_messages"
  ADD COLUMN IF NOT EXISTS "last_attempt_at" timestamptz;
