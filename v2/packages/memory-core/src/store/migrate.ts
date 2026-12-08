// Forward-only SQLite schema migration runner (Plan 3.1, R13).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqliteDatabase } from './driver.ts';

const MIGRATIONS = [
  { version: 1, filename: '0001_initial.sql' },
  { version: 2, filename: '0002_fts_and_indexes.sql' },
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
  for (const m of MIGRATIONS) {
    if (m.version <= version) continue;
    if (maxVersion !== undefined && m.version > maxVersion) break;
    const sql = readFileSync(join(MIGRATIONS_DIR, m.filename), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_version(version, applied_at) VALUES (?, ?)', 'record_sv').run(
        m.version,
        Date.now(),
      );
    })();
    version = m.version;
  }
  return version;
}
