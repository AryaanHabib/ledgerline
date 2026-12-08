import { readFileSync } from 'fs';
import path from 'path';
import request from 'supertest';
import { Redis } from 'ioredis';
import type { ChannelModel, ConfirmChannel } from 'amqplib';
import { closePool, getPool, migrate } from '../../src/db';
import { createApp } from '../../src/api/app';
import { RulesProvider, TriageProvider } from '../../src/ai/triage';
import { accountBalance, loanAccount, trialBalance } from '../../src/ledger';
import { createLoan, signBody, postRepayment } from '../../src/repayments';
import { QUEUES, assertTopology, connect, publishConfirmed, ROUTES } from '../../src/queue';
import { relayBatch } from '../../src/outbox/relay';
import { startWorker } from '../../src/worker/worker';
import { reconcileFile, triageRun, ReconInProgressError } from '../../src/recon/run';

/**
 * End-to-end against real Postgres, Redis and RabbitMQ:
 * webhook -> outbox -> relay -> RabbitMQ -> worker -> ledger -> reconciliation -> AI proposal -> human approval.
 */

const SECRET = 'test-secret';
const fixtures = path.join(__dirname, '../../fixtures');
const webhooks = JSON.parse(readFileSync(path.join(fixtures, 'webhooks.json'), 'utf8'));
const settlement = readFileSync(path.join(fixtures, 'settlement-2026-12-04.csv'), 'utf8');

let redis: Redis;
let conn: ChannelModel;
let ch: ConfirmChannel;
let app: ReturnType<typeof createApp>;

async function resetDb() {
  // Safety: these tests TRUNCATE every table. Never run them against anything but a *_test database.
  const { rows } = await getPool().query(`SELECT current_database() AS db`);
  if (!String(rows[0].db).endsWith('_test')) throw new Error(`Refusing to truncate non-test database "${rows[0].db}"`);
  await getPool().query(
    `TRUNCATE recon_exceptions, recon_runs, ledger_entries, journals, outbox, repayments, loans RESTART IDENTITY CASCADE`,
  );
}

async function sendWebhook(event: unknown, secret = SECRET) {
  const body = JSON.stringify(event);
  return request(app)
    .post('/webhooks/processor')
    .set('content-type', 'application/json')
    .set('x-signature', signBody(body, secret))
    .send(body);
}

