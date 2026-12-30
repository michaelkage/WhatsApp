CREATE INDEX IF NOT EXISTS messages_chat_cursor_idx
  ON messages(chat_jid, timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS messages_global_cursor_idx
  ON messages(timestamp DESC, id DESC);
