import { readFileSync } from 'fs';
import path from 'path';
import { LedgerRepayment, matchSettlement, parseSettlementCsv, settlementPeriod, SettlementFileError } from '../../src/recon/match';

const csv = readFileSync(path.join(__dirname, '../../fixtures/settlement-2026-12-04.csv'), 'utf8');

const ledger: LedgerRepayment[] = [
  { processorRef: 'pr_1001', amountCents: 25000, currency: 'CAD', paidAt: '2026-12-01T15:04:00Z', loanId: 'loan_001' },
  { processorRef: 'pr_1002', amountCents: 10000, currency: 'CAD', paidAt: '2026-12-01T18:30:00Z', loanId: 'loan_002' },
  { processorRef: 'pr_1003', amountCents: 50000, currency: 'CAD', paidAt: '2026-12-02T09:12:00Z', loanId: 'loan_003' },
  { processorRef: 'pr_1004', amountCents: 12345, currency: 'CAD', paidAt: '2026-12-02T20:45:00Z', loanId: 'loan_001' },
  { processorRef: 'pr_1005', amountCents: 7500, currency: 'CAD', paidAt: '2026-12-03T11:00:00Z', loanId: 'loan_002' },
  { processorRef: 'pr_1006', amountCents: 30000, currency: 'CAD', paidAt: '2026-12-04T22:10:00Z', loanId: 'loan_003' },
  { processorRef: 'pr_1007', amountCents: 9900, currency: 'CAD', paidAt: '2026-11-20T10:00:00Z', loanId: 'loan_001' },
];

describe('parseSettlementCsv', () => {
  it('parses every row into integer cents with its line number', () => {
    const lines = parseSettlementCsv(csv);
    expect(lines).toHaveLength(7);
    expect(lines[2]).toMatchObject({ processorRef: 'pr_1003', amountCents: 48520, line: 4 });
  });

  it('rejects the whole file if any row is invalid, naming the line', () => {
    const bad = 'processor_ref,settled_amount,currency,settled_at,description\npr_1,10.00,CAD,2026-12-01,ok\npr_2,ten,CAD,2026-12-01,bad';
    expect(() => parseSettlementCsv(bad)).toThrow(/Line 3/);
    expect(() => parseSettlementCsv('processor_ref,settled_amount,currency,settled_at,description\n')).toThrow(SettlementFileError);
  });

  it('finds the settlement period', () => {
    expect(settlementPeriod(parseSettlementCsv(csv))).toEqual({ from: '2026-12-02', to: '2026-12-04' });
  });
});

describe('matchSettlement', () => {
  const { matched, exceptions } = matchSettlement(parseSettlementCsv(csv), ledger);
  const byRef = Object.fromEntries(exceptions.map((e) => [e.processorRef, e]));

  it('matches identical ref, amount and currency', () => {
    expect(matched.sort()).toEqual(['pr_1001', 'pr_1002']);
  });

  it('flags amount mismatches with the signed difference', () => {
    expect(byRef.pr_1003).toMatchObject({ kind: 'amount_mismatch', ledgerAmountCents: 50000, fileAmountCents: 48520 });
    expect(byRef.pr_1003.details.differenceCents).toBe(1480);
    expect(byRef.pr_1004.kind).toBe('amount_mismatch');
  });

  it('flags a ref the partner settled twice, without also matching it', () => {
    expect(byRef.pr_1005).toMatchObject({ kind: 'duplicate_in_file', fileAmountCents: 15000 });
    expect(matched).not.toContain('pr_1005');
  });

  it('flags money the partner settled that we never recorded', () => {
    expect(byRef.pr_9999).toMatchObject({ kind: 'missing_in_ledger', ledgerAmountCents: null, fileAmountCents: 6000 });
  });

  it('flags repayments we recorded that the partner did not settle', () => {
    expect(byRef.pr_1006.kind).toBe('missing_in_file');
    expect(byRef.pr_1007.kind).toBe('missing_in_file');
  });

  it('accounts for every ref exactly once', () => {
    expect(matched.length + exceptions.length).toBe(8); // 7 ledger refs + pr_9999
  });

  it('treats a currency difference as a mismatch even when the numbers agree', () => {
    const file = parseSettlementCsv('processor_ref,settled_amount,currency,settled_at,description\npr_x,100.00,USD,2026-12-01,');
    const r = matchSettlement(file, [{ processorRef: 'pr_x', amountCents: 10000, currency: 'CAD', paidAt: '2026-12-01T00:00:00Z', loanId: 'l' }]);
    expect(r.exceptions[0].kind).toBe('amount_mismatch');
  });
});
