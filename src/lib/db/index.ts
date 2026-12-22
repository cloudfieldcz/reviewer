import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { env } from '../env';
import * as schema from './schema';

function migrationsFolder(): string {
  // Repo: <root>/drizzle. Docker image: /app/drizzle (dist/server/... → ../../drizzle).
  const candidates = [
    process.env.MIGRATIONS_PATH,
    resolve(process.cwd(), 'drizzle'),
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../drizzle'),
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../../drizzle'),
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

async function openDb() {
  const connectionString = env('DATABASE_URL').trim();
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 10_000 });
  // Without a listener, a connection dropped while idle (a Postgres restart) kills the process.
  pool.on('error', (e) => console.error('[db] idle connection lost:', e.message));
  const db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: migrationsFolder() });
  return db;
}

type Database = Awaited<ReturnType<typeof openDb>>;

/**
 * A failed import stays failed for the life of the process, so a server that started before
 * Postgres would answer 500 forever. Exiting lets the container restart policy try again.
 */
async function openDbOrExit(): Promise<Database> {
  try {
    return await openDb();
  } catch (e) {
    console.error('[db] cannot open the database:', e);
    process.exit(1);
  }
}

// One pool per process; guarded against HMR re-evaluation in dev. Tests put their own database here.
const g = globalThis as unknown as { __reviewerDb?: Database };
export const db = (g.__reviewerDb ??= await openDbOrExit());

export { schema };
export type Db = typeof db;
