ALTER TABLE automation_rules
  ADD COLUMN priority integer NOT NULL DEFAULT 100,
  ADD COLUMN cooldown_seconds integer NOT NULL DEFAULT 0,
  ADD COLUMN last_matched_at timestamptz;
ALTER TABLE automation_rules
  ADD CONSTRAINT automation_rules_priority_check CHECK (priority BETWEEN 0 AND 1000),
  ADD CONSTRAINT automation_rules_cooldown_check CHECK (cooldown_seconds BETWEEN 0 AND 86400);
CREATE INDEX automation_rules_priority_idx ON automation_rules (chat_jid, enabled, priority DESC, created_at ASC);
CREATE TABLE automation_rule_runs (
  id serial PRIMARY KEY,
  rule_id integer NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  trigger_message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  output_id integer REFERENCES ai_outputs(id) ON DELETE SET NULL,
  outcome text NOT NULL CHECK (outcome IN ('DRAFT_CREATED', 'COOLDOWN_SKIPPED')),
  detail text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule_id, trigger_message_id)
);
CREATE INDEX automation_rule_runs_created_idx ON automation_rule_runs (created_at DESC);
CREATE INDEX automation_rule_runs_rule_idx ON automation_rule_runs (rule_id, created_at DESC);
CREATE INDEX automation_rule_runs_trigger_idx ON automation_rule_runs (trigger_message_id);
