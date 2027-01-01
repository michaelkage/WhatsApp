ALTER TABLE conversation_memories
  ADD COLUMN IF NOT EXISTS is_pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS user_edited boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS edited_at timestamptz;

CREATE INDEX IF NOT EXISTS conversation_memories_pinned_idx
  ON conversation_memories(chat_jid, updated_at DESC)
  WHERE is_pinned = true;
