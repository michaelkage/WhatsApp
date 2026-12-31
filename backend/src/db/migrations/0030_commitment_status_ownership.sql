ALTER TABLE tracked_commitments
  ADD COLUMN IF NOT EXISTS status_source text NOT NULL DEFAULT 'AI';
ALTER TABLE tracked_commitments
  DROP CONSTRAINT IF EXISTS tracked_commitments_status_source_check;
ALTER TABLE tracked_commitments
  ADD CONSTRAINT tracked_commitments_status_source_check CHECK (status_source IN ('AI','USER'));
