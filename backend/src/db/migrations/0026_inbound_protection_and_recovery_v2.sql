CREATE TABLE IF NOT EXISTS inbound_message_receipts (
  chat_jid text NOT NULL,
  message_id text NOT NULL,
  source text NOT NULL DEFAULT 'NOTIFY'
    CHECK (source IN ('NOTIFY','APPEND','HISTORY_SYNC')),
  status text NOT NULL DEFAULT 'CAPTURED'
    CHECK (status IN ('CAPTURED','QUEUED','HANDLED','FAILED','REJECTED')),
  received_at timestamptz NOT NULL DEFAULT now(),
  queued_at timestamptz,
  handled_at timestamptz,
  payload_bytes integer NOT NULL DEFAULT 0 CHECK (payload_bytes >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  PRIMARY KEY (chat_jid, message_id)
);
CREATE INDEX IF NOT EXISTS inbound_receipts_status_time_idx
  ON inbound_message_receipts (status, received_at DESC);
CREATE INDEX IF NOT EXISTS inbound_receipts_chat_time_idx
  ON inbound_message_receipts (chat_jid, received_at DESC);
CREATE INDEX IF NOT EXISTS inbound_receipts_failed_time_idx
  ON inbound_message_receipts (received_at DESC)
  WHERE status IN ('FAILED','REJECTED');

ALTER TABLE history_recovery_attempts
  ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0;
ALTER TABLE history_recovery_attempts
  ADD COLUMN IF NOT EXISTS next_retry_at timestamptz;
CREATE INDEX IF NOT EXISTS history_recovery_retry_idx
  ON history_recovery_attempts (next_retry_at, priority DESC)
  WHERE next_retry_at IS NOT NULL AND completed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS history_sync_batches_source_time_idx
  ON history_sync_batches (source, occurred_at DESC);
