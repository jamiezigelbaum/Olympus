// Built-in local runner launchers: framed stdio embed helper and loopback llama-server.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { EmbedJobInput, EmbedJobOutput, ModelSpec } from '@olympus/memory-core';
import {
  allocateLoopbackPort,
  localCancel,
  localErr,
  parseFramedMessage,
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
    text: item.text ?? '',
    ...(item.image_path !== undefined ? { image: item.image_path } : {}),
    ...(bytes !== null ? { image_bytes: bytes.toString('base64') } : {}),
    ...(item.task !== undefined ? { task: item.task } : {}),
  };
}

interface PendingEmbedRequest {
  readonly ids: readonly string[];
  readonly onProgress?: () => void;
  resolve(output: EmbedJobOutput): void;
  reject(err: Error): void;
}

export function spawnStdioEmbedRunner(
  command: readonly string[],
  spec: ModelSpec,
  connectMs: number,
  signal?: AbortSignal,
  onChildSpawned?: (tracked: TrackedChild) => void,
): Promise<EmbedRunnerHandle> {
  if (signal?.aborted) return Promise.reject(localCancel(spec, signal.reason));
  const [bin, ...args] = command;
  if (!bin) {
    const msg = `No embed helper configured for "${spec.short_name}"`;
    return Promise.reject(localErr('unavailable', spec, false, msg));
  }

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
    let startupFatal: string | null = null;
    const pending = new Map<number, PendingEmbedRequest>();

    const isAlive = (): boolean => !closing && !tracked.isExited();
    const failAll = (err: Error): void => {
      for (const req of pending.values()) req.reject(err);
      pending.clear();
    };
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
    const failProcess = (startupRetryable: boolean, message: string, cause?: unknown): void => {
      if (!ready) {
        failStartup(localErr('unavailable', spec, startupRetryable, message, cause));
        return;
      }
      closing = true;
      rl.close();
      failAll(localErr('provider_error', spec, true, message, cause));
    };
    const abortStart = (err: Error): void => {
      if (ready) return;
      closing = true;
      void tracked.terminate(connectMs);
      failStartup(err);
    };
    const onStartAbort = (): void => abortStart(localCancel(spec, signal?.reason));

    signal?.addEventListener('abort', onStartAbort, { once: true });
    const startupTimer = setTimeout(() => {
      const msg = `Embed helper timed out after ${connectMs}ms`;
      abortStart(localErr('unavailable', spec, true, msg));
    }, connectMs);
    unrefTimer(startupTimer);

    child.stdin?.on('error', (err) => {
      if (startupFatal !== null) return;
      failProcess(true, `Embed helper stdin failed: ${err.message}`, err);
    });
    child.on('error', (err) => {
      if (startupFatal !== null) return;
      failProcess(false, `Embed helper failed: ${err.message}`, err);
    });
    child.on('close', (code, sig) => {
      if (startupFatal !== null) return;
      const detail = code !== null ? `code ${String(code)}` : `signal ${String(sig)}`;
      failProcess(true, `Embed helper exited (${detail})`);
    });

    const handle: EmbedRunnerHandle = {
      kind: 'embed-stdio',
      isAlive,
      embed(input, callSig, onProgress) {
        if (callSig?.aborted) return Promise.reject(localCancel(spec, callSig.reason));
        if (!isAlive()) {
          const msg = `Embed helper is no longer running for "${spec.short_name}"`;
          return Promise.reject(localErr('unavailable', spec, true, msg));
        }
        const id = nextId++;
        const payload = { id, items: input.items.map(encodeEmbedItem) };
        return new Promise<EmbedJobOutput>((res, rej) => {
          const onAbort = (): void => {
            pending.delete(id);
            if (supportsCancel && isAlive()) {
              try {
                child.stdin!.write(`${JSON.stringify({ cancel: id })}\n`);
              } catch {
                killHelper();
              }
            } else {
              killHelper();
            }
            rej(localCancel(spec, callSig?.reason));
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
          } catch (err) {
            pending.delete(id);
            callSig?.removeEventListener('abort', onAbort);
            const msg = err instanceof Error ? err.message : String(err);
            rej(localErr('unavailable', spec, true, `Failed to write embed request: ${msg}`, err));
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
          const fatalReason = msg.fatal;
          startupFatal = fatalReason;
          closing = true;
          clearTimeout(startupTimer);
          signal?.removeEventListener('abort', onStartAbort);
          void tracked.terminate(connectMs).finally(() => {
            failStartup(localErr('unavailable', spec, false, `Embed helper fatal: ${fatalReason}`));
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
        req.reject(localErr('provider_error', spec, false, msg.error));
        return;
      }
      if (
        typeof msg.vectors !== 'string' ||
        typeof msg.dimension !== 'number' ||
        !Number.isInteger(msg.dimension) ||
        msg.dimension <= 0
      ) {
        req.reject(localErr('bad_output', spec, false, 'Embed helper returned malformed vectors'));
        return;
      }
      const raw = Buffer.from(msg.vectors, 'base64');
      const dim = msg.dimension;
      const stride = dim * Float32Array.BYTES_PER_ELEMENT;
      if (raw.byteLength < req.ids.length * stride) {
        req.reject(localErr('bad_output', spec, false, 'Embed helper returned truncated vectors'));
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
  if (signal?.aborted) throw localCancel(spec, signal.reason);
  const port = await allocateLoopbackPort();
  const apiKey = randomUUID().replace(/-/g, '');
  const args = [
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--model',
    modelPath,
    '--api-key',
    apiKey,
    ...(spec.context_window ? ['--ctx-size', String(spec.context_window)] : []),
  ];
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr?.resume();
  const tracked = trackChildProcess(child);
  onChildSpawned?.(tracked);

  let spawnError: Error | null = null;
  child.once('error', (err) => {
    spawnError = err;
  });

  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const healthUrl = `http://127.0.0.1:${port}/health`;
  const deadline = Date.now() + connectMs;
  const pollIntervalMs = Math.min(connectMs, startPollMs);
  const deadlineController = new AbortController();
  const onAbort = (): void => deadlineController.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const deadlineTimer = setTimeout(
    () => deadlineController.abort(new Error('Connect deadline exceeded')),
    connectMs,
  );
  unrefTimer(deadlineTimer);

  const checkStartupState = async (): Promise<void> => {
    if (signal?.aborted) {
      await tracked.terminate(connectMs);
      throw localCancel(spec, signal.reason);
    }
    if (tracked.isExited()) {
      const detail = spawnError
        ? `failed to start: ${spawnError.message}`
        : `exited during startup (code ${String(child.exitCode)})`;
      throw localErr('unavailable', spec, false, `llama-server ${detail}`, spawnError ?? undefined);
    }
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
    const msg = `llama-server did not become healthy within ${connectMs}ms`;
    throw localErr('unavailable', spec, true, msg);
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}
