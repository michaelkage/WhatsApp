-- Persistent semantic memory, commitments, people and event timeline.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS search_vector tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content, ''))) STORED;

CREATE INDEX IF NOT EXISTS messages_search_vector_idx
  ON messages USING GIN (search_vector);

CREATE TABLE IF NOT EXISTS intelligence_scopes (
  chat_jid text PRIMARY KEY REFERENCES chats(jid) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  last_processed_at timestamptz,
  last_processed_message_id text,
  last_refreshed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS intelligence_scopes_due_idx
  ON intelligence_scopes(enabled, last_refreshed_at);

CREATE TABLE IF NOT EXISTS people_profiles (
  id bigserial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  person_key text NOT NULL,
  person_jid text,
  person_name text NOT NULL,
  recurring_topics text[] NOT NULL DEFAULT '{}',
  responsibilities text[] NOT NULL DEFAULT '{}',
  evidence_message_ids text[] NOT NULL DEFAULT '{}',
  observed_from timestamptz,
  observed_to timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(chat_jid, person_key)
);
CREATE INDEX IF NOT EXISTS people_profiles_chat_idx ON people_profiles(chat_jid, person_name);

CREATE TABLE IF NOT EXISTS tracked_commitments (
  id bigserial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  owner_jid text,
  owner_name text,
  description text NOT NULL,
  due_at timestamptz,
  status text NOT NULL DEFAULT 'OPEN',
  evidence_message_ids text[] NOT NULL DEFAULT '{}',
  completion_evidence_ids text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('OPEN','COMPLETED','UNCLEAR','CANCELLED')),
  UNIQUE(chat_jid, fingerprint)
);
CREATE INDEX IF NOT EXISTS tracked_commitments_status_idx ON tracked_commitments(status, due_at);
CREATE INDEX IF NOT EXISTS tracked_commitments_chat_idx ON tracked_commitments(chat_jid, updated_at DESC);

CREATE TABLE IF NOT EXISTS conversation_timeline (
  id bigserial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  event_at timestamptz NOT NULL,
  event_type text NOT NULL,
  title text NOT NULL,
  detail text NOT NULL DEFAULT '',
  participants text[] NOT NULL DEFAULT '{}',
  importance smallint NOT NULL DEFAULT 2,
  evidence_message_ids text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (importance BETWEEN 1 AND 5),
  UNIQUE(chat_jid, fingerprint)
);
CREATE INDEX IF NOT EXISTS conversation_timeline_chat_time_idx
  ON conversation_timeline(chat_jid, event_at DESC);
CREATE INDEX IF NOT EXISTS conversation_timeline_search_idx
  ON conversation_timeline USING GIN (to_tsvector('simple', title || ' ' || detail));
