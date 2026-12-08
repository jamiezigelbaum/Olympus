// SQLite-backed Store entry point (Plan 3.1, 3.2, 3.4, R8, R15, freeze review A & D).

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SecretScreen } from '../contracts/secret-screen.ts';
import type { ImportSettledItemInput, NextPendingWorkOptions, Store, UpsertItemResult } from '../contracts/store.ts';
import { DEFAULT_LIMITS, type Limits } from '../limits.ts';
import type { WorkStage } from '../types.ts';
import { openDatabase, type SqliteDatabase } from './driver.ts';
import { buildPendingWorkQuery, createStoreEntities } from './entities.ts';
import { runMigrations } from './migrate.ts';
import { createStoreReaders } from './reads.ts';
import { applyDeleteOwnerRule, applyUpsertOwnerRule } from './rules.ts';
import { ExactFloat32VectorIndex } from './vectors.ts';
import { runItemWrite, runItemWriteBatch, type WriteVectorSync } from './write-path.ts';

export interface OpenStoreOptions {
  readonly secretScreen: SecretScreen;
  readonly limits?: Limits;
  readonly dbFilename?: string;
  readonly readonly?: boolean;
  readonly onSlowSql?: (name: string, durationMs: number) => void;
}
export interface SqliteStore extends Store {
  readonly db: SqliteDatabase;
  readonly dbPath: string;
  readonly vectorIndex: ExactFloat32VectorIndex;
  explainPendingWork(stage: WorkStage, options: NextPendingWorkOptions): readonly string[];
  importSettledBatch(inputs: readonly ImportSettledItemInput[]): Promise<readonly UpsertItemResult[]>;
}

export async function openStore(dataDir: string, options: OpenStoreOptions): Promise<SqliteStore> {
  const limits = options.limits ?? DEFAULT_LIMITS;
  if (!options.readonly) mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, options.dbFilename ?? 'olympus.db');
  const db = await openDatabase(dbPath, {
    busyTimeoutMs: limits.DB_BUSY_TIMEOUT_MS,
    readonly: options.readonly,
    slowSqlLogMs: limits.SLOW_SQL_LOG_MS,
    onSlowSql: options.onSlowSql,
  });
  if (!options.readonly) runMigrations(db);

  const vectorIndex = new ExactFloat32VectorIndex(db);
  const vectorSync: WriteVectorSync = {
    onUpsertVectors: (entries) => { for (const e of entries) vectorIndex.putMemory(e); },
    onDeleteItemVectors: (ids) => { vectorIndex.deleteMemoryByItemIds(ids); },
  };
  const onPurge = (ids: readonly string[]): void => { vectorIndex.deleteMemoryByItemIds(ids); };

  return {
    db, dbPath, vectorIndex,
    ...createStoreReaders(db, limits),
    ...createStoreEntities(db, limits),
    explainPendingWork(stage, opts) {
      const q = buildPendingWorkQuery(stage, opts);
      return db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`, `explain_${stage}`).all<{ detail: string }>(...q.params).map((r) => String(r.detail));
    },
    importSettledBatch: async (inputs) => runItemWriteBatch(db, options.secretScreen, inputs, vectorSync),
    close: async () => { db.close(); },
    upsertItem: async (input) => runItemWrite(db, options.secretScreen, { kind: 'upsert', input }, vectorSync),
    recordJudgeVerdict: async (input) => runItemWrite(db, options.secretScreen, { kind: 'verdict', input }, vectorSync),
    recordExtractResult: async (input) => runItemWrite(db, options.secretScreen, { kind: 'extract', input }, vectorSync),
    importSettledItem: async (input) => runItemWrite(db, options.secretScreen, { kind: 'import_settled', input }, vectorSync),
    replaceChunks: async (input) => runItemWrite(db, options.secretScreen, { kind: 'replace_chunks', input }, vectorSync),
    upsertOwnerRule: async (input) => applyUpsertOwnerRule(db, input, onPurge),
    deleteOwnerRule: async (ruleId) => applyDeleteOwnerRule(db, ruleId, onPurge),
  };
}

export { openDatabase, type OpenDatabaseOptions, type SqliteDatabase, type SqliteStatement, type SqlParam } from './driver.ts';
export { runMigrations } from './migrate.ts';
export { createExactFloat32VectorIndex, ExactFloat32VectorIndex } from './vectors.ts';
