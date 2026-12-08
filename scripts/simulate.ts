import { readFileSync } from 'fs';
import { config } from '../src/config';
import { signBody } from '../src/repayments';

/**
 * Plays the payment processor: sends signed repayment webhooks to the API.
 * Sends each event twice on purpose, the way real processors retry, to show that
 * the second copy is acknowledged as a duplicate and never posted again.
 */
const API = process.env.API_URL ?? `http://localhost:${config.port}`;
const events = JSON.parse(readFileSync(process.argv[2] ?? 'fixtures/webhooks.json', 'utf8'));

async function send(event: unknown) {
  const body = JSON.stringify(event);
  const res = await fetch(`${API}/webhooks/processor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': signBody(body, config.webhookSecret) },
    body,
  });
  return `${res.status} ${await res.text()}`;
}

async function main() {
  for (const e of events) {
    console.log(e.event_id, 'first: ', await send(e));
    console.log(e.event_id, 'retry: ', await send(e));
  }
}

main();
