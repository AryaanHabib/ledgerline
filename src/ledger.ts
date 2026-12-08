import { PoolClient } from 'pg';
import { getPool } from './db';

/**
 * Double-entry ledger. Every money movement is a journal whose entries balance:
 * total debits === total credits. If they don't, the journal is refused.
 *
 * Accounts used:
 *   cash                       money in our bank account
 *   cash_clearing              money the payment processor has collected for us but not yet settled
 *   loan_receivable:<loan_id>  what a borrower still owes (debit balance)
 *   processor_fees             fees the processor deducted from a settlement (expense)
 *   suspense                   money we received but cannot attribute to a loan yet
 */

export type Entry = { account: string; debit?: number; credit?: number };

export class UnbalancedJournalError extends Error {}

export function assertBalanced(entries: Entry[]): void {
  if (entries.length < 2) throw new UnbalancedJournalError('A journal needs at least two entries');
  let debits = 0;
  let credits = 0;
  for (const e of entries) {
    const d = e.debit ?? 0;
    const c = e.credit ?? 0;
    if (!Number.isSafeInteger(d) || !Number.isSafeInteger(c) || d < 0 || c < 0) {
      throw new UnbalancedJournalError(`Entry amounts must be non-negative integer cents (${e.account})`);
    }
    if ((d === 0) === (c === 0)) {
      throw new UnbalancedJournalError(`Each entry must be exactly one of debit or credit (${e.account})`);
    }
    debits += d;
    credits += c;
  }
  if (debits !== credits) {
    throw new UnbalancedJournalError(`Debits ${debits} != credits ${credits}`);
  }
}

/**
 * Writes a journal and its entries inside the caller's transaction.
 * Returns null if a journal for this (kind, source_id) already exists, which makes
 * every posting idempotent: retrying the same cause can never post money twice.
 */
export async function postJournal(
  client: PoolClient,
  kind: string,
  sourceId: string,
  memo: string,
  entries: Entry[],
): Promise<number | null> {
  assertBalanced(entries);
  const inserted = await client.query<{ id: number }>(
    `INSERT INTO journals (kind, source_id, memo) VALUES ($1, $2, $3)
     ON CONFLICT (kind, source_id) DO NOTHING RETURNING id`,
    [kind, sourceId, memo],
  );
  if (inserted.rowCount === 0) return null;
  const journalId = inserted.rows[0].id;
  for (const e of entries) {
    await client.query(
      `INSERT INTO ledger_entries (journal_id, account, debit_cents, credit_cents) VALUES ($1, $2, $3, $4)`,
      [journalId, e.account, e.debit ?? 0, e.credit ?? 0],
    );
  }
  return journalId;
}

export const loanAccount = (loanId: string) => `loan_receivable:${loanId}`;

/** Debit-normal balance (debits minus credits) of one account. */
export async function accountBalance(account: string, db: { query: PoolClient['query'] } = getPool()): Promise<number> {
  const { rows } = await db.query<{ balance: number }>(
    `SELECT COALESCE(SUM(debit_cents) - SUM(credit_cents), 0)::bigint AS balance
     FROM ledger_entries WHERE account = $1`,
    [account],
  );
  return rows[0].balance;
}

/** Sanity check used by tests and the /healthz endpoint: the whole ledger must sum to zero. */
export async function trialBalance(): Promise<{ debits: number; credits: number }> {
  const { rows } = await getPool().query<{ debits: number; credits: number }>(
    `SELECT COALESCE(SUM(debit_cents), 0)::bigint AS debits, COALESCE(SUM(credit_cents), 0)::bigint AS credits
     FROM ledger_entries`,
  );
  return rows[0];
}
