CREATE TABLE IF NOT EXISTS history_recovery_events (
  id bigserial PRIMARY KEY,
  chat_jid text REFERENCES chats(jid) ON DELETE CASCADE,
  attempt_id bigint REFERENCES history_recovery_attempts(id) ON DELETE SET NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'REQUESTED','REQUEST_FAILED','HISTORY_BATCH_RECEIVED','MESSAGES_RECOVERED',
    'NO_NEW_MESSAGES','SYNC_SKIPS_OBSERVED','RECONNECT_RECOVERY_QUEUED'
  )),
  source text NOT NULL DEFAULT 'SYSTEM',
  message_count integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  detail text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS history_recovery_events_chat_time_idx
  ON history_recovery_events (chat_jid, occurred_at DESC);
CREATE INDEX IF NOT EXISTS history_recovery_events_type_time_idx
  ON history_recovery_events (event_type, occurred_at DESC);

CREATE TABLE IF NOT EXISTS history_sync_batches (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  sync_type text,
  received_count integer NOT NULL DEFAULT 0,
  eligible_count integer NOT NULL DEFAULT 0,
  inserted_count integer NOT NULL DEFAULT 0,
  skipped_count integer NOT NULL DEFAULT 0,
  skip_reasons jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS history_sync_batches_time_idx
  ON history_sync_batches (occurred_at DESC);
