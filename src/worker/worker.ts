import { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { z } from 'zod';
import { config } from '../config';
import { QUEUES, ROUTES, publishConfirmed } from '../queue';
import { postRepayment } from '../repayments';
import { logger, metrics } from '../observability';

const Message = z.object({ repaymentId: z.number().int().positive() });

/**
 * Handles one message. Order matters for safety:
 *  1. Do the work (an idempotent DB transaction).
 *  2. Only then ack, so a crash mid-way means the message is redelivered, not lost.
 *  3. On failure, publish a copy to the retry queue (with attempt + 1) and ack the original.
 *     After maxDeliveryAttempts, publish to the dead-letter queue instead.
 * Malformed messages can never succeed, so they go straight to the DLQ.
 */
export async function handleMessage(ch: ConfirmChannel, msg: ConsumeMessage): Promise<void> {
  const attempt = Number(msg.properties.headers?.['x-attempt'] ?? 1);
  let body: unknown;
  try {
    body = JSON.parse(msg.content.toString());
  } catch {
    body = null;
  }
  const parsed = Message.safeParse(body);
  if (!parsed.success) {
    await publishConfirmed(ch, ROUTES.dead, body ?? msg.content.toString(), { 'x-error': 'malformed message' });
    metrics.workerFailures.inc({ destination: 'dead_letter' });
    ch.ack(msg);
    return;
  }

  try {
    const result = await postRepayment(parsed.data.repaymentId);
    if (result === 'posted') metrics.repaymentsPosted.inc();
    logger.info({ repaymentId: parsed.data.repaymentId, result, attempt }, 'processed repayment');
    ch.ack(msg);
  } catch (err) {
    const dead = attempt >= config.maxDeliveryAttempts;
    const route = dead ? ROUTES.dead : ROUTES.retry;
    await publishConfirmed(ch, route, parsed.data, {
      'x-attempt': attempt + 1,
      'x-error': err instanceof Error ? err.message.slice(0, 500) : String(err),
    });
    metrics.workerFailures.inc({ destination: dead ? 'dead_letter' : 'retry' });
    logger.warn({ repaymentId: parsed.data.repaymentId, attempt, dead, err }, 'repayment posting failed');
    ch.ack(msg);
  }
}

export async function startWorker(ch: ConfirmChannel, prefetch = 10): Promise<string> {
  await ch.prefetch(prefetch);
  const { consumerTag } = await ch.consume(QUEUES.main, (msg) => {
    if (!msg) return;
    handleMessage(ch, msg).catch((err) => {
      // Publishing to retry/DLQ itself failed (broker down). Requeue so nothing is lost.
      logger.error({ err }, 'could not route failed message; requeueing');
      ch.nack(msg, false, true);
    });
  });
  return consumerTag;
}
