ALTER TABLE account_settings
  ADD COLUMN IF NOT EXISTS last_connected_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_disconnected_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_message_received_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_history_sync_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_history_sync_count integer;
