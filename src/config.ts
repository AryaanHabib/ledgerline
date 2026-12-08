import { existsSync, readFileSync } from 'fs';
import { parse } from 'dotenv';

/**
 * Configuration loading, made predictable.
 *
 * The bug this fixes: plain `dotenv` never overrides a variable that already exists in the
 * shell. An old OPENAI_API_KEY set in Windows' user environment silently beat the key in .env,
 * so every AI call failed with "credit balance exhausted" while a direct request worked.
 *
 * Rule now: for local development, the project's .env file wins, and if it overrides a
 * different value from the shell we say so (showing only the last 4 characters).
 * Containers and CI don't ship a .env file, so their real environment variables apply unchanged.
 * Set LEDGERLINE_SKIP_DOTENV=1 to ignore .env entirely (the test setup does this).
 */
export const configWarnings: string[] = [];

export function mask(value: string | undefined): string {
  if (!value) return '(not set)';
  return value.length <= 8 ? '****' : `****${value.slice(-4)}`;
}

function loadDotenv(path = process.env.DOTENV_PATH ?? '.env'): void {
  if (process.env.LEDGERLINE_SKIP_DOTENV === '1' || !existsSync(path)) return;
  const fileVars = parse(readFileSync(path));
  for (const [key, value] of Object.entries(fileVars)) {
    if (value === '') continue; // an empty line in .env never erases a real value
    const shell = process.env[key];
    if (shell !== undefined && shell !== value) {
      const secret = /KEY|SECRET|PASSWORD|TOKEN/.test(key);
      configWarnings.push(
        `${key} from .env overrides a different value in your shell environment` +
          (secret ? ` (shell ${mask(shell)}, .env ${mask(value)})` : ''),
      );
    }
    process.env[key] = value;
  }
}
loadDotenv();
for (const w of configWarnings) console.warn(`[config] ${w}`);

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export const config = {
  databaseUrl: required('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/ledgerline'),
  redisUrl: required('REDIS_URL', 'redis://localhost:6379'),
  amqpUrl: required('AMQP_URL', 'amqp://guest:guest@localhost:5672'),
  webhookSecret: required('WEBHOOK_SECRET', 'change-me'),
  port: Number(process.env.PORT ?? 4000),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || undefined,
  claudeModel: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
  openaiApiKey: process.env.OPENAI_API_KEY || undefined,
  /** Set this to a model your OpenAI account can use. */
  openaiModel: process.env.OPENAI_MODEL || 'gpt-5-mini',
  /** Force a triage provider: 'openai' | 'claude' | 'rules'. Unset = pick by which key exists. */
  llmProvider: (process.env.LLM_PROVIDER || undefined) as 'openai' | 'claude' | 'rules' | undefined,
  /** How many times the worker retries a failed message before it goes to the dead-letter queue. */
  maxDeliveryAttempts: Number(process.env.MAX_DELIVERY_ATTEMPTS ?? 5),
};
