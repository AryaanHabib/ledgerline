/**
 * Unit tests need nothing running. Integration tests need Postgres, Redis and RabbitMQ
 * (docker compose up -d). Tests are transpiled with SWC; type checking is a separate step
 * (npm run typecheck) so tests stay fast.
 */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/**/*.test.ts'],
  transform: { '^.+\\.ts$': ['@swc/jest', { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' }, module: { type: 'commonjs' } }] },
  setupFiles: ['<rootDir>/test/setup-env.ts'],
  testTimeout: 20000,
};
