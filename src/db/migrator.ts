import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, type Kysely } from 'kysely';
import { Migrator, type Migration } from 'kysely/migration';

/** SQL migrations live next to this file as `<name>.sql` (shipped to dist/ by the build). */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Splits a SQL script into statements. Migration files must not put ';' inside strings or comments. */
export function splitStatements(script: string): string[] {
  return script
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Migration files are portable SQL shared by every supported dialect. */
export function sqlMigrations(dir = MIGRATIONS_DIR): Record<string, Migration> {
  const migrations: Record<string, Migration> = {};
  for (const file of readdirSync(dir).sort()) {
    const name = /^(\d{4}_[a-z0-9_]+)\.sql$/.exec(file)?.[1];
    if (!name) continue;
    const statements = splitStatements(readFileSync(join(dir, file), 'utf8'));
    migrations[name] = {
      async up(db: Kysely<any>) {
        for (const statement of statements) await sql.raw(statement).execute(db);
      },
    };
  }
  return migrations;
}

/**
 * Whether the schema of `db` is up to date: it has had the newest migration this code comes
 * with. What a process that doesn't migrate goes by before it reads or writes anything (the job
 * runner, src/jobs.ts), as the compactor does. False too for a database that has had no
 * migration at all.
 */
export async function schemaReady(db: Kysely<any>): Promise<boolean> {
  const newest = Object.keys(sqlMigrations()).at(-1);
  if (newest === undefined) return true;
  try {
    return (await sql`select name from kysely_migration where name = ${newest}`.execute(db)).rows.length > 0;
  } catch {
    // No table of migrations: none was run.
    return false;
  }
}

/**
 * Brings the schema of `db` up to date: runs the migrations it hasn't had yet (see
 * `sqlMigrations`), in the order of their names, and none if it has had them all. Throws if they
 * can't be run, naming the migration that failed if one did.
 */
export async function migrateToLatest(db: Kysely<any>): Promise<void> {
  const { error, results } = await new Migrator({ db, provider: { getMigrations: async () => sqlMigrations() } }).migrateToLatest();
  const failed = results?.find((r) => r.status === 'Error');
  if (error || failed) {
    throw new Error(`Migration failed${failed ? ` at ${failed.migrationName}` : ''}: ${String(error)}`);
  }
}
