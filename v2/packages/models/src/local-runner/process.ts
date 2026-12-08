// Child process tracking, RFC 7464 stdout framing, and shared local-runner helpers.

import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import {
  ModelCallError,
  type ModelCallErrorKind,
  type ModelSpec,
} from '@olympus/memory-core';

export const FRAME_SEPARATOR = '\x1e';

export interface TrackedChild {
  readonly child: ChildProcess;
  readonly exitPromise: Promise<void>;
  isExited(): boolean;
  terminate(graceMs: number): Promise<void>;
}

export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && 'unref' in timer) timer.unref();
}

export function localErr(
  kind: ModelCallErrorKind,
  spec: ModelSpec,
  retryable: boolean,
  message: string,
  cause?: unknown,
): ModelCallError {
  return new ModelCallError(message, {
    kind,
    provider: 'local',
    model_short_name: spec.short_name,
    retryable,
    cause,
  });
}

export function localCancel(spec: ModelSpec, cause?: unknown): ModelCallError {
  const msg = `Model call cancelled (local/${spec.short_name})`;
  return localErr('cancelled', spec, false, msg, cause);
}

export function trackChildProcess(child: ChildProcess): TrackedChild {
  let exited = child.exitCode !== null || child.signalCode !== null;
  const exitPromise = new Promise<void>((resolve) => {
    if (exited) {
      resolve();
      return;
    }
    const finish = (): void => {
      if (exited) return;
      exited = true;
      resolve();
    };
    child.once('exit', finish);
    child.once('close', finish);
    child.once('error', () => {
      if (child.pid === undefined) finish();
    });
  });

  const isExited = (): boolean => exited || child.exitCode !== null || child.signalCode !== null;
  const sendSignal = (sig: NodeJS.Signals): void => {
    try {
      child.kill(sig);
    } catch {
      // Process already exited.
    }
  };

  const terminate = async (graceMs: number): Promise<void> => {
    if (isExited()) {
      await exitPromise;
      return;
    }
    sendSignal('SIGTERM');
    const killTimer = setTimeout(() => {
      if (!isExited()) sendSignal('SIGKILL');
    }, graceMs);
    unrefTimer(killTimer);
    try {
      await exitPromise;
    } finally {
      clearTimeout(killTimer);
    }
  };

  return { child, exitPromise, isExited, terminate };
}

/** Parses one RFC 7464 JSON Text Sequence record; unframed stdout lines are log lines. */
export function parseFramedMessage(line: string): Record<string, unknown> | null {
  const sep = line.lastIndexOf(FRAME_SEPARATOR);
  if (sep === -1) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(sep + 1));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

export function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function sleepUntilEvent(
  ms: number,
  signal: AbortSignal | undefined,
  exitPromise: Promise<void>,
): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    unrefTimer(timer);
    signal?.addEventListener('abort', done, { once: true });
    void exitPromise.then(done);
  });
}

export function raceWithAbort<T>(
  promise: Promise<T>,
  spec: ModelSpec,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(localCancel(spec, signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(localCancel(spec, signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
