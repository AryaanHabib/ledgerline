import { assertTopology, connect } from '../queue';
import { runRelay } from './relay';
import { closePool } from '../db';
import { logger } from '../observability';

async function main() {
  const conn = await connect();
  const ch = await conn.createConfirmChannel();
  await assertTopology(ch);
  const stop = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => stop.abort());
  logger.info('outbox relay started');
  await runRelay(ch, stop.signal);
  await conn.close();
  await closePool();
}

main().catch((err) => {
  logger.fatal({ err }, 'relay crashed');
  process.exit(1);
});
