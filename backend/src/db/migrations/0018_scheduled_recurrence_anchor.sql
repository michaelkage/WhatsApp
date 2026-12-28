ALTER TABLE scheduled_messages ADD COLUMN IF NOT EXISTS recurrence_day integer;
UPDATE scheduled_messages SET recurrence_day = EXTRACT(DAY FROM send_at)::integer WHERE recurrence IS NOT NULL AND recurrence_day IS NULL;
ALTER TABLE scheduled_messages ADD CONSTRAINT scheduled_messages_recurrence_day_check CHECK (recurrence_day IS NULL OR recurrence_day BETWEEN 1 AND 31);
