ALTER TABLE chats ALTER COLUMN digest_enabled SET DEFAULT false;
UPDATE chats SET digest_enabled = false WHERE is_group = true;

CREATE TABLE IF NOT EXISTS status_watchers (
  jid text PRIMARY KEY NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
