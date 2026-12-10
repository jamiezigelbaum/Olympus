// Supervised Bun worker thread pool for background stages (Plan 3.2, M0 test 1b lock).

import { Worker } from 'node:worker_threads';
import type { PreparedChunkDraft, WorkerEmbedPayload } from './worker.ts';

export class WorkerDiedError extends Error {
  constructor(message = 'Queue worker exited mid-stage') {
    super(message);
    this.name = 'WorkerDiedError';
  }
}

interface ManagedWorker {
  readonly worker: Worker;
  readonly pending: Map<
    number,
    { readonly resolve: (v: unknown) => void; readonly reject: (e: unknown) => void }
  >;
  readonly exits: Set<() => void>;
  alive: boolean;
}

export interface WorkerSupervisor {
  prepareEmbed<T>(
    payload: WorkerEmbedPayload,
    hostCall: (drafts: readonly PreparedChunkDraft[]) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  getRestartCount(): number;
  stop(): Promise<void>;
}

const WORKER_URL = new URL('./worker.ts', import.meta.url);

export function createWorkerSupervisor(): WorkerSupervisor {
  let current: ManagedWorker | null = null;
  let nextId = 1;
  let restarts = 0;
  let stopping = false;

  function failWorker(managed: ManagedWorker, err: WorkerDiedError): void {
    if (!managed.alive) return;
    managed.alive = false;
    if (current === managed) current = null;
    if (!stopping) restarts += 1;
    for (const slot of managed.pending.values()) slot.reject(err);
    managed.pending.clear();
    for (const fn of managed.exits) fn();
    managed.exits.clear();
  }

  function ensureWorker(): ManagedWorker {
    if (current?.alive) return current;
    const worker = new Worker(WORKER_URL);
    const managed: ManagedWorker = { worker, pending: new Map(), exits: new Set(), alive: true };
    worker.on('message', (r: { id: number; ok: boolean; prepared?: unknown; error?: string }) => {
      const slot = managed.pending.get(r.id);
      if (!slot) return;
      managed.pending.delete(r.id);
      if (r.ok) slot.resolve(r.prepared);
      else slot.reject(new Error(r.error ?? 'Worker error'));
    });
    const onDeath = (): void => failWorker(managed, new WorkerDiedError());
    worker.on('error', onDeath);
    worker.on('exit', onDeath);
    current = managed;
    return managed;
  }

  return {
    async prepareEmbed<T>(
      payload: WorkerEmbedPayload,
      hostCall: (drafts: readonly PreparedChunkDraft[]) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      const m = ensureWorker();
      const id = nextId++;
      const prepared = await new Promise<readonly PreparedChunkDraft[]>((resolve, reject) => {
        if (!m.alive) return reject(new WorkerDiedError());
        m.pending.set(id, {
          resolve: (v) => resolve(v as readonly PreparedChunkDraft[]),
          reject,
        });
        m.worker.postMessage({ id, payload });
      });
      if (!m.alive) throw new WorkerDiedError();
      return new Promise<T>((resolve, reject) => {
        let done = false;
        const settle = (fn: () => void): void => {
          if (done) return;
          done = true;
          m.exits.delete(onDeath);
          signal?.removeEventListener('abort', onAbort);
          fn();
        };
        const onDeath = (): void => settle(() => reject(new WorkerDiedError()));
        const onAbort = (): void => settle(() => reject(new Error('Stage aborted')));
        m.exits.add(onDeath);
        signal?.addEventListener('abort', onAbort, { once: true });
        hostCall(prepared).then(
          (res) => (m.alive ? settle(() => resolve(res)) : onDeath()),
          (err) => settle(() => reject(err)),
        );
      });
    },
    getRestartCount: () => restarts,
    async stop() {
      stopping = true;
      const managed = current;
      current = null;
      if (managed) {
        failWorker(managed, new WorkerDiedError('Queue stopped'));
        await managed.worker.terminate().catch(() => undefined);
      }
    },
  };
}
