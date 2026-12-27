CREATE TABLE IF NOT EXISTS outbound_messages (
  id text PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  source text NOT NULL,
  source_id text,
  content text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  whatsapp_message_id text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CONSTRAINT outbound_messages_status_check
    CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'UNCERTAIN'))
);
CREATE INDEX IF NOT EXISTS outbound_messages_status_idx
  ON outbound_messages(status, updated_at);
CREATE INDEX IF NOT EXISTS outbound_messages_chat_idx
  ON outbound_messages(chat_jid, created_at DESC);

ALTER TABLE scheduled_messages DROP CONSTRAINT IF EXISTS scheduled_messages_status_check;
ALTER TABLE scheduled_messages ADD CONSTRAINT scheduled_messages_status_check
  CHECK (status IN ('SCHEDULED', 'SENDING', 'SENT', 'FAILED', 'CANCELLED', 'UNCERTAIN'));
ALTER TABLE ai_outputs DROP CONSTRAINT IF EXISTS ai_outputs_status_check;
ALTER TABLE ai_outputs ADD CONSTRAINT ai_outputs_status_check
  CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'AUTO_SENT', 'DISMISSED', 'UNCERTAIN'));

UPDATE scheduled_messages
SET status = 'UNCERTAIN',
    last_error = COALESCE(last_error, 'A previous delivery attempt was interrupted. Check WhatsApp before retrying.')
WHERE status = 'SENDING';
UPDATE ai_outputs
SET status = 'UNCERTAIN'
WHERE status = 'SENDING';
