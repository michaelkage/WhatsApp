ALTER TABLE account_settings
  ADD COLUMN IF NOT EXISTS last_history_sync_received_count integer,
  ADD COLUMN IF NOT EXISTS last_history_sync_skipped_count integer;
