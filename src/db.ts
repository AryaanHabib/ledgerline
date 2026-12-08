import { Pool, PoolClient } from 'pg';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { config } from './config';

// BIGINT comes back from pg as a string by default (it can exceed JS's safe integer range).
// Cents for a consumer lender stay far below 2^53, so we parse to number and assert that.
import { types } from 'pg';
types.setTypeParser(20, (v: string) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`BIGINT ${v} exceeds safe integer range`);
  return n;
});

let pool: Pool | undefined;

export function getPool(url = config.databaseUrl): Pool {
  if (!pool) pool = new Pool({ connectionString: url, max: 10 });
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

/**
 * Runs fn inside a single transaction. Commits on success, rolls back on any error,
 * and always releases the client back to the pool.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate(): Promise<void> {
  const dir = path.join(__dirname, '..', 'db', 'migrations');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await getPool().query(readFileSync(path.join(dir, file), 'utf8'));
  }
}
