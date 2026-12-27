CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX messages_content_trgm_idx ON messages USING gin (content gin_trgm_ops);
CREATE INDEX messages_sender_trgm_idx ON messages USING gin (sender_name gin_trgm_ops);
CREATE INDEX chats_name_trgm_idx ON chats USING gin (name gin_trgm_ops);
CREATE INDEX ai_outputs_content_trgm_idx ON ai_outputs USING gin (content gin_trgm_ops);
CREATE INDEX messages_chat_media_cursor_idx ON messages (chat_jid, media_type, "timestamp" DESC, id DESC) WHERE media_type IS NOT NULL;
