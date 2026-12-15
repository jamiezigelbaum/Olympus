// Built-in local runner launchers: framed stdio embed helper and loopback llama-server.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { EmbedJobInput, EmbedJobOutput, ModelSpec } from '@olympus/memory-core';
import type { ModelErrorDetail } from '../codecs.ts';
import {
  allocateLoopbackPort,
  parseFramedMessage,
  runnerCancel,
  runnerFail,
  sleepUntilEvent,
  trackChildProcess,
  unrefTimer,
  type TrackedChild,
} from './process.ts';

export interface EmbedRunnerHandle {
  readonly kind: 'embed-stdio';
  embed(
    input: EmbedJobInput,
    signal?: AbortSignal,
    onProgress?: () => void,
  ): Promise<EmbedJobOutput>;
  isAlive(): boolean;
  stop(): Promise<void>;
}

export interface HttpRunnerHandle {
  readonly kind: 'llama-server';
  readonly baseUrl: string;
  readonly apiKey: string;
  isAlive(): boolean;
  stop(): Promise<void>;
}

export interface CustomRunnerHandle {
  readonly kind: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  isAlive?(): boolean;
  stop(): Promise<void>;
}

export type RunnerHandle = EmbedRunnerHandle | HttpRunnerHandle | CustomRunnerHandle;

function encodeEmbedItem(item: EmbedJobInput['items'][number]): Record<string, unknown> {
  const bytes =
    item.image_bytes !== undefined
      ? Buffer.from(
          item.image_bytes.buffer,
          item.image_bytes.byteOffset,
          item.image_bytes.byteLength,
        )
      : null;
  return {
    id: item.id,
    text: item.text ?? '',
    task: item.task,
    ...(item.image_path !== undefined ? { image: item.image_path } : {}),
    ...(bytes !== null ? { image_bytes: bytes.toString('base64') } : {}),
  };
}

interface PendingEmbedRequest {
  readonly ids: readonly string[];
  readonly onProgress?: () => void;
  resolve(output: EmbedJobOutput): void;
  reject(err: Error): void;
}

const FATAL_CODES: Readonly<Record<string, ModelErrorDetail>> = Object.freeze({
  runner_library_missing: 'runner_library_missing',
  runner_library_checksum: 'runner_library_checksum',
  runner_library_load: 'runner_library_load',
});

export function spawnStdioEmbedRunner(
  command: readonly string[],
  _spec: ModelSpec,
  connectMs: number,
  signal?: AbortSignal,
  onChildSpawned?: (tracked: TrackedChild) => void,
): Promise<EmbedRunnerHandle> {
  if (signal?.aborted) return Promise.reject(runnerCancel());
  const [bin, ...args] = command;
  if (!bin) return Promise.reject(runnerFail('did_not_start'));

  return new Promise<EmbedRunnerHandle>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr?.resume();
    const tracked = trackChildProcess(child);
    onChildSpawned?.(tracked);

    const rl = createInterface({ input: child.stdout! });
    let nextId = 1;
    let ready = false;
    let closing = false;
    let settled = false;
    let supportsCancel = false;
    let startupFatal = false;
    const pending = new Map<number, PendingEmbedRequest>();

    const isAlive = (): boolean => !closing && !tracked.isExited();
    const failStartup = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      signal?.removeEventListener('abort', onStartAbort);
      rl.close();
      child.stdin?.end();
      reject(err);
    };
    const killHelper = (): void => {
      closing = true;
      rl.close();
      child.stdin?.end();
      void tracked.terminate(connectMs);
    };
    const failProcess = (): void => {
      if (!ready) {
        failStartup(runnerFail('did_not_start'));
        return;
      }
      closing = true;
      rl.close();
      const err = runnerFail('exited_after_request');
      for (const req of pending.values()) req.reject(err);
      pending.clear();
    };
    const abortStart = (err: Error): void => {
      if (ready) return;
      closing = true;
      void tracked.terminate(connectMs);
      failStartup(err);
    };
    const onStartAbort = (): void => abortStart(runnerCancel());

    signal?.addEventListener('abort', onStartAbort, { once: true });
    const startupTimer = setTimeout(() => {
      abortStart(runnerFail('did_not_start', undefined, { waitMs: connectMs }));
    }, connectMs);
    unrefTimer(startupTimer);

    const onChildFail = (): void => {
      if (!startupFatal) failProcess();
    };
    child.stdin?.on('error', onChildFail);
    child.on('error', onChildFail);
    child.on('close', onChildFail);

    const handle: EmbedRunnerHandle = {
      kind: 'embed-stdio',
      isAlive,
      embed(input, callSig, onProgress) {
        if (callSig?.aborted) return Promise.reject(runnerCancel());
        if (!isAlive()) return Promise.reject(runnerFail('did_not_start'));
        const id = nextId++;
        const payload = { id, items: input.items.map(encodeEmbedItem) };
        return new Promise<EmbedJobOutput>((res, rej) => {
          const onAbort = (): void => {
            pending.delete(id);
            try {
              if (supportsCancel && isAlive()) {
                child.stdin!.write(`${JSON.stringify({ cancel: id })}\n`);
              } else {
                killHelper();
              }
            } catch {
              killHelper();
            }
            rej(runnerCancel());
          };
          callSig?.addEventListener('abort', onAbort, { once: true });
          pending.set(id, {
            ids: input.items.map((item) => item.id),
            ...(onProgress ? { onProgress } : {}),
            resolve: (output) => {
              callSig?.removeEventListener('abort', onAbort);
              res(output);
            },
            reject: (err) => {
              callSig?.removeEventListener('abort', onAbort);
              rej(err);
            },
          });
          try {
            child.stdin!.write(`${JSON.stringify(payload)}\n`);
          } catch {
            pending.delete(id);
            callSig?.removeEventListener('abort', onAbort);
            rej(runnerFail('did_not_start'));
          }
        });
      },
      async stop(): Promise<void> {
        killHelper();
        await tracked.exitPromise;
      },
    };

    rl.on('line', (line) => {
      const msg = parseFramedMessage(line);
      if (!msg) return;
      if (!ready) {
        if (msg.ready === true) {
          ready = true;
          settled = true;
          supportsCancel = msg.supports_cancel === true || msg.cancel === true;
          clearTimeout(startupTimer);
          signal?.removeEventListener('abort', onStartAbort);
          resolve(handle);
        } else if (typeof msg.fatal === 'string') {
          const detail =
            typeof msg.code === 'string' && Object.hasOwn(FATAL_CODES, msg.code)
              ? FATAL_CODES[msg.code]
              : undefined;
          startupFatal = true;
          closing = true;
          clearTimeout(startupTimer);
          signal?.removeEventListener('abort', onStartAbort);
          void tracked.terminate(connectMs).finally(() => {
            failStartup(runnerFail('did_not_start', detail));
          });
        }
        return;
      }
      if (msg.progress === true || msg.alive === true || msg.heartbeat === true) {
        if (typeof msg.id === 'number') pending.get(msg.id)?.onProgress?.();
        else for (const req of pending.values()) req.onProgress?.();
        return;
      }
      const req = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
      if (!req) return;
      pending.delete(msg.id as number);
      if (typeof msg.error === 'string') {
        if (
          msg.code === 'embed_dimension_mismatch' &&
          typeof msg.actual === 'number' &&
          Number.isInteger(msg.actual) &&
          typeof msg.expected === 'number' &&
          Number.isInteger(msg.expected)
        ) {
          req.reject(
            runnerFail('reply_error', 'embed_dimension_mismatch', {
              actual: msg.actual,
              limit: msg.expected,
            }),
          );
          return;
        }
        req.reject(runnerFail('reply_error'));
        return;
      }
      if (
        typeof msg.vectors !== 'string' ||
        typeof msg.dimension !== 'number' ||
        !Number.isInteger(msg.dimension) ||
        msg.dimension <= 0
      ) {
        req.reject(runnerFail('reply_unreadable'));
        return;
      }
      const raw = Buffer.from(msg.vectors, 'base64');
      const dim = msg.dimension;
      const stride = dim * Float32Array.BYTES_PER_ELEMENT;
      if (raw.byteLength < req.ids.length * stride) {
        req.reject(runnerFail('reply_unreadable'));
        return;
      }
      req.onProgress?.();
      req.resolve({
        vectors: req.ids.map((id, idx) => {
          const slice = raw.subarray(idx * stride, (idx + 1) * stride);
          return { id, vector: new Float32Array(new Uint8Array(slice).buffer), dim };
        }),
      });
    });
  });
}

