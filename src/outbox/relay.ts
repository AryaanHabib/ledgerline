import { ConfirmChannel } from 'amqplib';
import { withTransaction } from '../db';
import { publishConfirmed } from '../queue';
import { logger } from '../observability';

/**
 * Outbox relay: moves unpublished outbox rows onto RabbitMQ.
 *
 * Guarantee: at-least-once delivery.
 *  - A row is marked published only after the broker confirms it stored the message.
 *  - If we crash after the confirm but before the UPDATE commits, the row is published
 *    again on restart. That duplicate is harmless because the worker is idempotent.
 *  - FOR UPDATE SKIP LOCKED lets several relays run side by side without double-sending a batch.
 */
export async function relayBatch(ch: ConfirmChannel, batchSize = 100): Promise<number> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ id: number; topic: string; payload: unknown }>(
      `SELECT id, topic, payload FROM outbox
       WHERE published_at IS NULL
       ORDER BY id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    for (const row of rows) {
      await publishConfirmed(ch, row.topic, row.payload, { 'x-outbox-id': row.id });
      await client.query(`UPDATE outbox SET published_at = now() WHERE id = $1`, [row.id]);
    }
    if (rows.length) logger.info({ count: rows.length }, 'relayed outbox rows');
    return rows.length;
  });
}

/** Polls until stopped. Sleeps only when there was nothing to send. */
export async function runRelay(ch: ConfirmChannel, signal: AbortSignal, idleMs = 500): Promise<void> {
  while (!signal.aborted) {
    try {
      const sent = await relayBatch(ch);
      if (sent === 0) await new Promise((r) => setTimeout(r, idleMs));
    } catch (err) {
      logger.error({ err }, 'relay batch failed; retrying');
      await new Promise((r) => setTimeout(r, idleMs * 4));
    }
  }
}
