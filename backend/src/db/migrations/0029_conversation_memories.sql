CREATE TABLE IF NOT EXISTS conversation_memories (
  id bigserial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  subject text NOT NULL,
  category text NOT NULL DEFAULT 'CONTEXT',
  fact text NOT NULL,
  confidence smallint NOT NULL DEFAULT 3,
  evidence_message_ids text[] NOT NULL DEFAULT '{}',
  first_observed_at timestamptz,
  last_observed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (category IN ('PREFERENCE','PROJECT','RELATIONSHIP','DECISION','CONTEXT','OTHER')),
  CHECK (confidence BETWEEN 1 AND 5),
  UNIQUE(chat_jid, fingerprint)
);
CREATE INDEX IF NOT EXISTS conversation_memories_chat_idx
  ON conversation_memories(chat_jid, category, updated_at DESC);
CREATE INDEX IF NOT EXISTS conversation_memories_search_idx
  ON conversation_memories USING GIN (to_tsvector('simple', subject || ' ' || fact));
