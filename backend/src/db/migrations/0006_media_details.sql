ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_duration integer;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_file_name text;
