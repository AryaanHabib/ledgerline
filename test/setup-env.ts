import { existsSync, readFileSync } from 'fs';
import { parse } from 'dotenv';

/**
 * Integration tests run against a SEPARATE database, Redis db and RabbitMQ namespace, derived
 * from your dev settings so custom ports (e.g. Postgres on 5433) just work:
 *   DATABASE_URL .../ledgerline  ->  .../ledgerline_test
 *   REDIS_URL    redis://host:port  ->  redis://host:port/1
 * Override with TEST_DATABASE_URL / TEST_REDIS_URL. The tests also refuse to run unless the
 * database name ends in "_test", because they TRUNCATE every table.
 */
const fileVars = existsSync('.env') ? parse(readFileSync('.env')) : {};
const pick = (key: string, fallback: string) => process.env[key] || fileVars[key] || fallback;

function testDbUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const u = new URL(pick('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/ledgerline'));
  u.pathname = `${u.pathname.replace(/^\//, '').replace(/_test$/, '') || 'ledgerline'}_test`;
  return u.toString();
}

function testRedisUrl(): string {
  if (process.env.TEST_REDIS_URL) return process.env.TEST_REDIS_URL;
  const u = new URL(pick('REDIS_URL', 'redis://localhost:6379'));
  u.pathname = '/1';
  return u.toString();
}

process.env.LEDGERLINE_SKIP_DOTENV = '1'; // config.ts must not re-apply .env on top of these
process.env.DATABASE_URL = testDbUrl();
process.env.REDIS_URL = testRedisUrl();
process.env.AMQP_URL = pick('AMQP_URL', 'amqp://guest:guest@localhost:5672');
process.env.AMQP_NAMESPACE = 'ledgerline-test';
process.env.WEBHOOK_SECRET = 'test-secret';
process.env.RETRY_DELAY_MS = '200';
process.env.MAX_DELIVERY_ATTEMPTS = '3';
process.env.LLM_PROVIDER = 'rules';
delete process.env.OPENAI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
