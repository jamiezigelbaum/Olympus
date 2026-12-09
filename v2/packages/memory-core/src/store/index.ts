// SQLite-backed Store entry point (Plan 3.1, 3.2, 3.4, R8, R15, Amendments 8 & 9).
// Wall 3: `openStore` is the store's sole value export; `deps.limits` is required.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Store, StoreDeps } from '../contracts/store.ts';
import { openDatabase } from './driver.ts';
import { createStoreEntities } from './entities.ts';
import { createJournalSettler } from './journal.ts';
import { readSchemaVersion, runMigrations } from './migrate.ts';
import { createStoreReaders } from './reads.ts';
import { applyOwnerRuleChangeTx, evaluateOwnerRuleChange } from './rule-changes.ts';
import { applyDeleteOwnerRule, applyUndoOwnerRuleChange, applyUpsertOwnerRule } from './rules.ts';
import { runItemWrite } from './write-path.ts';

export async function openStore(dataDir: string, deps: StoreDeps): Promise<Store> {
  if (!deps || !deps.limits || typeof deps.limits !== 'object') {
    throw new Error('openStore requires deps.limits');
  }
  const { limits, secretScreen } = deps;
  const readonly = Boolean(deps.readonly);
  if (!readonly) mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, deps.dbFilename ?? 'olympus.db');
  const db = await openDatabase(dbPath, {
    limits,
    readonly,
    onSlowSql: deps.onSlowSql,
  });
  if (!readonly) runMigrations(db);
  else readSchemaVersion(db);
  const journal = createJournalSettler(db, dataDir, limits, readonly);
  journal.onOpen();
  const after = journal.afterWrite;

  const storeImpl: Store = {
    ...createStoreReaders(db, limits),
    ...createStoreEntities(db, limits, after, readonly),
    close: async () => {
      journal.onClose();
      db.close();
    },
    settleJournal: async () => journal.settle(),
    upsertItem: async (input) =>
      runItemWrite(db, dataDir, limits, secretScreen, { kind: 'upsert', input }, after),
    recordJudgeVerdict: async (input) =>
      runItemWrite(db, dataDir, limits, secretScreen, { kind: 'verdict', input }, after),
    recordExtractResult: async (input) =>
      runItemWrite(db, dataDir, limits, secretScreen, { kind: 'extract', input }, after),
    importSettledItem: async (input) =>
      runItemWrite(db, dataDir, limits, secretScreen, { kind: 'import_settled', input }, after),
    replaceChunks: async (input) =>
      runItemWrite(db, dataDir, limits, secretScreen, { kind: 'replace_chunks', input }, after),
    rescreenItem: async (itemId) =>
      runItemWrite(db, dataDir, limits, secretScreen, { kind: 'rescreen', itemId }, after),
    applyOwnerRuleChange: async (change, opts) => {
      const result = applyOwnerRuleChangeTx(db, limits, change, opts);
      if (result.status === 'applied') after();
      return result;
    },
    checkOwnerRuleChange: async (change) => evaluateOwnerRuleChange(db, limits, change),
    upsertOwnerRule: async (input) => {
      const result = applyUpsertOwnerRule(db, limits, input);
      after();
      return result;
    },
    deleteOwnerRule: async (ruleId, change) => {
      const result = applyDeleteOwnerRule(db, limits, ruleId, change);
      after();
      return result;
    },
    undoOwnerRuleChange: async (changeId, nowMs) => {
      const result = applyUndoOwnerRuleChange(db, limits, changeId, nowMs);
      after();
      return result;
    },
  };
  return Object.freeze(storeImpl);
}
