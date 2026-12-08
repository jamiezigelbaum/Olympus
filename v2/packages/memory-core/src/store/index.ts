// SQLite-backed Store entry point (Plan 3.1, 3.2, 3.4, R8, R15, Amendments 8 & 9).
// Wall 3: `openStore` is the store's sole value export; `deps.limits` is required.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Store, StoreDeps } from '../contracts/store.ts';
import { openDatabase } from './driver.ts';
import { createStoreEntities } from './entities.ts';
import { runMigrations } from './migrate.ts';
import { createStoreReaders } from './reads.ts';
import {
  applyDeleteOwnerRule,
  applyUndoOwnerRuleChange,
  applyUpsertOwnerRule,
  checkpointAfterSecretPurge,
} from './rules.ts';
import { ExactFloat32VectorIndex, type VectorOps } from './vectors.ts';
import { runItemWrite } from './write-path.ts';

export async function openStore(dataDir: string, deps: StoreDeps): Promise<Store> {
  if (!deps || !deps.limits || typeof deps.limits !== 'object') {
    throw new Error('openStore requires deps.limits');
  }
  const { limits, secretScreen } = deps;
  if (!deps.readonly) mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, deps.dbFilename ?? 'olympus.db');
  const db = await openDatabase(dbPath, {
    limits,
    readonly: deps.readonly,
    onSlowSql: deps.onSlowSql,
  });
  if (!deps.readonly) runMigrations(db);

  const vectors = new ExactFloat32VectorIndex();
  vectors.loadFromDatabase(db);
  const onVec = (ops: VectorOps): void => {
    vectors.applyPostCommit(ops);
  };

  const storeImpl: Store = {
    ...createStoreReaders(db, limits, vectors),
    ...createStoreEntities(db, limits),
    close: async () => {
      db.close();
    },
    upsertItem: async (input) => runItemWrite(db, secretScreen, { kind: 'upsert', input }, onVec),
    recordJudgeVerdict: async (input) =>
      runItemWrite(db, secretScreen, { kind: 'verdict', input }, onVec),
    recordExtractResult: async (input) =>
      runItemWrite(db, secretScreen, { kind: 'extract', input }, onVec),
    importSettledItem: async (input) =>
      runItemWrite(db, secretScreen, { kind: 'import_settled', input }, onVec),
    replaceChunks: async (input) =>
      runItemWrite(db, secretScreen, { kind: 'replace_chunks', input }, onVec),
    rescreenItem: async (itemId) =>
      runItemWrite(db, secretScreen, { kind: 'rescreen', itemId }, onVec),
    upsertOwnerRule: async (input) => {
      const outcome = applyUpsertOwnerRule(db, input);
      onVec(outcome.vectorOps);
      if (outcome.purgedSecret) checkpointAfterSecretPurge(db);
      return outcome.result;
    },
    deleteOwnerRule: async (ruleId, change) => {
      const outcome = applyDeleteOwnerRule(db, ruleId, change);
      onVec(outcome.vectorOps);
      if (outcome.purgedSecret) checkpointAfterSecretPurge(db);
      return outcome.result;
    },
    undoOwnerRuleChange: async (changeId, nowMs) => {
      const outcome = applyUndoOwnerRuleChange(db, changeId, nowMs);
      onVec(outcome.vectorOps);
      if (outcome.purgedSecret) checkpointAfterSecretPurge(db);
      return outcome.result;
    },
  };
  return Object.freeze(storeImpl);
}
