import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { parseDecimalToCents } from '../money';

/* ---------- Partner settlement file ---------- */

/**
 * The partner sends one CSV per settlement batch:
 *   processor_ref,settled_amount,currency,settled_at,description
 *   pr_1001,96.80,CAD,2026-12-01,REPAYMENT FEE 3.20
 * settled_amount is what actually landed in our bank (after any fee).
 */
export type SettlementLine = {
  line: number; // 1-based line number in the file (header = line 1), for traceability
  processorRef: string;
  amountCents: number;
  currency: string;
  settledAt: string; // YYYY-MM-DD
  description: string;
};

const Row = z.object({
  processor_ref: z.string().min(1),
  settled_amount: z.string().min(1),
  currency: z.string().length(3),
  settled_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description: z.string().default(''),
});

export class SettlementFileError extends Error {}

/** Parses and validates the whole file up front. One bad row rejects the file: we never half-reconcile. */
export function parseSettlementCsv(csv: string): SettlementLine[] {
  const records: Record<string, string>[] = parse(csv, { columns: true, skip_empty_lines: true, trim: true });
  if (records.length === 0) throw new SettlementFileError('Settlement file has no rows');
  return records.map((rec, i) => {
    const row = Row.safeParse(rec);
    if (!row.success) {
      throw new SettlementFileError(`Line ${i + 2}: ${row.error.issues.map((x) => `${x.path.join('.')} ${x.message}`).join('; ')}`);
    }
    let amountCents: number;
    try {
      amountCents = parseDecimalToCents(row.data.settled_amount);
    } catch (e) {
      throw new SettlementFileError(`Line ${i + 2}: ${(e as Error).message}`);
    }
    return {
      line: i + 2,
      processorRef: row.data.processor_ref,
      amountCents,
      currency: row.data.currency.toUpperCase(),
      settledAt: row.data.settled_at,
      description: row.data.description,
    };
  });
}

/* ---------- Matching (pure: no I/O, fully unit-tested) ---------- */

export type LedgerRepayment = {
  processorRef: string;
  amountCents: number;
  currency: string;
  paidAt: string; // ISO timestamp
  loanId: string;
};

export type ExceptionKind = 'amount_mismatch' | 'missing_in_ledger' | 'missing_in_file' | 'duplicate_in_file';

export type ReconException = {
  kind: ExceptionKind;
  processorRef: string;
  ledgerAmountCents: number | null;
  fileAmountCents: number | null;
  details: Record<string, unknown>;
};

export type MatchResult = { matched: string[]; exceptions: ReconException[] };

/**
 * Compares the partner file with our ledger, keyed by processor_ref.
 *
 *  matched            same ref, same amount, same currency
 *  amount_mismatch    same ref, different amount or currency
 *  missing_in_ledger  partner settled money we have no repayment for (e.g. a lost webhook)
 *  missing_in_file    we recorded a repayment the partner did not settle (timing, or a reversal)
 *  duplicate_in_file  the partner settled the same ref more than once
 *
 * `ledger` should already be limited to the settlement period by the caller.
 */
export function matchSettlement(file: SettlementLine[], ledger: LedgerRepayment[]): MatchResult {
  const matched: string[] = [];
  const exceptions: ReconException[] = [];

  const byRefInLedger = new Map<string, LedgerRepayment>();
  for (const r of ledger) byRefInLedger.set(r.processorRef, r);

  const linesByRef = new Map<string, SettlementLine[]>();
  for (const l of file) {
    const list = linesByRef.get(l.processorRef) ?? [];
    list.push(l);
    linesByRef.set(l.processorRef, list);
  }

  for (const [ref, lines] of linesByRef) {
    const ours = byRefInLedger.get(ref);
    const first = lines[0];

    if (lines.length > 1) {
      exceptions.push({
        kind: 'duplicate_in_file',
        processorRef: ref,
        ledgerAmountCents: ours?.amountCents ?? null,
        fileAmountCents: lines.reduce((sum, l) => sum + l.amountCents, 0),
        details: {
          lines: lines.map((l) => ({ line: l.line, amountCents: l.amountCents, description: l.description })),
          loanId: ours?.loanId,
        },
      });
      continue;
    }

    if (!ours) {
      exceptions.push({
        kind: 'missing_in_ledger',
        processorRef: ref,
        ledgerAmountCents: null,
        fileAmountCents: first.amountCents,
        details: { line: first.line, settledAt: first.settledAt, description: first.description, currency: first.currency },
      });
      continue;
    }

    if (ours.amountCents !== first.amountCents || ours.currency !== first.currency) {
      exceptions.push({
        kind: 'amount_mismatch',
        processorRef: ref,
        ledgerAmountCents: ours.amountCents,
        fileAmountCents: first.amountCents,
        details: {
          line: first.line,
          differenceCents: ours.amountCents - first.amountCents,
          ledgerCurrency: ours.currency,
          fileCurrency: first.currency,
          description: first.description,
          loanId: ours.loanId,
          paidAt: ours.paidAt,
          settledAt: first.settledAt,
        },
      });
      continue;
    }

    matched.push(ref);
  }

  for (const r of ledger) {
    if (!linesByRef.has(r.processorRef)) {
      exceptions.push({
        kind: 'missing_in_file',
        processorRef: r.processorRef,
        ledgerAmountCents: r.amountCents,
        fileAmountCents: null,
        details: { loanId: r.loanId, paidAt: r.paidAt, currency: r.currency },
      });
    }
  }

  return { matched, exceptions };
}

/** The settlement period covered by a file: earliest and latest settled_at. */
export function settlementPeriod(file: SettlementLine[]): { from: string; to: string } {
  const dates = file.map((l) => l.settledAt).sort();
  return { from: dates[0], to: dates[dates.length - 1] };
}
