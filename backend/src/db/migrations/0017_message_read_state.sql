ALTER TABLE messages
  ADD COLUMN read_at timestamptz,
  ADD COLUMN receipt_status text NOT NULL DEFAULT 'SENT',
  ADD COLUMN receipt_updated_at timestamptz;

ALTER TABLE messages
  ADD CONSTRAINT messages_receipt_status_check
  CHECK (receipt_status IN ('RECEIVED','SENT','SERVER_ACK','DELIVERED','READ','PLAYED'));

CREATE INDEX messages_chat_read_idx ON messages (chat_jid, read_at, timestamp);
