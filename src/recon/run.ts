import crypto from 'crypto';
import type { Redis } from 'ioredis';
import { getPool, withTransaction } from '../db';
import { LedgerRepayment, matchSettlement, parseSettlementCsv, settlementPeriod } from './match';
import { checkProposal } from '../ai/guardrails';
import { computeFacts } from '../ai/facts';
import { TriageProvider } from '../ai/triage';
import { logger, metrics } from '../observability';

export class ReconInProgressError extends Error {}
export class AlreadyReconciledError extends Error {}

const LOCK_KEY = 'ledgerline:recon:lock';
const LOCK_TTL_MS = 5 * 60_000;

/**
 * Distributed lock in Redis: SET key token NX PX ttl.
 *  - NX: only one process can take it.
 *  - PX: it expires on its own if the holder crashes, so it can't stay stuck forever.
 *  - Release only deletes the key if it still holds OUR token (Lua script runs atomically),
 *    so a slow run can't delete a lock some other run has since taken.
 */
async function withLock<T>(redis: Redis, fn: () => Promise<T>): Promise<T> {
  const token = crypto.randomUUID();
  const ok = await redis.set(LOCK_KEY, token, 'PX', LOCK_TTL_MS, 'NX');
  if (ok !== 'OK') throw new ReconInProgressError('Another reconciliation run is in progress');
  try {
    return await fn();
  } finally {
    await redis.eval(
      `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`,
      1,
      LOCK_KEY,
      token,
    );
  }
}

export type RunSummary = { runId: number; matched: number; exceptions: number; period: { from: string; to: string } };

/**
 * Reconciles one partner settlement file:
 *  1. Take the Redis lock and parse/validate the whole file (reject it entirely if any row is bad).
 *  2. In one transaction: record the run (the file hash is UNIQUE, so the same file can't be
 *     reconciled twice), load our open items, match, store exceptions, and mark matched
 *     repayments as reconciled.
 */
export async function reconcileFile(redis: Redis, fileName: string, csv: string): Promise<RunSummary> {
  return withLock(redis, async () => {
    const lines = parseSettlementCsv(csv);
    const period = settlementPeriod(lines);
    const sha = crypto.createHash('sha256').update(csv).digest('hex');

    return withTransaction(async (client) => {
      const run = await client.query<{ id: number }>(
        `INSERT INTO recon_runs (file_name, file_sha256) VALUES ($1, $2)
         ON CONFLICT (file_sha256) DO NOTHING RETURNING id`,
        [fileName, sha],
      );
      if (run.rowCount === 0) throw new AlreadyReconciledError(`File ${fileName} was already reconciled`);
      const runId = run.rows[0].id;

      // Open items: posted, not yet accounted for by any settlement file, paid on or before the period end.
      const { rows } = await client.query<{
        id: number; processor_ref: string; amount_cents: number; currency: string; paid_at: Date; loan_id: string;
      }>(
        `SELECT id, processor_ref, amount_cents, currency, paid_at, loan_id FROM repayments
         WHERE status = 'posted' AND reconciled_run_id IS NULL
           AND paid_at < ($1::date + INTERVAL '1 day')
         FOR UPDATE`,
        [period.to],
      );
      const ledger: LedgerRepayment[] = rows.map((r) => ({
        processorRef: r.processor_ref,
        amountCents: r.amount_cents,
        currency: r.currency,
        paidAt: r.paid_at.toISOString(),
        loanId: r.loan_id,
      }));

      const result = matchSettlement(lines, ledger);

      for (const ex of result.exceptions) {
        const base = ex.kind === 'missing_in_file' ? { ...ex.details, periodEnd: `${period.to}T23:59:59Z` } : ex.details;
        // Store the code-computed facts with the exception: the model sees them, the reviewer sees them,
        // and the guardrails recompute them from the same numbers before money moves.
        const details = { ...base, facts: computeFacts({ ...ex, details: base }) };
        await client.query(
          `INSERT INTO recon_exceptions (run_id, kind, processor_ref, ledger_amount_cents, file_amount_cents, details)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [runId, ex.kind, ex.processorRef, ex.ledgerAmountCents, ex.fileAmountCents, details],
        );
        metrics.reconExceptions.inc({ kind: ex.kind });
      }

      // A repayment is settled (reconciled) if it appeared in the file at all, even with a
      // wrong amount: the difference is now tracked as an exception, not as an open item.
      const settledRefs = new Set(lines.map((l) => l.processorRef));
      const settledIds = rows.filter((r) => settledRefs.has(r.processor_ref)).map((r) => r.id);
      if (settledIds.length) {
        await client.query(`UPDATE repayments SET reconciled_run_id = $1 WHERE id = ANY($2::bigint[])`, [runId, settledIds]);
      }

      await client.query(
        `UPDATE recon_runs SET finished_at = now(), matched = $2, exceptions = $3 WHERE id = $1`,
        [runId, result.matched.length, result.exceptions.length],
      );
      logger.info({ runId, matched: result.matched.length, exceptions: result.exceptions.length }, 'reconciliation finished');
      return { runId, matched: result.matched.length, exceptions: result.exceptions.length, period };
    });
  });
}

/**
 * Asks the AI provider for a proposal on every open exception of a run.
 * A proposal that fails validation or the guardrails is NOT stored as a proposal: the
 * exception stays 'open' for a human, with the reason recorded.
 */
export async function triageRun(runId: number, provider: TriageProvider): Promise<{ proposed: number; leftOpen: number }> {
  const { rows } = await getPool().query(
    `SELECT id, kind, processor_ref, ledger_amount_cents, file_amount_cents, details
     FROM recon_exceptions WHERE run_id = $1 AND status = 'open' ORDER BY id`,
    [runId],
  );
  let proposed = 0;
  let leftOpen = 0;
  for (const row of rows) {
    const ex = {
      kind: row.kind,
      processorRef: row.processor_ref,
      ledgerAmountCents: row.ledger_amount_cents,
      fileAmountCents: row.file_amount_cents,
      details: row.details,
    };
    const end = metrics.triageLatency.startTimer({ provider: provider.name });
    try {
      const p = await provider.propose(ex);
      checkProposal(row, p);
      await getPool().query(
        `UPDATE recon_exceptions
         SET status = 'proposed', ai_category = $2, ai_explanation = $3, ai_action = $4, ai_confidence = $5, ai_model = $6
         WHERE id = $1 AND status = 'open'`,
        [row.id, p.category, p.explanation, p.action, p.confidence, provider.name],
      );
      proposed++;
    } catch (err) {
      leftOpen++;
      await getPool().query(
        `UPDATE recon_exceptions SET decision_note = $2, ai_model = $3 WHERE id = $1`,
        [row.id, `AI triage failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500), provider.name],
      );
      logger.warn({ exceptionId: row.id, err }, 'triage proposal rejected; left open for a human');
    } finally {
      end();
    }
  }
  return { proposed, leftOpen };
}
