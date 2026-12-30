ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "media_type" text;
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "media_mime_type" text;
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "media_thumbnail" text;
ALTER TABLE "scheduled_messages" ADD COLUMN IF NOT EXISTS "recurrence" text;
ALTER TABLE "automation_rules" ADD COLUMN IF NOT EXISTS "match_type" text NOT NULL DEFAULT 'CONTAINS';
ALTER TABLE "automation_rules" ADD COLUMN IF NOT EXISTS "case_sensitive" boolean NOT NULL DEFAULT false;
ALTER TABLE "automation_rules" ADD COLUMN IF NOT EXISTS "sender_contains" text;
