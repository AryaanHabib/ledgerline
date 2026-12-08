-- Ledgerline schema. All money is stored as integer cents (BIGINT), never floats.

CREATE TABLE IF NOT EXISTS loans (
  id              TEXT PRIMARY KEY,
  borrower_name   TEXT NOT NULL,
  principal_cents BIGINT NOT NULL CHECK (principal_cents > 0),
  currency        CHAR(3) NOT NULL DEFAULT 'CAD',
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paid_off')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every inbound processor event lands here exactly once.
-- The UNIQUE constraint on processor_event_id is the real idempotency guarantee:
-- a retried webhook hits the constraint and is acknowledged without side effects.
CREATE TABLE IF NOT EXISTS repayments (
  id                 BIGSERIAL PRIMARY KEY,
  processor_event_id TEXT NOT NULL UNIQUE,
  processor_ref      TEXT NOT NULL,          -- the reference the partner uses in settlement files
  loan_id            TEXT NOT NULL REFERENCES loans(id),
  amount_cents       BIGINT NOT NULL CHECK (amount_cents > 0),
  currency           CHAR(3) NOT NULL,
  paid_at            TIMESTAMPTZ NOT NULL,
  status             TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'posted')),
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  posted_at          TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS repayments_processor_ref_idx ON repayments (processor_ref);

-- Transactional outbox: written in the same transaction as the repayment row,
-- so an event is published if and only if the repayment was stored.
CREATE TABLE IF NOT EXISTS outbox (
  id            BIGSERIAL PRIMARY KEY,
  topic         TEXT NOT NULL,
  payload       JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

-- Double-entry ledger. Each journal has entries whose debits equal credits.
-- Accounts: cash_clearing (money received from the processor),
--           loan_receivable:<loan_id> (what the borrower still owes),
--           processor_fees (fees the partner deducted),
--           suspense (money we cannot yet attribute).
CREATE TABLE IF NOT EXISTS journals (
  id          BIGSERIAL PRIMARY KEY,
  kind        TEXT NOT NULL,                 -- 'loan_disbursement' | 'repayment' | 'adjustment'
  source_id   TEXT NOT NULL,                 -- what caused it (repayment id, exception id, loan id)
  memo        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, source_id)                   -- one journal per cause: posting twice is impossible
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id            BIGSERIAL PRIMARY KEY,
  journal_id    BIGINT NOT NULL REFERENCES journals(id),
  account       TEXT NOT NULL,
  debit_cents   BIGINT NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents  BIGINT NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  CHECK ((debit_cents = 0) <> (credit_cents = 0))  -- exactly one side per line
);
CREATE INDEX IF NOT EXISTS ledger_entries_account_idx ON ledger_entries (account);

-- Reconciliation runs and the exceptions they find.
CREATE TABLE IF NOT EXISTS recon_runs (
  id            BIGSERIAL PRIMARY KEY,
  file_name     TEXT NOT NULL,
  file_sha256   TEXT NOT NULL UNIQUE,          -- the same partner file is never reconciled twice
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  matched       INT NOT NULL DEFAULT 0,
  exceptions    INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS recon_exceptions (
  id                 BIGSERIAL PRIMARY KEY,
  run_id             BIGINT NOT NULL REFERENCES recon_runs(id),
  kind               TEXT NOT NULL CHECK (kind IN ('amount_mismatch', 'missing_in_ledger', 'missing_in_file', 'duplicate_in_file')),
  processor_ref      TEXT NOT NULL,
  ledger_amount_cents BIGINT,
  file_amount_cents   BIGINT,
  details            JSONB NOT NULL DEFAULT '{}',
  -- AI proposal (never applied automatically)
  ai_category        TEXT,
  ai_explanation     TEXT,
  ai_action          JSONB,
  ai_confidence      REAL,
  ai_model           TEXT,
  -- Human decision
  status             TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'proposed', 'approved', 'rejected')),
  decided_by         TEXT,
  decided_at         TIMESTAMPTZ,
  decision_note      TEXT
);
CREATE INDEX IF NOT EXISTS recon_exceptions_status_idx ON recon_exceptions (status);
