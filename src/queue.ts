import amqp, { Channel, ConfirmChannel, ChannelModel } from 'amqplib';
import { config } from './config';

/**
 * RabbitMQ topology.
 *
 *   exchange "<ns>" (direct; ns defaults to "ledgerline")
 *     routing key "repayment.received" -> queue "<ns>.repayments.post"        (the worker consumes this)
 *     routing key "repayment.retry"    -> queue "<ns>.repayments.post.retry"  (no consumer; messages wait
 *                                          for RETRY_DELAY_MS, then dead-letter back to "repayment.received")
 *     routing key "repayment.dead"     -> queue "<ns>.repayments.post.dlq"    (poison messages park here for a human)
 *
 * A delayed retry queue means a failing message backs off instead of spinning hot,
 * and the DLQ means one bad message can never block the queue forever.
 */
// Queue arguments (like the retry TTL) are fixed once a queue exists: redeclaring it with
// different arguments makes the broker close the channel. So each environment gets its own
// namespace, and tests never share queues with a dev stack on the same broker.
const NS = process.env.AMQP_NAMESPACE ?? 'ledgerline';
export const EXCHANGE = NS;
export const ROUTES = {
  received: 'repayment.received',
  retry: 'repayment.retry',
  dead: 'repayment.dead',
} as const;
export const QUEUES = {
  main: `${NS}.repayments.post`,
  retry: `${NS}.repayments.post.retry`,
  dlq: `${NS}.repayments.post.dlq`,
} as const;
export const RETRY_DELAY_MS = Number(process.env.RETRY_DELAY_MS ?? 5000);

export async function connect(url = config.amqpUrl): Promise<ChannelModel> {
  return amqp.connect(url);
}

export async function assertTopology(ch: Channel): Promise<void> {
  await ch.assertExchange(EXCHANGE, 'direct', { durable: true });

  await ch.assertQueue(QUEUES.main, { durable: true });
  await ch.bindQueue(QUEUES.main, EXCHANGE, ROUTES.received);

  await ch.assertQueue(QUEUES.retry, {
    durable: true,
    arguments: {
      'x-message-ttl': RETRY_DELAY_MS,
      'x-dead-letter-exchange': EXCHANGE,
      'x-dead-letter-routing-key': ROUTES.received,
    },
  });
  await ch.bindQueue(QUEUES.retry, EXCHANGE, ROUTES.retry);

  await ch.assertQueue(QUEUES.dlq, { durable: true });
  await ch.bindQueue(QUEUES.dlq, EXCHANGE, ROUTES.dead);
}

/** Publish and wait for the broker to confirm it stored the message. */
export function publishConfirmed(
  ch: ConfirmChannel,
  routingKey: string,
  body: unknown,
  headers: Record<string, unknown> = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    ch.publish(
      EXCHANGE,
      routingKey,
      Buffer.from(JSON.stringify(body)),
      { persistent: true, contentType: 'application/json', headers },
      (err) => (err ? reject(err) : resolve()),
    );
  });
}
