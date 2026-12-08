import { assertTopology, connect } from '../queue';
import { startWorker } from './worker';
import { closePool } from '../db';
import { logger } from '../observability';

async function main() {
  const conn = await connect();
  const ch = await conn.createConfirmChannel();
  await assertTopology(ch);
  const tag = await startWorker(ch);
  logger.info('ledger worker started');

  const shutdown = async () => {
    // Stop taking new messages, let in-flight ones finish, then close.
    await ch.cancel(tag);
    await new Promise((r) => setTimeout(r, 1000));
    await conn.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.fatal({ err }, 'worker crashed');
  process.exit(1);
});
