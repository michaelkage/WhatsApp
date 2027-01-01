-- Include voice transcripts in the existing full-text archive.
DROP INDEX IF EXISTS messages_search_vector_idx;
ALTER TABLE messages DROP COLUMN IF EXISTS search_vector;
ALTER TABLE messages
  ADD COLUMN search_vector tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content, '') || ' ' || coalesce(transcription_text, ''))) STORED;
CREATE INDEX messages_search_vector_idx ON messages USING GIN (search_vector);
