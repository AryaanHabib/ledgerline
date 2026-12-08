import { closePool, migrate } from '../src/db';

migrate()
  .then(() => console.log('migrations applied'))
  .finally(closePool);
