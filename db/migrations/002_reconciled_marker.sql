-- A repayment is an "open item" until a settlement file accounts for it.
-- Reconciliation only compares open items, so a repayment settled in an earlier file
-- is never reported again as missing.
ALTER TABLE repayments ADD COLUMN IF NOT EXISTS reconciled_run_id BIGINT REFERENCES recon_runs(id);
CREATE INDEX IF NOT EXISTS repayments_open_items_idx ON repayments (paid_at) WHERE reconciled_run_id IS NULL;
