import { config, configWarnings, mask } from '../src/config';
import { defaultProvider } from '../src/ai/triage';

/**
 * Prints the configuration the app will actually use, with secrets masked.
 * Run this first when something "works directly but not in the app".
 */
function host(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || '(default)'}${u.pathname}`;
  } catch {
    return '(unparseable)';
  }
}

const provider = defaultProvider();
console.log(`Postgres         ${host(config.databaseUrl)}`);
console.log(`Redis            ${host(config.redisUrl)}`);
console.log(`RabbitMQ         ${host(config.amqpUrl)}  namespace=${process.env.AMQP_NAMESPACE ?? 'ledgerline'}`);
console.log(`API port         ${config.port}`);
console.log(`Dashboard origin ${process.env.DASHBOARD_ORIGIN ?? 'http://localhost:3000'}`);
console.log(`Triage provider  ${provider.name}`);
console.log(`OPENAI_API_KEY   ${mask(config.openaiApiKey)}`);
console.log(`ANTHROPIC_API_KEY ${mask(config.anthropicApiKey)}`);
console.log(configWarnings.length ? `\nWarnings:\n  ${configWarnings.join('\n  ')}` : '\nNo configuration conflicts.');
