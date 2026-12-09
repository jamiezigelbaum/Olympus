// Forward-only SQLite schema migration runner (Plan 3.1, R13).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRONG_IDENTITY_KINDS } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';

const MIGRATION_FILES = [
  '0001_initial.sql',
  '0002_fts_and_indexes.sql',
  '0003_aliases_and_originals.sql',
  '0004_active_index_and_people_keys.sql',
  '0005_mixed_unit_chunks.sql',
  '0006_vectors_rechunk_owner.sql',
  '0007_body_chars.sql',
] as const;
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

const STRONG_KINDS_SQL = STRONG_IDENTITY_KINDS.map((k) => `'${k.replace(/'/g, "''")}'`).join(', ');

export function readSchemaVersion(db: SqliteDatabase): number {
  const has = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'",
      'check_sv',
    )
    .get();
  if (!has) return 0;
  return Number(
    db
      .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_version', 'read_sv')
      .get<{ v: number }>()?.v ?? 0,
  );
}

const SCHEMA_CACHE = new WeakMap<SqliteDatabase, Set<string>>();

function cachedSchemaCheck(db: SqliteDatabase, key: string, check: () => boolean): boolean {
  let seen = SCHEMA_CACHE.get(db);
  if (seen?.has(key)) return true;
  if (!check()) return false;
  if (!seen) {
    seen = new Set();
    SCHEMA_CACHE.set(db, seen);
  }
  seen.add(key);
  return true;
}

export function hasTable(db: SqliteDatabase, table: string): boolean {
  return cachedSchemaCheck(
    db,
    `t:${table}`,
    () =>
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", 'check_tbl')
        .get(table) !== undefined,
  );
}

export function hasItemColumn(db: SqliteDatabase, column: string): boolean {
  return cachedSchemaCheck(
    db,
    `c:${column}`,
    () =>
      db
        .prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = ?", 'check_item_col')
        .get(column) !== undefined,
  );
}

export function runMigrations(db: SqliteDatabase, maxVersion?: number): number {
  let version = readSchemaVersion(db);
  for (let idx = 0; idx < MIGRATION_FILES.length; idx += 1) {
    const nextVersion = idx + 1;
    if (nextVersion <= version) continue;
    if (maxVersion !== undefined && nextVersion > maxVersion) break;
    const rawSql = readFileSync(join(MIGRATIONS_DIR, MIGRATION_FILES[idx]!), 'utf8');
    const needsFkOff = rawSql.includes('__STRONG_IDENTITY_KINDS__');
    const sql = needsFkOff
      ? rawSql.replaceAll('__STRONG_IDENTITY_KINDS__', STRONG_KINDS_SQL)
      : rawSql;
    if (needsFkOff) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(sql);
        db.prepare(
          'INSERT INTO schema_version(version, applied_at) VALUES (?, ?)',
          'record_sv',
        ).run(nextVersion, Date.now());
      })();
    } finally {
      if (needsFkOff) db.pragma('foreign_keys = ON');
    }
    version = nextVersion;
  }
  return version;
}
