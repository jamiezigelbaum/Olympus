// SQLite-backed Store entry point (Plan 3.1, 3.2, 3.4, R8, R15, Amendments 8 & 9).
// Wall 3: `openStore` is the store's sole value export; `deps.limits` is required.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Store, StoreDeps } from '../contracts/store.ts';
import { assertItemSchemaPolicy } from './chunks.ts';
import { openDatabase } from './driver.ts';
import { createStoreEntities } from './entities.ts';
import { invalidateFolderTreeCache, readFolderTreeLevel } from './folder-tree.ts';
import { readIngestionAudit, reconcileIngestionTx } from './ingestion.ts';
import { createJournalSettler, placeOriginalBytesLocked, placeOriginalLocked } from './journal.ts';
import { deleteSourceDataTx, snapshotStoreTo } from './lifecycle.ts';
import { readSchemaVersion, runMigrations } from './migrate.ts';
import { pruneFilteredItemsTx } from './prune.ts';
import { createStoreReaders } from './reads.ts';
import { createReadWorkerPool, type ReadWorkerPool } from './read-worker-pool.ts';
import { applyOwnerRuleChangeTx, evaluateOwnerRuleChange } from './rule-changes.ts';
import {
  applyDeleteOwnerRule,
  applyFolderMembersTx,
  applyUndoOwnerRuleChange,
  applyUpsertOwnerRule,
} from './rules.ts';
import { createItemWriters } from './write-path.ts';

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
  assertItemSchemaPolicy(db);
  const journal = createJournalSettler(db, dataDir, limits, readonly);
  journal.onOpen();
  const after = journal.afterWrite;
  const noop = () => {};

  const readers = createStoreReaders(db, limits);
  const txStoreImpl: Store = {
    ...readers,
    ...createStoreEntities(db, limits, noop, readonly),
    ...createItemWriters(db, dataDir, limits, secretScreen, noop),
    close: async () => {
      throw new Error('Cannot close Store inside withWriteBatch');
    },
    settleJournal: async () => {
      throw new Error('Cannot settleJournal inside withWriteBatch');
    },
    snapshotTo: async () => {
      throw new Error('Cannot snapshotTo inside withWriteBatch');
    },
    deleteSourceData: async () => {
      throw new Error('Cannot deleteSourceData inside withWriteBatch');
    },
    getIngestionAudit: async (scope) => readIngestionAudit(db, limits, scope),
    getFolderTreeLevel: async (scope, input) => readFolderTreeLevel(db, limits, scope, input),
    reconcileIngestion: async () => {
      throw new Error('Cannot reconcileIngestion inside withWriteBatch');
    },
    pruneFilteredItems: async () => {
      throw new Error('Cannot pruneFilteredItems inside withWriteBatch');
    },
    withWriteBatch: async <T>(fn: (tx: Store) => Promise<T>): Promise<T> => {
      if (readonly) throw new Error('Store is read-only');
      return db.runAsyncTransaction(() => fn(txStore));
    },
    placeOriginal: async (input) => placeOriginalLocked(db, dataDir, limits, readonly, input),
    placeOriginalBytes: async (input) =>
      placeOriginalBytesLocked(db, dataDir, limits, readonly, input),
    applyFolderMembers: async (input) => applyFolderMembersTx(db, limits, input),
    applyOwnerRuleChange: async (change, opts) => applyOwnerRuleChangeTx(db, limits, change, opts),
    checkOwnerRuleChange: async (change) => evaluateOwnerRuleChange(db, limits, change),
    upsertOwnerRule: async (input) => applyUpsertOwnerRule(db, limits, input),
    deleteOwnerRule: async (ruleId, change) => applyDeleteOwnerRule(db, limits, ruleId, change),
    undoOwnerRuleChange: async (changeId, nowMs) =>
      applyUndoOwnerRuleChange(db, limits, changeId, nowMs),
  };
  const txStore: Store = Object.freeze(txStoreImpl);

  // Outer write mutex: zero overhead outside a batch; when a batch is active,
  // external writers wait until the batch commits/rolls back so no unrelated
  // write ever interleaves inside an open batch transaction.
  let batchTail: Promise<void> = Promise.resolve();
  let batchActive = false;
  const waitIfBatchActive = async (): Promise<void> => {
    while (batchActive) await batchTail;
  };
  const guardWrite = <Args extends unknown[], R>(
    fn: (...args: Args) => Promise<R>,
  ): ((...args: Args) => Promise<R>) => {
    return (...args: Args) => {
      if (!batchActive) return fn(...args);
      return waitIfBatchActive().then(() => fn(...args));
    };
  };

  const entities = createStoreEntities(db, limits, after, readonly);
  const writers = createItemWriters(db, dataDir, limits, secretScreen, after);
  const readPool: ReadWorkerPool | null =
    !readonly && (deps.readWorkerPoolSize ?? 0) > 0
      ? createReadWorkerPool({
          dbPath,
          limits,
          size: deps.readWorkerPoolSize!,
          onSlowSql: deps.onSlowSql,
        })
      : null;

  const offloadedReaders: Partial<Store> = readPool
    ? {
        listItems: (scope, query) => readPool.call('listItems', scope, [query]),
        countItems: (scope, filter, groupBy, options) =>
          readPool.call('countItems', scope, [filter, groupBy, options]),
        listConversations: (scope, query) => readPool.call('listConversations', scope, [query]),
        listFolders: (scope, query) => readPool.call('listFolders', scope, [query]),
        searchFts: (scope, query) => readPool.call('searchFts', scope, [query]),
        searchVectors: (scope, query) => {
          const { signal, ...wireQuery } = query;
          return readPool.call('searchVectors', scope, [wireQuery], signal);
        },
        searchTitles: (scope, query) => readPool.call('searchTitles', scope, [query]),
        countSearchMatches: (scope, query) => readPool.call('countSearchMatches', scope, [query]),
        searchNames: (scope, query, limit, kinds) =>
          readPool.call('searchNames', scope, [query, limit, kinds]),
        getCoverageStats: (scope, filter) => readPool.call('getCoverageStats', scope, [filter]),
        getIngestionAudit: (scope) => readPool.call('getIngestionAudit', scope, []),
        getFolderTreeLevel: (scope, input) => readPool.call('getFolderTreeLevel', scope, [input]),
      }
    : {};

  const storeImpl: Store = {
    ...readers,
    ...entities,
    ...writers,
    ...offloadedReaders,
    upsertAccount: guardWrite(entities.upsertAccount),
    updateAccountHealth: guardWrite(entities.updateAccountHealth),
    renameAccount: guardWrite(entities.renameAccount),
    upsertConversation: guardWrite(entities.upsertConversation),
    upsertConversationParticipants: guardWrite(entities.upsertConversationParticipants),
    upsertFolder: guardWrite(async (input) => {
      const folder = await entities.upsertFolder(input);
      readPool?.invalidateFolderTree(folder.account_id);
      return folder;
    }),
    setFolderSyncMode: guardWrite(async (folderId, syncMode) => {
      const folder = await entities.setFolderSyncMode(folderId, syncMode);
      if (folder) readPool?.invalidateFolderTree(folder.account_id);
      return folder;
    }),
    upsertPerson: guardWrite(entities.upsertPerson),
    renamePerson: guardWrite(entities.renamePerson),
    upsertIdentity: guardWrite(entities.upsertIdentity),
    joinPeople: guardWrite(entities.joinPeople),
    ensureOwnerPerson: guardWrite(entities.ensureOwnerPerson),
    addPeopleExclusion: guardWrite(entities.addPeopleExclusion),
    recordWorkFailure: guardWrite(entities.recordWorkFailure),
    clearWorkFailure: guardWrite(entities.clearWorkFailure),
    recordSpending: guardWrite(entities.recordSpending),
    setActiveIndexVersion: guardWrite(entities.setActiveIndexVersion),
    upsertItem: guardWrite(writers.upsertItem),
    recordJudgeVerdict: guardWrite(writers.recordJudgeVerdict),
    recordExtractResult: guardWrite(writers.recordExtractResult),
    importSettledItem: guardWrite(writers.importSettledItem),
    replaceChunks: guardWrite(writers.replaceChunks),
    rescreenItem: guardWrite(writers.rescreenItem),
    close: async () => {
      await waitIfBatchActive();
      if (readPool) await readPool.close();
      journal.onClose();
      db.close();
    },
    settleJournal: async () => {
      await waitIfBatchActive();
      return journal.settle();
    },
    snapshotTo: async (destPath: string) => {
      await waitIfBatchActive();
      snapshotStoreTo(db, destPath);
    },
    deleteSourceData: guardWrite(async (source, options) => {
      const result = deleteSourceDataTx(db, source, options, journal.settle, readonly);
      invalidateFolderTreeCache(db);
      readPool?.invalidateFolderTree();
      return result;
    }),
    getIngestionAudit:
      offloadedReaders.getIngestionAudit ??
      (async (scope) => readIngestionAudit(db, limits, scope)),
    getFolderTreeLevel:
      offloadedReaders.getFolderTreeLevel ??
      (async (scope, input) => readFolderTreeLevel(db, limits, scope, input)),
    reconcileIngestion: guardWrite(async (input) => {
      const result = reconcileIngestionTx(db, limits, input, readonly);
      after();
      return result;
    }),
    pruneFilteredItems: guardWrite(async (input) => {
      const result = pruneFilteredItemsTx(db, limits, input, journal.settle, readonly);
      if (!result.dry_run && result.deleted_items > 0) {
        invalidateFolderTreeCache(db, input?.account_id);
        readPool?.invalidateFolderTree(input?.account_id);
        after();
      }
      return result;
    }),
    withWriteBatch: async <T>(fn: (tx: Store) => Promise<T>): Promise<T> => {
      if (readonly) throw new Error('Store is read-only');
      const prev = batchTail;
      let release!: () => void;
      batchTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      batchActive = true;
      try {
        const result = await db.runAsyncTransaction(() => fn(txStore));
        after();
        return result;
      } finally {
        batchActive = false;
        release();
      }
    },
    placeOriginal: guardWrite(async (input) =>
      placeOriginalLocked(db, dataDir, limits, readonly, input),
    ),
    placeOriginalBytes: guardWrite(async (input) =>
      placeOriginalBytesLocked(db, dataDir, limits, readonly, input),
    ),
    applyFolderMembers: guardWrite(async (input) => {
      const result = applyFolderMembersTx(db, limits, input);
      invalidateFolderTreeCache(db);
      readPool?.invalidateFolderTree();
      after();
      return result;
    }),
    applyOwnerRuleChange: guardWrite(async (change, opts) => {
      const result = applyOwnerRuleChangeTx(db, limits, change, opts);
      if (result.status === 'applied') {
        invalidateFolderTreeCache(db);
        readPool?.invalidateFolderTree();
        after();
      }
      return result;
    }),
    checkOwnerRuleChange: async (change) => evaluateOwnerRuleChange(db, limits, change),
    upsertOwnerRule: guardWrite(async (input) => {
      const result = applyUpsertOwnerRule(db, limits, input);
      invalidateFolderTreeCache(db);
      after();
      return result;
    }),
    deleteOwnerRule: guardWrite(async (ruleId, change) => {
      const result = applyDeleteOwnerRule(db, limits, ruleId, change);
      invalidateFolderTreeCache(db);
      after();
      return result;
    }),
    undoOwnerRuleChange: guardWrite(async (changeId, nowMs) => {
      const result = applyUndoOwnerRuleChange(db, limits, changeId, nowMs);
      invalidateFolderTreeCache(db);
      after();
      return result;
    }),
  };
  return Object.freeze(storeImpl);
}
