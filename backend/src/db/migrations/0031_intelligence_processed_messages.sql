CREATE TABLE IF NOT EXISTS intelligence_processed_messages (
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(chat_jid, message_id)
);
CREATE INDEX IF NOT EXISTS intelligence_processed_chat_idx
  ON intelligence_processed_messages(chat_jid, processed_at DESC);
