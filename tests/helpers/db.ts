import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import * as schema from '~/lib/db/schema';

// `lib/db` takes an existing `__reviewerDb` instead of opening a pool, so importing this file before
// it gives a suite its own in-process Postgres with the real migrations applied.
const db = drizzle(new PGlite(), { schema });
await migrate(db, { migrationsFolder: 'drizzle' });
(globalThis as { __reviewerDb?: unknown }).__reviewerDb = db;
