import pino from 'pino';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/** Structured JSON logs. Never log full payloads: they can contain borrower PII. */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: ['borrower_name', '*.borrower_name', 'headers.authorization'],
});

export const registry = new Registry();
if (process.env.NODE_ENV !== 'test') collectDefaultMetrics({ register: registry });

export const metrics = {
  webhooks: new Counter({
    name: 'ledgerline_webhooks_total',
    help: 'Processor webhooks by outcome',
    labelNames: ['outcome'] as const, // accepted | duplicate | bad_signature | invalid | rate_limited
    registers: [registry],
  }),
  repaymentsPosted: new Counter({
    name: 'ledgerline_repayments_posted_total',
    help: 'Repayments posted to the ledger',
    registers: [registry],
  }),
  workerFailures: new Counter({
    name: 'ledgerline_worker_failures_total',
    help: 'Worker failures by destination',
    labelNames: ['destination'] as const, // retry | dead_letter
    registers: [registry],
  }),
  reconExceptions: new Counter({
    name: 'ledgerline_recon_exceptions_total',
    help: 'Reconciliation exceptions by kind',
    labelNames: ['kind'] as const,
    registers: [registry],
  }),
  triageLatency: new Histogram({
    name: 'ledgerline_triage_seconds',
    help: 'Time to produce an AI triage proposal',
    labelNames: ['provider'] as const,
    buckets: [0.01, 0.1, 0.5, 1, 2, 5, 10],
    registers: [registry],
  }),
};