/** Relays the outbox and waits until the worker has posted `count` repayments. */
async function drainToLedger(count: number) {
  while ((await relayBatch(ch)) > 0);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM repayments WHERE status = 'posted'`);
    if (rows[0].n >= count) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for the worker');
}

beforeAll(async () => {
  await migrate();
  redis = new Redis(process.env.REDIS_URL!);
  conn = await connect();
  ch = await conn.createConfirmChannel();
  await assertTopology(ch);
  for (const q of Object.values(QUEUES)) await ch.purgeQueue(q);
  await startWorker(ch);
  app = createApp({ redis, triage: new RulesProvider() });
});

afterAll(async () => {
  await conn.close();
  await redis.quit();
  await closePool();
});

beforeEach(async () => {
  await resetDb();
  await redis.flushdb();
  await createLoan('loan_001', 'Test A', 150_000);
  await createLoan('loan_002', 'Test B', 80_000);
  await createLoan('loan_003', 'Test C', 250_000);
});

describe('ingest: webhook -> outbox -> RabbitMQ -> ledger', () => {
  it('posts a repayment exactly once even when the processor retries the webhook', async () => {
    const first = await sendWebhook(webhooks[0]);
    const retry = await sendWebhook(webhooks[0]);
    expect(first.status).toBe(202);
    expect(first.body.status).toBe('accepted');
    expect(retry.status).toBe(202);
    expect(retry.body.status).toBe('duplicate');

    await drainToLedger(1);
    expect(await accountBalance(loanAccount('loan_001'))).toBe(150_000 - 25_000);
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM journals WHERE kind = 'repayment'`);
    expect(rows[0].n).toBe(1);
  });

  it('survives concurrent duplicate deliveries', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(webhooks[1])));
    expect(results.filter((r) => r.body.status === 'accepted')).toHaveLength(1);
    expect(results.filter((r) => r.body.status === 'duplicate')).toHaveLength(9);
  });

  it('tolerates the relay publishing the same outbox row twice (at-least-once delivery)', async () => {
    await sendWebhook(webhooks[2]);
    await drainToLedger(1);
    // Simulate a relay crash after publish but before marking the row: the message arrives again.
    const { rows } = await getPool().query(`SELECT id FROM repayments LIMIT 1`);
    await publishConfirmed(ch, ROUTES.received, { repaymentId: rows[0].id });
    await new Promise((r) => setTimeout(r, 500));
    expect(await postRepayment(rows[0].id)).toBe('already_posted');
    expect(await accountBalance(loanAccount('loan_003'))).toBe(250_000 - 50_000);
  });

  it('rejects bad signatures, malformed events and unknown loans without storing anything', async () => {
    expect((await sendWebhook(webhooks[0], 'wrong-secret')).status).toBe(401);
    expect((await sendWebhook({ ...webhooks[0], data: { ...webhooks[0].data, amount_cents: -5 } })).status).toBe(400);
    expect((await sendWebhook({ ...webhooks[0], data: { ...webhooks[0].data, loan_id: 'nope' } })).status).toBe(422);
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM repayments`);
    expect(rows[0].n).toBe(0);
  });

  it('sends a poison message to the dead-letter queue instead of blocking the queue', async () => {
    await publishConfirmed(ch, ROUTES.received, { repaymentId: 'not-a-number' });
    const deadline = Date.now() + 5000;
    let dead = 0;
    while (Date.now() < deadline && dead === 0) {
      dead = (await ch.checkQueue(QUEUES.dlq)).messageCount;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(dead).toBeGreaterThan(0);
    await ch.purgeQueue(QUEUES.dlq);
  });

  it('marks a loan paid off when its balance reaches zero', async () => {
    await sendWebhook({ event_id: 'evt_full', type: 'repayment.succeeded', data: { processor_ref: 'pr_full', loan_id: 'loan_002', amount_cents: 80_000, currency: 'CAD', paid_at: '2026-12-01T00:00:00Z' } });
    await drainToLedger(1);
    const { rows } = await getPool().query(`SELECT status FROM loans WHERE id = 'loan_002'`);
    expect(rows[0].status).toBe('paid_off');
  });
});

describe('reconciliation -> AI proposal -> human approval', () => {
  beforeEach(async () => {
    for (const e of webhooks) await sendWebhook(e);
    await drainToLedger(webhooks.length);
  });

  it('finds every kind of exception in the demo settlement file', async () => {
    const res = await request(app).post('/recon/runs?file_name=s.csv').set('content-type', 'text/csv').send(settlement);
    expect(res.status).toBe(201);
    expect(res.body.matched).toBe(2);
    expect(res.body.exceptions).toBe(6);

    const { rows } = await getPool().query(`SELECT processor_ref, kind, ai_category, status FROM recon_exceptions ORDER BY processor_ref`);
    const byRef = Object.fromEntries(rows.map((r) => [r.processor_ref, r]));
    expect(byRef.pr_1003).toMatchObject({ kind: 'amount_mismatch', ai_category: 'processor_fee', status: 'proposed' });
    expect(byRef.pr_1004).toMatchObject({ kind: 'amount_mismatch', ai_category: 'unexplained' });
    expect(byRef.pr_1005).toMatchObject({ kind: 'duplicate_in_file', ai_category: 'duplicate_settlement' });
    expect(byRef.pr_9999).toMatchObject({ kind: 'missing_in_ledger', ai_category: 'missing_webhook' });
    expect(byRef.pr_1006).toMatchObject({ kind: 'missing_in_file', ai_category: 'timing_difference' });
    expect(byRef.pr_1007).toMatchObject({ kind: 'missing_in_file', ai_category: 'unexplained' });
  });

  it('never moves money until a human approves, then posts the server-computed fee once', async () => {
    await request(app).post('/recon/runs?file_name=s.csv').set('content-type', 'text/csv').send(settlement);
    const before = await accountBalance('processor_fees');
    expect(before).toBe(0); // proposals alone posted nothing

    const { rows } = await getPool().query(`SELECT id FROM recon_exceptions WHERE processor_ref = 'pr_1003'`);
    const approve = await request(app).post(`/recon/exceptions/${rows[0].id}/approve`).send({ reviewer: 'analyst@test' });
    expect(approve.status).toBe(200);
    expect(await accountBalance('processor_fees')).toBe(1480);

    const again = await request(app).post(`/recon/exceptions/${rows[0].id}/approve`).send({ reviewer: 'analyst@test' });
    expect(again.status).toBe(409);
    expect(await accountBalance('processor_fees')).toBe(1480);
  });

  it('lets two reviewers race to approve without double posting', async () => {
    await request(app).post('/recon/runs?file_name=s.csv').set('content-type', 'text/csv').send(settlement);
    const { rows } = await getPool().query(`SELECT id FROM recon_exceptions WHERE processor_ref = 'pr_9999'`);
    const results = await Promise.all([
      request(app).post(`/recon/exceptions/${rows[0].id}/approve`).send({ reviewer: 'a' }),
      request(app).post(`/recon/exceptions/${rows[0].id}/approve`).send({ reviewer: 'b' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await accountBalance('suspense')).toBe(-6000); // credit balance: money we owe an explanation for
  });

  it('lets a reviewer override the AI, but only with an action allowed for that kind', async () => {
    await request(app).post('/recon/runs?file_name=s.csv').set('content-type', 'text/csv').send(settlement);
    const { rows } = await getPool().query(`SELECT id FROM recon_exceptions WHERE processor_ref = 'pr_1003'`);
    const bad = await request(app).post(`/recon/exceptions/${rows[0].id}/approve`).send({ reviewer: 'a', override_action: { type: 'move_to_suspense' } });
    expect(bad.status).toBe(400);
    const ok = await request(app).post(`/recon/exceptions/${rows[0].id}/approve`).send({ reviewer: 'a', override_action: { type: 'escalate', reason: 'Fee looks wrong for this merchant tier' } });
    expect(ok.status).toBe(200);
    expect(await accountBalance('processor_fees')).toBe(0);
  });

  it('stops a reviewer from "waiting" on a repayment that is weeks overdue', async () => {
    await request(app).post('/recon/runs?file_name=s.csv').set('content-type', 'text/csv').send(settlement);
    const { rows } = await getPool().query(`SELECT id, details FROM recon_exceptions WHERE processor_ref = 'pr_1007'`);
    expect(rows[0].details.facts).toMatchObject({ daysUnsettled: 14.6, withinSettlementLag: false });
    const res = await request(app).post(`/recon/exceptions/${rows[0].id}/approve`).send({ reviewer: 'a', override_action: { type: 'wait_for_next_settlement' } });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/settlement lag/);
  });

  it('requires a note to reject', async () => {
    await request(app).post('/recon/runs?file_name=s.csv').set('content-type', 'text/csv').send(settlement);
    const { rows } = await getPool().query(`SELECT id FROM recon_exceptions LIMIT 1`);
    expect((await request(app).post(`/recon/exceptions/${rows[0].id}/reject`).send({ reviewer: 'a' })).status).toBe(400);
    expect((await request(app).post(`/recon/exceptions/${rows[0].id}/reject`).send({ reviewer: 'a', note: 'Partner confirmed it is correct' })).status).toBe(200);
  });

  it('refuses to reconcile the same file twice', async () => {
    await request(app).post('/recon/runs?file_name=s.csv').set('content-type', 'text/csv').send(settlement);
    const again = await request(app).post('/recon/runs?file_name=s-copy.csv').set('content-type', 'text/csv').send(settlement);
    expect(again.status).toBe(409);
  });

  it('allows only one reconciliation at a time (Redis lock)', async () => {
    await redis.set('ledgerline:recon:lock', 'someone-else', 'PX', 5000);
    await expect(reconcileFile(redis, 's.csv', settlement)).rejects.toBeInstanceOf(ReconInProgressError);
  });

  it('does not report an already-settled repayment as missing in the next file', async () => {
    await reconcileFile(redis, 'day1.csv', settlement);
    const day2 = 'processor_ref,settled_amount,currency,settled_at,description\npr_1006,300.00,CAD,2026-12-05,REPAYMENT\n';
    const summary = await reconcileFile(redis, 'day2.csv', day2);
    expect(summary.matched).toBe(1);
    const { rows } = await getPool().query(`SELECT processor_ref FROM recon_exceptions WHERE run_id = $1`, [summary.runId]);
    // pr_1001..1005 were settled in day 1 and must not reappear. Only the still-unsettled pr_1007 does.
    expect(rows.map((r) => r.processor_ref)).toEqual(['pr_1007']);
  });

  it('leaves an exception open for a human when the AI returns something the guardrails refuse', async () => {
    const rogue: TriageProvider = {
      name: 'rogue',
      propose: async () => ({ category: 'processor_fee', explanation: 'just book it as a fee', action: { type: 'book_processor_fee' }, confidence: 0.99 }),
    };
    const { runId } = await reconcileFile(redis, 's.csv', settlement);
    const result = await triageRun(runId, rogue);
    // Only pr_1003 has fee evidence (gap = standard fee). pr_1004's $3.45 gap has none, and the
    // other 4 kinds don't allow fee booking at all, so 5 stay open for a human.
    expect(result).toEqual({ proposed: 1, leftOpen: 5 });
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM recon_exceptions WHERE status = 'open' AND decision_note LIKE 'AI triage failed%'`);
    expect(rows[0].n).toBe(5);
  });

  it('keeps the whole ledger balanced after everything', async () => {
    await request(app).post('/recon/runs?file_name=s.csv').set('content-type', 'text/csv').send(settlement);
    const { rows } = await getPool().query(`SELECT id FROM recon_exceptions WHERE status = 'proposed'`);
    for (const r of rows) await request(app).post(`/recon/exceptions/${r.id}/approve`).send({ reviewer: 'a' });
    const tb = await trialBalance();
    expect(tb.debits).toBe(tb.credits);
    const health = await request(app).get('/healthz');
    expect(health.body.ledgerBalanced).toBe(true);
  });
});
