import { readFileSync } from 'fs';
import path from 'path';
import { config } from '../src/config';

/** Uploads a settlement CSV to the API, which reconciles it and runs AI triage. */
const API = process.env.API_URL ?? `http://localhost:${config.port}`;
const file = process.argv[2] ?? 'fixtures/settlement-2026-12-04.csv';

async function main() {
  const res = await fetch(`${API}/recon/runs?file_name=${encodeURIComponent(path.basename(file))}`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv' },
    body: readFileSync(file, 'utf8'),
  });
  console.log(res.status, JSON.stringify(await res.json(), null, 2));
}

main();
