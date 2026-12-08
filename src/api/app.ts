import express, { NextFunction, Request, Response } from 'express';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { config } from '../config';
import { getPool } from '../db';
import { accountBalance, loanAccount, trialBalance } from '../ledger';
import { RepaymentEvent, recordRepayment, verifySignature } from '../repayments';
import { AlreadyReconciledError, ReconInProgressError, reconcileFile, triageRun } from '../recon/run';
import { SettlementFileError } from '../recon/match';
import { TriageProvider } from '../ai/triage';
import { Action } from '../ai/schema';
import { DecisionError, approveException, rejectException } from '../decisions';
import { logger, metrics, registry } from '../observability';

/**
 * Fixed-window rate limit per client in Redis: INCR a counter keyed by (client, minute)
 * and let it expire. Cheap, shared across API instances, and good enough to stop a
 * misbehaving sender from flooding the webhook endpoint.
 */
async function overRateLimit(redis: Redis, client: string, limitPerMinute: number): Promise<boolean> {
  const key = `ledgerline:rl:${client}:${Math.floor(Date.now() / 60_000)}`;
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 70);
  return count > limitPerMinute;
}

export function createApp(deps: { redis: Redis; triage: TriageProvider; webhookRateLimit?: number }) {
  const app = express();
  const db = getPool();

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', process.env.DASHBOARD_ORIGIN ?? 'http://localhost:3000');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  /* ---------- Health and metrics ---------- */

  app.get('/healthz', async (_req, res) => {
    await db.query('SELECT 1');
    await deps.redis.ping();
    const tb = await trialBalance();
    res.json({ ok: true, ledgerBalanced: tb.debits === tb.credits });
  });

  app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', registry.contentType);
    res.send(await registry.metrics());
  });

  /* ---------- Processor webhook ---------- */

  // Raw body is required: the signature covers the exact bytes the processor sent.
  app.post('/webhooks/processor', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
    const clientKey = req.ip ?? 'unknown';
    if (await overRateLimit(deps.redis, clientKey, deps.webhookRateLimit ?? 600)) {
      metrics.webhooks.inc({ outcome: 'rate_limited' });
      return res.status(429).json({ error: 'rate limited' });
    }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifySignature(raw, req.header('x-signature'), config.webhookSecret)) {
      metrics.webhooks.inc({ outcome: 'bad_signature' });
      return res.status(401).json({ error: 'invalid signature' });
    }
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      metrics.webhooks.inc({ outcome: 'invalid' });
      return res.status(400).json({ error: 'body is not JSON' });
    }
    const event = RepaymentEvent.safeParse(json);
    if (!event.success) {
      metrics.webhooks.inc({ outcome: 'invalid' });
      return res.status(400).json({ error: 'invalid event', issues: event.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    }

    const result = await recordRepayment(event.data);
    if (result.status === 'unknown_loan') {
      metrics.webhooks.inc({ outcome: 'invalid' });
      // 422, not 5xx: retrying won't help, so the processor should stop retrying.
      return res.status(422).json({ error: `unknown loan ${event.data.data.loan_id}` });
    }
    metrics.webhooks.inc({ outcome: result.status });
    // 202: stored and queued for posting. Duplicates also get 2xx so the processor stops retrying.
    return res.status(202).json(result);
  });

  app.use(express.json({ limit: '1mb' }));

  /* ---------- Loans ---------- */

  app.get('/loans', async (_req, res) => {
    const { rows } = await db.query(
      `SELECT l.id, l.principal_cents, l.currency, l.status,
              COALESCE(SUM(e.debit_cents) - SUM(e.credit_cents), 0)::bigint AS balance_cents
       FROM loans l LEFT JOIN ledger_entries e ON e.account = 'loan_receivable:' || l.id
       GROUP BY l.id ORDER BY l.id`,
    );
    res.json(rows);
  });

  app.get('/loans/:id', async (req, res) => {
    const { rows } = await db.query(`SELECT id, principal_cents, currency, status FROM loans WHERE id = $1`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'loan not found' });
    const repayments = await db.query(
      `SELECT id, processor_ref, amount_cents, paid_at, status, reconciled_run_id FROM repayments WHERE loan_id = $1 ORDER BY paid_at`,
      [req.params.id],
    );
    res.json({ ...rows[0], balance_cents: await accountBalance(loanAccount(req.params.id)), repayments: repayments.rows });
  });

  app.get('/accounts/:account/balance', async (req, res) => {
    res.json({ account: req.params.account, balance_cents: await accountBalance(req.params.account) });
  });

  /* ---------- Reconciliation ---------- */

  // Body is the partner's CSV as text/csv. Reconciles, then asks the AI to triage each exception.
  app.post('/recon/runs', express.text({ type: ['text/csv', 'text/plain'], limit: '5mb' }), async (req, res) => {
    const fileName = z.string().min(1).max(200).safeParse(req.query.file_name);
    if (!fileName.success || typeof req.body !== 'string') {
      return res.status(400).json({ error: 'send the CSV as text/csv with ?file_name=...' });
    }
    try {
      const summary = await reconcileFile(deps.redis, fileName.data, req.body);
      const triage = await triageRun(summary.runId, deps.triage);
      res.status(201).json({ ...summary, triage, provider: deps.triage.name });
    } catch (err) {
      if (err instanceof SettlementFileError) return res.status(400).json({ error: err.message });
      if (err instanceof AlreadyReconciledError) return res.status(409).json({ error: err.message });
      if (err instanceof ReconInProgressError) return res.status(423).json({ error: err.message });
      throw err;
    }
  });

  app.get('/recon/runs', async (_req, res) => {
    const { rows } = await db.query(`SELECT * FROM recon_runs ORDER BY id DESC LIMIT 50`);
    res.json(rows);
  });

  app.get('/recon/exceptions', async (req, res) => {
    const status = z.enum(['open', 'proposed', 'approved', 'rejected']).optional().safeParse(req.query.status);
    if (!status.success) return res.status(400).json({ error: 'bad status filter' });
    const { rows } = await db.query(
      `SELECT * FROM recon_exceptions ${status.data ? 'WHERE status = $1' : ''} ORDER BY id DESC LIMIT 200`,
      status.data ? [status.data] : [],
    );
    res.json(rows);
  });

  const Decision = z.object({
    reviewer: z.string().min(1).max(100),
    note: z.string().max(500).optional(),
    override_action: Action.optional(),
  });

  app.post('/recon/exceptions/:id/approve', async (req, res) => {
    const body = Decision.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'reviewer is required' });
    const result = await approveException(Number(req.params.id), body.data.reviewer, {
      overrideAction: body.data.override_action,
      note: body.data.note,
    });
    res.json(result);
  });

  app.post('/recon/exceptions/:id/reject', async (req, res) => {
    const body = Decision.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'reviewer is required' });
    await rejectException(Number(req.params.id), body.data.reviewer, body.data.note ?? '');
    res.json({ ok: true });
  });

  /* ---------- Errors ---------- */

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof DecisionError) return res.status(err.status).json({ error: err.message });
    logger.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}
