// Forward-only SQLite schema migration runner (Plan 3.1, R13).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqliteDatabase } from './driver.ts';

const MIGRATION_FILES = [
  '0001_initial.sql',
  '0002_fts_and_indexes.sql',
  '0003_aliases_and_originals.sql',
] as const;
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export function runMigrations(db: SqliteDatabase, maxVersion?: number): number {
  const has = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'",
      'check_sv',
    )
    .get();
  let version = has
    ? Number(
        db
          .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_version', 'read_sv')
          .get<{ v: number }>()?.v ?? 0,
      )
    : 0;
  for (let idx = 0; idx < MIGRATION_FILES.length; idx += 1) {
    const nextVersion = idx + 1;
    if (nextVersion <= version) continue;
    if (maxVersion !== undefined && nextVersion > maxVersion) break;
    const sql = readFileSync(join(MIGRATIONS_DIR, MIGRATION_FILES[idx]!), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_version(version, applied_at) VALUES (?, ?)', 'record_sv').run(
        nextVersion,
        Date.now(),
      );
    })();
    version = nextVersion;
  }
  return version;
}
