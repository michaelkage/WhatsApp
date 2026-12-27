ALTER TABLE account_settings
  ADD COLUMN read_receipts_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN message_retention_days integer NOT NULL DEFAULT 7;
ALTER TABLE account_settings
  ADD CONSTRAINT account_settings_retention_days_check CHECK (message_retention_days BETWEEN 1 AND 3650);
UPDATE account_settings
SET status_watcher_enabled = EXISTS (SELECT 1 FROM status_watchers)
WHERE id = 'default';
CREATE INDEX IF NOT EXISTS status_watchers_created_idx ON status_watchers (created_at);
