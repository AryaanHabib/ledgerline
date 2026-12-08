import { Redis } from 'ioredis';
import { config } from '../config';
import { createApp } from './app';
import { defaultProvider } from '../ai/triage';
import { logger } from '../observability';

const redis = new Redis(config.redisUrl);
const triage = defaultProvider();
const app = createApp({ redis, triage });

app.listen(config.port, () => {
  logger.info({ port: config.port, triage: triage.name }, 'ledgerline api listening');
});
