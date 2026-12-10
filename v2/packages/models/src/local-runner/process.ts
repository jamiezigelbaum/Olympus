// Child process tracking, RFC 7464 stdout framing, and shared local-runner helpers.

import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { ModelErrorDetail, ModelErrorNumbers } from '../codecs.ts';
import { safeInstanceOf } from '../err-msg.ts';

export const FRAME_SEPARATOR = '\x1e';

export type LocalRunnerCause =
  | 'did_not_start'
  | 'exited_after_request'
  | 'reply_error'
  | 'reply_unreadable'
  | 'cancelled';

export class LocalRunnerFailure extends Error {
  readonly runnerCause: LocalRunnerCause;
  readonly detail?: ModelErrorDetail;
  readonly nums?: ModelErrorNumbers;
  constructor(runnerCause: LocalRunnerCause, detail?: ModelErrorDetail, nums?: ModelErrorNumbers) {
    super(detail ?? runnerCause);
    this.runnerCause = runnerCause;
    this.detail = detail;
    this.nums = nums;
  }
}

export const isLocalRunnerFailure = (err: unknown): err is LocalRunnerFailure =>
  safeInstanceOf(err, LocalRunnerFailure);
export const runnerFail = (
  cause: LocalRunnerCause,
  detail?: ModelErrorDetail,
  nums?: ModelErrorNumbers,
) => new LocalRunnerFailure(cause, detail, nums);
export const runnerCancel = () => new LocalRunnerFailure('cancelled');

export interface TrackedChild {
  readonly child: ChildProcess;
  readonly exitPromise: Promise<void>;
  isExited(): boolean;
  terminate(graceMs: number): Promise<void>;
}

export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && 'unref' in timer) timer.unref();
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

export async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  promise.catch(() => undefined);
  if (signal.aborted) {
    onAbort?.();
    throw signal.reason;
  }
  let onSignal: (() => void) | undefined;
  const aborted = new Promise<never>((_, rej) => {
    onSignal = () => {
      onAbort?.();
      rej(signal.reason);
    };
    signal.addEventListener('abort', onSignal, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onSignal) signal.removeEventListener('abort', onSignal);
  }
}

export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return raceAbort(promise, signal).catch((err) => {
    throw signal.aborted ? runnerCancel() : err;
  });
}
