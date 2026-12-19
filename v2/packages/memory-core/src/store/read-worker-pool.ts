// Pool supervisor for read-only SQLite WAL worker threads (`read-worker.ts`).
// Keeps heavy Store reads (FTS, vector scans, list/count, coverage, folder trees)
// off the main HTTP/MCP event loop while enforcing `assertMintedReadScope(scope)`
// synchronously on the main thread before any worker dispatch.

import { Worker } from 'node:worker_threads';
import type { Limits } from '../limits.ts';
import { assertMintedReadScope, type ReadScope } from '../types.ts';
import type {
  ReadWorkerOp,
  ReadWorkerRequest,
  ReadWorkerResponse,
  WireReadAccess,
} from './read-worker.ts';

const READ_WORKER_URL = new URL('./read-worker.ts', import.meta.url);
const WORKER_CLOSE_TIMEOUT_MS = 1_500; // number-ok: bounded graceful close wait before worker.terminate()

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface ManagedReadWorker {
  readonly worker: Worker;
  readonly pending: Map<number, PendingCall>;
  alive: boolean;
  onClosed?: () => void;
}

export interface ReadWorkerPool {
  call<T>(
    op: ReadWorkerOp,
    scope: ReadScope,
    args: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<T>;
  invalidateFolderTree(accountId?: string): void;
  close(): Promise<void>;
}

export interface ReadWorkerPoolOptions {
  readonly dbPath: string;
  readonly limits: Limits;
  readonly size: number;
  readonly onSlowSql?: (name: string, durationMs: number) => void;
}

function serializeScope(scope: ReadScope): WireReadAccess {
  assertMintedReadScope(scope);
  return {
    maxLevel: scope.maxLevel,
    ...(scope.metadataOnly ? { metadataOnly: true } : {}),
    ...(scope.secureUnits !== undefined ? { secureUnits: [...scope.secureUnits] } : {}),
  };
}

function reviveError(name: string, message: string): Error {
  if (name === 'RangeError') return new RangeError(message);
  if (name === 'TypeError') return new TypeError(message);
  const err = new Error(message);
  err.name = name;
  return err;
}

export function createReadWorkerPool(options: ReadWorkerPoolOptions): ReadWorkerPool {
  const poolSize = Math.max(1, Math.trunc(options.size));
  const slots: Array<ManagedReadWorker | null> = Array.from({ length: poolSize }, () => null);
  let nextReqId = 1;
  let rrCursor = 0;
  let closed = false;

  function failWorker(index: number, managed: ManagedReadWorker, err: Error): void {
    if (!managed.alive) return;
    managed.alive = false;
    if (slots[index] === managed) slots[index] = null;
    for (const p of managed.pending.values()) p.reject(err);
    managed.pending.clear();
    managed.onClosed?.();
  }

  function spawnSlot(index: number): ManagedReadWorker {
    const worker = new Worker(READ_WORKER_URL, {
      workerData: { dbPath: options.dbPath, limits: options.limits },
    });
    worker.unref();
    const managed: ManagedReadWorker = {
      worker,
      pending: new Map(),
      alive: true,
    };
    worker.on('message', (msg: ReadWorkerResponse) => {
      if (msg.type === 'slow-sql') {
        options.onSlowSql?.(msg.name, msg.durationMs);
        return;
      }
      if (msg.type === 'closed') {
        managed.onClosed?.();
        return;
      }
      const slot = managed.pending.get(msg.id);
      if (!slot) return;
      managed.pending.delete(msg.id);
      if (msg.type === 'result') slot.resolve(msg.value);
      else slot.reject(reviveError(msg.name, msg.message));
    });
    const onDeath = (cause?: unknown): void => {
      const detail = cause instanceof Error ? cause.message : 'Read worker exited unexpectedly';
      failWorker(index, managed, new Error(detail));
    };
    worker.on('error', onDeath);
    worker.on('exit', () => onDeath());
    slots[index] = managed;
    return managed;
  }

  function pickWorker(): ManagedReadWorker {
    let bestIdx = -1;
    let bestLoad = Number.POSITIVE_INFINITY;
    let emptyIdx = -1;
    for (let i = 0; i < poolSize; i += 1) {
      const idx = (rrCursor + i) % poolSize;
      const w = slots[idx];
      if (!w || !w.alive) {
        if (emptyIdx === -1) emptyIdx = idx;
        continue;
      }
      if (w.pending.size === 0) {
        rrCursor = (idx + 1) % poolSize;
        return w;
      }
      if (w.pending.size < bestLoad) {
        bestLoad = w.pending.size;
        bestIdx = idx;
      }
    }
    if (emptyIdx !== -1) {
      rrCursor = (emptyIdx + 1) % poolSize;
      return spawnSlot(emptyIdx);
    }
    rrCursor = (bestIdx + 1) % poolSize;
    return slots[bestIdx]!;
  }

  return {
    async call<T>(
      op: ReadWorkerOp,
      scope: ReadScope,
      args: readonly unknown[],
      signal?: AbortSignal,
    ): Promise<T> {
      const access = serializeScope(scope);
      if (closed) throw new Error('Store is closed');
      const managed = pickWorker();
      const id = nextReqId++;
      return new Promise<T>((resolve, reject) => {
        if (!managed.alive || closed) {
          reject(new Error('Read worker unavailable'));
          return;
        }
        const onAbort = (): void => {
          if (managed.alive) {
            managed.worker.postMessage({ type: 'abort', id } satisfies ReadWorkerRequest);
          }
        };
        const cleanup = (): void => {
          signal?.removeEventListener('abort', onAbort);
        };
        managed.pending.set(id, {
          resolve: (val) => {
            cleanup();
            resolve(val as T);
          },
          reject: (err) => {
            cleanup();
            reject(err);
          },
        });
        if (signal) {
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }
        managed.worker.postMessage({
          type: 'call',
          id,
          op,
          access,
          args,
        } satisfies ReadWorkerRequest);
      });
    },

    invalidateFolderTree(accountId?: string): void {
      if (closed) return;
      const msg: ReadWorkerRequest = {
        type: 'invalidateFolderTree',
        ...(accountId !== undefined ? { accountId } : {}),
      };
      for (const w of slots) {
        if (w?.alive) w.worker.postMessage(msg);
      }
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const closing: Promise<void>[] = [];
      for (let i = 0; i < poolSize; i += 1) {
        const w = slots[i];
        slots[i] = null;
        if (!w || !w.alive) continue;
        for (const p of w.pending.values()) p.reject(new Error('Store closed'));
        w.pending.clear();
        closing.push(
          (async () => {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, WORKER_CLOSE_TIMEOUT_MS);
              if (typeof t === 'object' && t && 'unref' in t) t.unref();
              w.onClosed = () => {
                clearTimeout(t);
                resolve();
              };
              try {
                w.worker.postMessage({ type: 'close' } satisfies ReadWorkerRequest);
              } catch {
                clearTimeout(t);
                resolve();
              }
            });
            w.alive = false;
            try {
              await w.worker.terminate();
            } catch {
              // Ignore already-exited worker.
            }
          })(),
        );
      }
      await Promise.allSettled(closing);
    },
  };
}
