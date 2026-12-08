import { closePool, getPool } from '../src/db';
import { createLoan } from '../src/repayments';

/** Three demo loans. Safe to re-run: existing loans are skipped. */
const LOANS: [string, string, number][] = [
  ['loan_001', 'Demo Borrower A', 150_000],
  ['loan_002', 'Demo Borrower B', 80_000],
  ['loan_003', 'Demo Borrower C', 250_000],
];

async function main() {
  for (const [id, name, principal] of LOANS) {
    const exists = await getPool().query('SELECT 1 FROM loans WHERE id = $1', [id]);
    if (exists.rowCount) continue;
    await createLoan(id, name, principal);
    console.log(`created ${id} for ${principal} cents`);
  }
}

main().finally(closePool);
