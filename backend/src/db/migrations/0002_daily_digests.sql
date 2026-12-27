CREATE TABLE IF NOT EXISTS "daily_digests" (
  "id" serial PRIMARY KEY,
  "report_date" date NOT NULL,
  "content" text NOT NULL,
  "group_jids" text[] NOT NULL,
  "group_names" text[] NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "daily_digests_created_idx" ON "daily_digests" ("created_at");
CREATE INDEX IF NOT EXISTS "daily_digests_report_date_idx" ON "daily_digests" ("report_date");
