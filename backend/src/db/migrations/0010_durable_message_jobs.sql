CREATE TABLE IF NOT EXISTS message_jobs (
  id text PRIMARY KEY NOT NULL,
  payload text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT message_jobs_status_check CHECK (status IN ('PENDING','PROCESSING','COMPLETED','FAILED'))
);
CREATE INDEX IF NOT EXISTS message_jobs_claim_idx
  ON message_jobs(status, available_at, created_at);
CREATE INDEX IF NOT EXISTS message_jobs_locked_idx
  ON message_jobs(status, locked_at);
