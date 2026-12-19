// Dedicated SQLite WAL read-only worker thread (Wave B).
// Executes heavy read-only Store queries (FTS, vector scans, list/count, coverage, folder trees)
// off the main HTTP/MCP event-loop thread so interactive health, limits, and concurrent requests
// stay sub-millisecond even under 1.5M-row scans.
//
// Security invariant: every call arrives ONLY from `read-worker-pool.ts` AFTER the main thread
// has verified `assertMintedReadScope(scope)` (Rule 3). This worker never mints a `ReadScope`.

import { parentPort, workerData } from 'node:worker_threads';
import type {
  FolderTreeLevelInput,
  StoreFtsQuery,
  StoreListConversationsQuery,
  StoreListFoldersQuery,
  StoreListItemsQuery,
  StoreSearchCountQuery,
  StoreTitleQuery,
  StoreVectorQuery,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import type { DisambiguationCandidate, ItemFilter, Level, ListGroupBy } from '../types.ts';
import { openDatabase, type SqliteDatabase } from './driver.ts';
import { invalidateFolderTreeCache, readFolderTreeLevelInternal } from './folder-tree.ts';
import type { VerifiedReadAccess } from './helpers.ts';
import { readIngestionAuditInternal } from './ingestion.ts';
import { createStoreReadersWithAccess } from './reads.ts';

export type ReadWorkerOp =
  | 'listItems'
  | 'countItems'
  | 'listConversations'
  | 'listFolders'
  | 'searchFts'
  | 'searchVectors'
  | 'searchTitles'
  | 'countSearchMatches'
  | 'searchNames'
  | 'getCoverageStats'
  | 'getIngestionAudit'
  | 'getFolderTreeLevel';

export interface WireReadAccess {
  readonly maxLevel: Level;
  readonly metadataOnly?: boolean;
  readonly secureUnits?: readonly string[];
}

export type ReadWorkerRequest =
  | {
      readonly type: 'call';
      readonly id: number;
      readonly op: ReadWorkerOp;
      readonly access: WireReadAccess;
      readonly args: readonly unknown[];
    }
  | { readonly type: 'abort'; readonly id: number }
  | { readonly type: 'invalidateFolderTree'; readonly accountId?: string }
  | { readonly type: 'close' };

export type ReadWorkerResponse =
  | { readonly type: 'result'; readonly id: number; readonly value: unknown }
  | { readonly type: 'error'; readonly id: number; readonly name: string; readonly message: string }
  | { readonly type: 'slow-sql'; readonly name: string; readonly durationMs: number }
  | { readonly type: 'closed' };

interface ReadWorkerInitData {
  readonly dbPath: string;
  readonly limits: Limits;
}

interface WorkerRuntime {
  readonly db: SqliteDatabase;
  readonly readers: ReturnType<typeof createStoreReadersWithAccess>;
}

const init = workerData as ReadWorkerInitData | undefined;
const inFlight = new Map<number, AbortController>();
let closed = false;

const runtimePromise: Promise<WorkerRuntime> | null = init
  ? openDatabase(init.dbPath, {
      limits: init.limits,
      readonly: true,
      onSlowSql: (name, durationMs) => {
        parentPort?.postMessage({
          type: 'slow-sql',
          name,
          durationMs,
        } satisfies ReadWorkerResponse);
      },
    }).then((db) => ({
      db,
      readers: createStoreReadersWithAccess(db, init.limits),
    }))
  : null;

function toVerifiedAccess(wire: WireReadAccess): VerifiedReadAccess {
  return {
    maxLevel: wire.maxLevel,
    ...(wire.metadataOnly ? { metadataOnly: true } : {}),
    ...(wire.secureUnits !== undefined ? { secureUnits: new Set(wire.secureUnits) } : {}),
  };
}

async function dispatchCall(
  rt: WorkerRuntime,
  limits: Limits,
  op: ReadWorkerOp,
  access: VerifiedReadAccess,
  args: readonly unknown[],
  signal: AbortSignal,
): Promise<unknown> {
  switch (op) {
    case 'listItems':
      return rt.readers.listItems(access, args[0] as StoreListItemsQuery);
    case 'countItems':
      return rt.readers.countItems(
        access,
        args[0] as ItemFilter,
        args[1] as ListGroupBy | undefined,
        args[2] as { readonly limit?: number; readonly cursor?: string } | undefined,
      );
    case 'listConversations':
      return rt.readers.listConversations(access, args[0] as StoreListConversationsQuery);
    case 'listFolders':
      return rt.readers.listFolders(access, args[0] as StoreListFoldersQuery);
    case 'searchFts':
      return rt.readers.searchFts(access, args[0] as StoreFtsQuery);
    case 'searchVectors':
      return rt.readers.searchVectors(access, {
        ...(args[0] as Omit<StoreVectorQuery, 'signal'>),
        signal,
      });
    case 'searchTitles':
      return rt.readers.searchTitles(access, args[0] as StoreTitleQuery);
    case 'countSearchMatches':
      return rt.readers.countSearchMatches(access, args[0] as StoreSearchCountQuery);
    case 'searchNames':
      return rt.readers.searchNames(
        access,
        args[0] as string,
        args[1] as number | undefined,
        args[2] as readonly DisambiguationCandidate['kind'][] | undefined,
      );
    case 'getCoverageStats':
      return rt.readers.getCoverageStats(access, args[0] as ItemFilter | undefined);
    case 'getIngestionAudit':
      return readIngestionAuditInternal(rt.db, limits);
    case 'getFolderTreeLevel':
      return readFolderTreeLevelInternal(rt.db, limits, args[0] as FolderTreeLevelInput);
  }
}

parentPort?.on('message', (msg: ReadWorkerRequest) => {
  if (!runtimePromise || !init) return;

  if (msg.type === 'abort') {
    inFlight.get(msg.id)?.abort();
    return;
  }

  if (msg.type === 'invalidateFolderTree') {
    void runtimePromise
      .then((rt) => {
        if (!closed) invalidateFolderTreeCache(rt.db, msg.accountId);
      })
      .catch(() => undefined);
    return;
  }

  if (msg.type === 'close') {
    closed = true;
    for (const ac of inFlight.values()) ac.abort();
    inFlight.clear();
    void runtimePromise
      .then((rt) => {
        try {
          rt.db.close();
        } catch {
          // Best-effort close on shutdown.
        }
      })
      .catch(() => undefined)
      .finally(() => {
        parentPort?.postMessage({ type: 'closed' } satisfies ReadWorkerResponse);
      });
    return;
  }

  const ac = new AbortController();
  inFlight.set(msg.id, ac);
  void (async () => {
    try {
      if (closed) throw new Error('Read worker closed');
      const rt = await runtimePromise;
      if (closed) throw new Error('Read worker closed');
      const value = await dispatchCall(
        rt,
        init.limits,
        msg.op,
        toVerifiedAccess(msg.access),
        msg.args,
        ac.signal,
      );
      parentPort?.postMessage({
        type: 'result',
        id: msg.id,
        value,
      } satisfies ReadWorkerResponse);
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      const message = err instanceof Error ? err.message : String(err);
      parentPort?.postMessage({
        type: 'error',
        id: msg.id,
        name,
        message,
      } satisfies ReadWorkerResponse);
    } finally {
      inFlight.delete(msg.id);
    }
  })();
});