export async function spawnLlamaServer(
  bin: string,
  modelPath: string,
  spec: ModelSpec,
  connectMs: number,
  startPollMs: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  onChildSpawned?: (tracked: TrackedChild) => void,
): Promise<HttpRunnerHandle> {
  if (signal?.aborted) throw runnerCancel();
  const port = await allocateLoopbackPort();
  const apiKey = randomUUID().replace(/-/g, '');
  const isRerank = spec.quirks?.rerank === true;
  const ctxSize = spec.context_window;
  const args = [
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--model',
    modelPath,
    '--api-key',
    apiKey,
    ...(ctxSize ? ['--ctx-size', String(ctxSize)] : []),
    ...(isRerank
      ? [
          '--reranking',
          '--pooling',
          'rank',
          // Rank pooling cannot split a sequence across micro-batches; match ctxSize so a full pair fits.
          ...(ctxSize ? ['--batch-size', String(ctxSize), '--ubatch-size', String(ctxSize)] : []),
          '--no-webui',
          '--no-slots',
          '--log-disable',
        ]
      : []),
  ];
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr?.resume();
  const tracked = trackChildProcess(child);
  onChildSpawned?.(tracked);

  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const healthUrl = `http://127.0.0.1:${port}/health`;
  const deadline = Date.now() + connectMs;
  const pollIntervalMs = Math.min(connectMs, startPollMs);
  const deadlineController = new AbortController();
  const onAbort = (): void => deadlineController.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const deadlineTimer = setTimeout(() => deadlineController.abort(), connectMs);
  unrefTimer(deadlineTimer);

  const checkStartupState = async (): Promise<void> => {
    if (signal?.aborted) {
      await tracked.terminate(connectMs);
      throw runnerCancel();
    }
    if (tracked.isExited()) throw runnerFail('did_not_start');
  };

  try {
    while (Date.now() < deadline) {
      await checkStartupState();
      try {
        const res = await fetchImpl(healthUrl, { signal: deadlineController.signal });
        if (res.status === 200) {
          let closing = false;
          return {
            kind: 'llama-server',
            baseUrl,
            apiKey,
            isAlive: () => !closing && !tracked.isExited(),
            async stop(): Promise<void> {
              closing = true;
              await tracked.terminate(connectMs);
            },
          };
        }
      } catch {
        // Still starting up.
      }
      await checkStartupState();
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepUntilEvent(Math.min(remaining, pollIntervalMs), signal, tracked.exitPromise);
    }
    await tracked.terminate(connectMs);
    throw runnerFail('did_not_start', undefined, { waitMs: connectMs });
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}
