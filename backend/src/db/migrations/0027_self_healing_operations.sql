ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS self_heal_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS message_jobs_self_heal_idx ON message_jobs(status,updated_at)
  WHERE status='FAILED' AND self_heal_attempts<2;
CREATE INDEX IF NOT EXISTS inbound_message_receipts_recent_idx ON inbound_message_receipts(received_at DESC);
CREATE INDEX IF NOT EXISTS inbound_message_receipts_status_recent_idx ON inbound_message_receipts(status,received_at DESC);
