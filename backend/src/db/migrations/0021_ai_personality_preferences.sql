ALTER TABLE account_settings
  ADD COLUMN IF NOT EXISTS summary_personality_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS reply_personality_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS summary_tone text NOT NULL DEFAULT 'CASUAL',
  ADD COLUMN IF NOT EXISTS reply_tone text NOT NULL DEFAULT 'FRIENDLY';

ALTER TABLE account_settings
  ADD CONSTRAINT account_settings_summary_tone_check
    CHECK (summary_tone IN ('CASUAL','NEUTRAL','PROFESSIONAL','CONCISE','PLAYFUL')),
  ADD CONSTRAINT account_settings_reply_tone_check
    CHECK (reply_tone IN ('FRIENDLY','WARM','PROFESSIONAL','CONCISE','PLAYFUL'));

ALTER TABLE chats
  ADD COLUMN IF NOT EXISTS summary_personality_enabled boolean,
  ADD COLUMN IF NOT EXISTS reply_personality_enabled boolean,
  ADD COLUMN IF NOT EXISTS summary_tone text,
  ADD COLUMN IF NOT EXISTS reply_tone text;

ALTER TABLE chats
  ADD CONSTRAINT chats_summary_tone_check
    CHECK (summary_tone IS NULL OR summary_tone IN ('CASUAL','NEUTRAL','PROFESSIONAL','CONCISE','PLAYFUL')),
  ADD CONSTRAINT chats_reply_tone_check
    CHECK (reply_tone IS NULL OR reply_tone IN ('FRIENDLY','WARM','PROFESSIONAL','CONCISE','PLAYFUL'));
