import crypto from 'crypto';
import { z } from 'zod';
import { withTransaction } from './db';
import { loanAccount, postJournal } from './ledger';
import { ROUTES } from './queue';

/* ---------- Webhook verification ---------- */

/**
 * The processor signs the exact raw request bytes with HMAC-SHA256 and sends the hex digest
 * in the X-Signature header. We recompute it and compare in constant time, so an attacker
 * can't learn the signature byte by byte from response timing.
 */
export function signBody(rawBody: Buffer | string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifySignature(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(signBody(rawBody, secret), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/* ---------- Event schema ---------- */

export const RepaymentEvent = z.object({
  event_id: z.string().min(1).max(200),
  type: z.literal('repayment.succeeded'),
  data: z.object({
    processor_ref: z.string().min(1).max(200),
    loan_id: z.string().min(1).max(100),
    amount_cents: z.number().int().positive(),
    currency: z.string().length(3),
    paid_at: z.iso.datetime({ offset: true }),
  }),
});
export type RepaymentEvent = z.infer<typeof RepaymentEvent>;

/* ---------- Step 1: record (API) ---------- */

export type RecordResult =
  | { status: 'accepted'; repaymentId: number }
  | { status: 'duplicate' }
  | { status: 'unknown_loan' };

/**
 * Stores the repayment and its outbox event in ONE transaction.
 *  - If the repayment row is written, the outbox row is too, so the event can't be lost.
 *  - If the event_id was seen before, the UNIQUE constraint makes this a no-op (duplicate).
 * Nothing is published to RabbitMQ here; the outbox relay does that separately.
 */
export async function recordRepayment(event: RepaymentEvent): Promise<RecordResult> {
  return withTransaction(async (client) => {
    const loan = await client.query(`SELECT 1 FROM loans WHERE id = $1`, [event.data.loan_id]);
    if (loan.rowCount === 0) return { status: 'unknown_loan' } as const;

    const inserted = await client.query<{ id: number }>(
      `INSERT INTO repayments (processor_event_id, processor_ref, loan_id, amount_cents, currency, paid_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (processor_event_id) DO NOTHING
       RETURNING id`,
      [event.event_id, event.data.processor_ref, event.data.loan_id, event.data.amount_cents,
       event.data.currency.toUpperCase(), event.data.paid_at],
    );
    if (inserted.rowCount === 0) return { status: 'duplicate' } as const;

    const repaymentId = inserted.rows[0].id;
    await client.query(`INSERT INTO outbox (topic, payload) VALUES ($1, $2)`, [
      ROUTES.received,
      { repaymentId },
    ]);
    return { status: 'accepted', repaymentId } as const;
  });
}

/* ---------- Step 2: post to the ledger (worker) ---------- */

export type PostResult = 'posted' | 'already_posted' | 'not_found';

/**
 * Posts a stored repayment to the double-entry ledger:
 *   debit  cash_clearing              (the processor now holds this money for us)
 *   credit loan_receivable:<loan_id>  (the borrower owes less)
 *
 * Safe to call any number of times for the same repayment:
 *  - SELECT ... FOR UPDATE stops two workers posting the same repayment at once.
 *  - status = 'posted' and the journal's UNIQUE (kind, source_id) both stop a second posting.
 */
export async function postRepayment(repaymentId: number): Promise<PostResult> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{
      id: number; loan_id: string; amount_cents: number; status: string; processor_ref: string;
    }>(`SELECT id, loan_id, amount_cents, status, processor_ref FROM repayments WHERE id = $1 FOR UPDATE`, [repaymentId]);
    const r = rows[0];
    if (!r) return 'not_found';
    if (r.status === 'posted') return 'already_posted';

    const journalId = await postJournal(client, 'repayment', String(r.id), `Repayment ${r.processor_ref}`, [
      { account: 'cash_clearing', debit: r.amount_cents },
      { account: loanAccount(r.loan_id), credit: r.amount_cents },
    ]);
    if (journalId === null) return 'already_posted';

    await client.query(`UPDATE repayments SET status = 'posted', posted_at = now() WHERE id = $1`, [r.id]);

    // Mark the loan paid off once nothing is owed. The balance is read inside the same
    // transaction, so it includes the entry we just wrote.
    const bal = await client.query<{ balance: number }>(
      `SELECT COALESCE(SUM(debit_cents) - SUM(credit_cents), 0)::bigint AS balance
       FROM ledger_entries WHERE account = $1`,
      [loanAccount(r.loan_id)],
    );
    if (bal.rows[0].balance <= 0) {
      await client.query(`UPDATE loans SET status = 'paid_off' WHERE id = $1`, [r.loan_id]);
    }
    return 'posted';
  });
}

/* ---------- Loans ---------- */

/** Creates a loan and books the disbursement: debit loan_receivable, credit cash. */
export async function createLoan(id: string, borrowerName: string, principalCents: number, currency = 'CAD') {
  return withTransaction(async (client) => {
    await client.query(
      `INSERT INTO loans (id, borrower_name, principal_cents, currency) VALUES ($1, $2, $3, $4)`,
      [id, borrowerName, principalCents, currency],
    );
    await postJournal(client, 'loan_disbursement', id, `Disburse loan ${id}`, [
      { account: loanAccount(id), debit: principalCents },
      { account: 'cash', credit: principalCents },
    ]);
  });
}
