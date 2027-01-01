-- Proactive intelligence, relationship trend snapshots, voice transcripts and memory lifecycle.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS transcription_status text NOT NULL DEFAULT 'NOT_REQUESTED',
  ADD COLUMN IF NOT EXISTS transcription_text text,
  ADD COLUMN IF NOT EXISTS transcribed_at timestamptz,
  ADD COLUMN IF NOT EXISTS transcription_error text;
ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_transcription_status_check;
ALTER TABLE messages
  ADD CONSTRAINT messages_transcription_status_check
  CHECK (transcription_status IN ('NOT_REQUESTED','PENDING','COMPLETED','FAILED','UNSUPPORTED'));

ALTER TABLE conversation_memories
  ADD COLUMN IF NOT EXISTS confidence_updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS conflict_group text,
  ADD COLUMN IF NOT EXISTS duplicate_of bigint REFERENCES conversation_memories(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS intelligence_notifications (
  id bigserial PRIMARY KEY,
  chat_jid text REFERENCES chats(jid) ON DELETE CASCADE,
  notification_key text NOT NULL UNIQUE,
  kind text NOT NULL,
  severity text NOT NULL DEFAULT 'INFO',
  title text NOT NULL,
  detail text NOT NULL DEFAULT '',
  evidence_message_ids text[] NOT NULL DEFAULT '{}',
  commitment_id bigint REFERENCES tracked_commitments(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  dismissed_at timestamptz,
  CHECK (kind IN ('COMMITMENT_OVERDUE','COMMITMENT_DUE_SOON','IMPORTANT_DEVELOPMENT','RELATIONSHIP_SHIFT','MEMORY_CONFLICT')),
  CHECK (severity IN ('INFO','ATTENTION','URGENT'))
);
CREATE INDEX IF NOT EXISTS intelligence_notifications_inbox_idx
  ON intelligence_notifications(created_at DESC) WHERE dismissed_at IS NULL;
CREATE INDEX IF NOT EXISTS intelligence_notifications_unread_idx
  ON intelligence_notifications(created_at DESC) WHERE read_at IS NULL AND dismissed_at IS NULL;

CREATE TABLE IF NOT EXISTS intelligence_preferences (
  id text PRIMARY KEY DEFAULT 'default',
  proactive_enabled boolean NOT NULL DEFAULT true,
  due_soon_days integer NOT NULL DEFAULT 3,
  relationship_insights_enabled boolean NOT NULL DEFAULT true,
  voice_transcription_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (due_soon_days BETWEEN 1 AND 14)
);
INSERT INTO intelligence_preferences(id) VALUES ('default') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS relationship_observations (
  id bigserial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  person_key text NOT NULL,
  observed_at date NOT NULL,
  message_count integer NOT NULL DEFAULT 0,
  topic_snapshot text[] NOT NULL DEFAULT '{}',
  responsibility_snapshot text[] NOT NULL DEFAULT '{}',
  evidence_message_ids text[] NOT NULL DEFAULT '{}',
  UNIQUE(chat_jid, person_key, observed_at)
);
CREATE INDEX IF NOT EXISTS relationship_observations_person_idx
  ON relationship_observations(chat_jid, person_key, observed_at DESC);

CREATE TABLE IF NOT EXISTS memory_conflicts (
  id bigserial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  subject_key text NOT NULL,
  memory_ids bigint[] NOT NULL,
  explanation text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN',
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  UNIQUE(chat_jid, subject_key, status),
  CHECK (status IN ('OPEN','RESOLVED','IGNORED'))
);
