CREATE TABLE IF NOT EXISTS history_recovery_attempts (
  id bigserial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'REQUESTED',
  requested_count integer NOT NULL DEFAULT 50 CHECK (requested_count BETWEEN 10 AND 50),
  requested_at timestamptz NOT NULL DEFAULT now(),
  request_id text,
  received_count integer NOT NULL DEFAULT 0,
  error text
);
ALTER TABLE history_recovery_attempts ADD COLUMN IF NOT EXISTS new_message_count integer NOT NULL DEFAULT 0;
ALTER TABLE history_recovery_attempts ADD COLUMN IF NOT EXISTS baseline_message_count integer NOT NULL DEFAULT 0;
ALTER TABLE history_recovery_attempts ADD COLUMN IF NOT EXISTS baseline_latest_at timestamptz;
ALTER TABLE history_recovery_attempts ADD COLUMN IF NOT EXISTS completed_at timestamptz;
ALTER TABLE history_recovery_attempts ADD COLUMN IF NOT EXISTS outcome text;
ALTER TABLE history_recovery_attempts ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'MANUAL';
ALTER TABLE history_recovery_attempts ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS history_recovery_chat_requested_idx
  ON history_recovery_attempts (chat_jid, requested_at DESC);
CREATE INDEX IF NOT EXISTS history_recovery_pending_idx
  ON history_recovery_attempts (status, requested_at)
  WHERE completed_at IS NULL;

CREATE TABLE IF NOT EXISTS history_recovery_preferences (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  automatic_recovery_enabled boolean NOT NULL DEFAULT false,
  max_reconnect_chats integer NOT NULL DEFAULT 3 CHECK (max_reconnect_chats BETWEEN 1 AND 8),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO history_recovery_preferences (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
