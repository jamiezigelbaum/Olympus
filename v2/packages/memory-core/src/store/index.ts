// SQLite-backed Store entry point (Plan 3.1, 3.2, 3.4, R8, R15, freeze review A & D).
// Exposes strictly the frozen Store and VectorIndex interfaces with no side doors.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SecretScreen } from '../contracts/secret-screen.ts';
import type { Store } from '../contracts/store.ts';
import type { VectorIndex } from '../contracts/vector-index.ts';
import { DEFAULT_LIMITS, type Limits } from '../limits.ts';
import { openDatabase } from './driver.ts';
import { createStoreEntities } from './entities.ts';
import { runMigrations } from './migrate.ts';
import { createStoreReaders } from './reads.ts';
import { applyDeleteOwnerRule, applyUpsertOwnerRule, checkpointAfterSecretPurge } from './rules.ts';
import { ExactFloat32VectorIndex, type VectorOps } from './vectors.ts';
import { runItemWrite } from './write-path.ts';

export interface OpenStoreOptions {
  readonly secretScreen: SecretScreen;
  readonly limits?: Limits;
  readonly dbFilename?: string;
  readonly readonly?: boolean;
  readonly onSlowSql?: (name: string, durationMs: number) => void;
}

export async function openStoreWithVectorIndex(
  dataDir: string,
  options: OpenStoreOptions,
): Promise<{ readonly store: Store; readonly vectorIndex: VectorIndex }> {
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

  const vecImpl = new ExactFloat32VectorIndex(db);
  const onVec = (ops: VectorOps): void => { vecImpl.applyPostCommit(ops); };

  const storeImpl: Store = {
    ...createStoreReaders(db, limits),
    ...createStoreEntities(db, limits),
    close: async () => {
      db.close();
    },
    upsertItem: async (input) =>
      runItemWrite(db, options.secretScreen, { kind: 'upsert', input }, onVec),
    recordJudgeVerdict: async (input) =>
      runItemWrite(db, options.secretScreen, { kind: 'verdict', input }, onVec),
    recordExtractResult: async (input) =>
      runItemWrite(db, options.secretScreen, { kind: 'extract', input }, onVec),
    importSettledItem: async (input) =>
      runItemWrite(db, options.secretScreen, { kind: 'import_settled', input }, onVec),
    replaceChunks: async (input) =>
      runItemWrite(db, options.secretScreen, { kind: 'replace_chunks', input }, onVec),
    rescreenItem: async (itemId) =>
      runItemWrite(db, options.secretScreen, { kind: 'rescreen', itemId }, onVec),
    upsertOwnerRule: async (input) => {
      const outcome = applyUpsertOwnerRule(db, input);
      onVec(outcome.vectorOps);
      if (outcome.purgedSecret) {
        checkpointAfterSecretPurge(db);
      }
      return outcome.result;
    },
    deleteOwnerRule: async (ruleId) => {
      const outcome = applyDeleteOwnerRule(db, ruleId);
      onVec(outcome.vectorOps);
      if (outcome.purgedSecret) {
        checkpointAfterSecretPurge(db);
      }
      return outcome.result;
    },
  };
  const store: Store = Object.freeze(storeImpl);

  return { store, vectorIndex: vecImpl.asVectorIndex() };
}

export async function openStore(dataDir: string, options: OpenStoreOptions): Promise<Store> {
  return (await openStoreWithVectorIndex(dataDir, options)).store;
}

export {
  openDatabase,
  type OpenDatabaseOptions,
  type SqliteDatabase,
  type SqliteStatement,
  type SqlParam,
} from './driver.ts';
export { runMigrations } from './migrate.ts';
export { createExactFloat32VectorIndex } from './vectors.ts';
