ALTER TABLE chats ADD COLUMN IF NOT EXISTS can_send boolean NOT NULL DEFAULT false;
UPDATE chats SET can_send = true WHERE is_group = false;

CREATE TABLE IF NOT EXISTS account_settings (
  id text PRIMARY KEY NOT NULL DEFAULT 'default',
  status_watcher_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
