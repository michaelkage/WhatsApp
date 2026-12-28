ALTER TABLE messages
  ADD COLUMN quoted_message_id text,
  ADD COLUMN quoted_sender_name text,
  ADD COLUMN quoted_content text,
  ADD COLUMN quoted_from_me boolean;

CREATE TABLE message_reactions (
  id serial PRIMARY KEY,
  chat_jid text NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
  message_id text NOT NULL,
  reactor_jid text NOT NULL,
  reactor_name text NOT NULL,
  emoji text NOT NULL,
  timestamp timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT message_reactions_message_reactor_unique UNIQUE (message_id, reactor_jid)
);

CREATE INDEX message_reactions_chat_message_idx ON message_reactions (chat_jid, message_id);
