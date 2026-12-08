-- What the human actually applied. Kept separate from ai_action so we can measure
-- how often reviewers accept the AI's proposal versus override it.
ALTER TABLE recon_exceptions ADD COLUMN IF NOT EXISTS applied_action JSONB;
ALTER TABLE recon_exceptions ADD COLUMN IF NOT EXISTS journal_id BIGINT REFERENCES journals(id);
