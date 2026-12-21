// Forward-only SQLite schema migration runner.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRONG_IDENTITY_KINDS } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { IDENTITY_NAME_SOURCE_RANK_SQL } from './helpers.ts';

const MIGRATION_FILES = [
  '0001_schema.sql',
  '0002_chunks_last_item_index.sql',
  '0003_read_perf_indexes.sql',
  '0004_fix_embed_trigger_join.sql',
  '0005_folder_subtree_and_authored_sort.sql',
  '0006_chunk_vec_bin_blocks.sql',
  '0007_coverage_stats_indexes.sql',
  '0008_ingestion_reconcile.sql',
  '0009_item_delete_fk_indexes.sql',
  '0010_conversation_participants.sql',
  '0011_participant_joined_at.sql',
  '0012_judge_scheduling_indexes.sql',
  '0013_folder_sync_dirty.sql',
  '0014_list_perf_indexes.sql',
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

export function runMigrations(db: SqliteDatabase): number {
  let version = readSchemaVersion(db);
  for (let idx = 0; idx < MIGRATION_FILES.length; idx += 1) {
    const nextVersion = idx + 1;
    if (nextVersion <= version) continue;
    const sql = readFileSync(join(MIGRATIONS_DIR, MIGRATION_FILES[idx]!), 'utf8')
      .replaceAll('__STRONG_IDENTITY_KINDS__', STRONG_KINDS_SQL)
      .replaceAll('__NAME_SOURCE_RANK_SQL__', IDENTITY_NAME_SOURCE_RANK_SQL);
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
