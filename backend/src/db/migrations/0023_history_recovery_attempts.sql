CREATE TABLE IF NOT EXISTS history_recovery_attempts (
  id bigserial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('REQUESTED','FAILED')),
  requested_count integer NOT NULL CHECK (requested_count BETWEEN 10 AND 50),
  requested_at timestamptz NOT NULL DEFAULT now(),
  request_id text,
  received_count integer,
  error text
);
CREATE INDEX IF NOT EXISTS history_recovery_chat_requested_idx
  ON history_recovery_attempts (chat_jid, requested_at DESC);
