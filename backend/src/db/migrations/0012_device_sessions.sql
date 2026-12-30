CREATE TABLE IF NOT EXISTS api_sessions (
  id text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  device_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS api_sessions_active_idx
  ON api_sessions(expires_at, revoked_at);
