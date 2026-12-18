// Local helper table, helper process launcher, and capture-mode supervisor
// (Plan 9, L0 Amendment 17 & item 10(f)).
// The ONE file that starts helper programs and keeps capture mode running per linked account.

import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { accountHelperFolder } from '../account-files.ts';
import type { ConnectorHelperRunResult, SourceDescriptor } from '../contracts/connector.ts';
import type { Limits } from '../limits.ts';
import type { Account } from '../types.ts';
import { walkPathUnderDataDir } from '../layout-walk.ts';

export interface HelperActionSpec {
  readonly args: readonly string[];
  readonly wait: boolean;
  readonly envFromConfig?: Readonly<Record<string, string>>;
}

export interface HelperProgramSpec {
  readonly program: string;
  readonly stateDirEnv?: string;
  readonly actions: Readonly<Record<string, HelperActionSpec>>;
}

export type HelperTable = Readonly<Record<string, HelperProgramSpec>>;

export type CaptureHelperStatus = 'running' | 'no_chats_chosen' | 'retrying' | 'parked' | 'stopped';

const HELPER_STOP_GRACE_MS = 3_000;

function parseConfigObject(configJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(configJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildActionEnv(
  spec: HelperProgramSpec,
  action: HelperActionSpec,
  rootReal: string,
  configJson: string,
): { readonly env: Record<string, string>; readonly missingRequired: boolean } {
  const env: Record<string, string> = {};
  if (spec.stateDirEnv) env[spec.stateDirEnv] = rootReal;
  let missingRequired = false;
  if (action.envFromConfig) {
    const cfg = parseConfigObject(configJson);
    for (const [cfgKey, envVar] of Object.entries(action.envFromConfig)) {
      const raw = cfg[cfgKey];
      if (typeof raw === 'string' && raw.trim().length > 0) env[envVar] = raw.trim();
      else missingRequired = true;
    }
  }
  return { env, missingRequired };
}

async function stopChildProcess(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', done);
    child.once('close', done);
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        done();
      }
    }, graceMs);
    try {
      child.kill('SIGTERM');
    } catch {
      done();
    }
  });
}

function spawnHelperProcess(
  program: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
): ChildProcess {
  return spawn(program, [...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export async function runHelperAction(opts: {
  readonly spec: HelperProgramSpec;
  readonly actionName: string;
  readonly rootReal: string;
  readonly configJson: string;
  readonly limits: Limits;
  readonly signal: AbortSignal;
  readonly onDetachedStart?: (child: ChildProcess) => void;
}): Promise<ConnectorHelperRunResult> {
  const { spec, actionName, rootReal, configJson, limits, signal } = opts;
  if (!Object.hasOwn(spec.actions, actionName)) {
    return { outcome: 'item_bad', message: 'unknown helper action' };
  }
  const action = spec.actions[actionName]!;
  if (signal.aborted) return { outcome: 'transient', message: 'helper cancelled' };
  const { env } = buildActionEnv(spec, action, rootReal, configJson);

  let child: ChildProcess;
  try {
    child = spawnHelperProcess(spec.program, action.args, rootReal, env);
  } catch {
    return { outcome: 'transient', message: 'failed to start helper' };
  }

  if (!action.wait) {
    return new Promise<ConnectorHelperRunResult>((resolve) => {
      let settled = false;
      const finish = (res: ConnectorHelperRunResult): void => {
        if (settled) return;
        settled = true;
        resolve(res);
      };
      child.once('error', () => finish({ outcome: 'transient', message: 'helper spawn failed' }));
      child.once('spawn', () => {
        opts.onDetachedStart?.(child);
        finish({ outcome: 'ok', exit_code: null, output: '' });
      });
    });
  }

  return new Promise<ConnectorHelperRunResult>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let stopping = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (res: ConnectorHelperRunResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const killAndFinish = (outcome: 'transient' | 'item_bad', message: string): void => {
      if (stopping || settled) return;
      stopping = true;
      if (timer !== undefined) clearTimeout(timer);
      void stopChildProcess(child, HELPER_STOP_GRACE_MS).finally(() =>
        finish({ outcome, message }),
      );
    };
    const resetStall = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(
        () => killAndFinish('transient', 'helper stalled'),
        limits.HELPER_COMMAND_STALL_MS,
      );
    };
    const onAbort = (): void => killAndFinish('transient', 'helper cancelled');
    signal.addEventListener('abort', onAbort, { once: true });
    resetStall();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stopping || settled) return;
      resetStall();
      totalBytes += chunk.byteLength;
      if (totalBytes > limits.EXTRACT_MAX_FILE_BYTES) {
        killAndFinish('item_bad', 'helper output exceeded EXTRACT_MAX_FILE_BYTES');
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on('data', () => {
      if (stopping || settled) return;
      resetStall();
    });
    child.once('error', () => {
      if (!stopping) finish({ outcome: 'transient', message: 'helper process error' });
    });
    child.once('close', (code) => {
      if (stopping) return;
      finish({
        outcome: 'ok',
        exit_code: code ?? 1,
        output: Buffer.concat(chunks, totalBytes).toString('utf8'),
      });
    });
  });
}

interface CaptureSlot {
  child: ChildProcess | null;
  envKey: string;
  attempts: number;
  status: CaptureHelperStatus;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  stopping: boolean;
}

export interface HelperSupervisor {
  reconcileAccount(account: Account, descriptor: SourceDescriptor | undefined): Promise<void>;
  reconcileAll(
    accounts: readonly Account[],
    findDescriptor: (sourceId: string) => SourceDescriptor | undefined,
    signal?: AbortSignal,
  ): Promise<void>;
  stopAccount(accountId: string): Promise<void>;
  trackDetached(child: ChildProcess): void;
  getCaptureStatus(accountId: string): CaptureHelperStatus;
  stopAll(): Promise<void>;
}

export function createHelperSupervisor(opts: {
  readonly dataDir?: string;
  readonly helpers?: HelperTable;
  readonly limits: Limits;
}): HelperSupervisor {
  const slots = new Map<string, CaptureSlot>();
  const detached = new Set<ChildProcess>();
  let closed = false;

  async function stopSlot(accountId: string, nextStatus: CaptureHelperStatus): Promise<void> {
    const slot = slots.get(accountId);
    if (!slot) return;
    if (slot.retryTimer !== undefined) {
      clearTimeout(slot.retryTimer);
      slot.retryTimer = undefined;
    }
    const child = slot.child;
    slot.child = null;
    slot.stopping = true;
    slot.status = nextStatus;
    if (child) await stopChildProcess(child, HELPER_STOP_GRACE_MS);
  }

  function launchCapture(
    accountId: string,
    spec: HelperProgramSpec,
    action: HelperActionSpec,
    rootReal: string,
    env: Record<string, string>,
    envKey: string,
    attempts: number,
  ): void {
    const slot: CaptureSlot = {
      child: null,
      envKey,
      attempts,
      status: 'running',
      retryTimer: undefined,
      stopping: false,
    };
    slots.set(accountId, slot);
    const child = spawnHelperProcess(spec.program, action.args, rootReal, env);
    slot.child = child;
    const launchedAt = Date.now();
    // Always drain stdout/stderr pipes on long-running capture daemons so kernel 64 KiB
    // pipe buffers can never deadlock the helper process.
    child.stdout?.resume();
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrTail = (stderrTail + s).slice(-1_024); // number-ok: bounded stderr tail for crash diagnostics
    });
    const onEnd = (): void => {
      if (slot.child !== child) return;
      slot.child = null;
      if (closed || slot.stopping) return;
      const healthyUptimeMs = opts.limits.WORK_RETRY_BASE_MS * 2; // number-ok: reset backoff counter after sustained uptime
      const baseAttempts = Date.now() - launchedAt >= healthyUptimeMs ? 0 : slot.attempts;
      const nextAttempts = baseAttempts + 1;
      slot.attempts = nextAttempts;
      if (stderrTail.trim()) {
        console.error(
          `[olympus-helper] capture "${spec.program}" exited (attempt ${nextAttempts}): ${stderrTail.trim()}`,
        );
      }
      if (nextAttempts >= opts.limits.WORK_MAX_ATTEMPTS) {
        slot.status = 'parked';
        return;
      }
      slot.status = 'retrying';
      const delay = Math.min(
        opts.limits.WORK_RETRY_MAX_MS,
        opts.limits.WORK_RETRY_BASE_MS * 2 ** (nextAttempts - 1),
      );
      slot.retryTimer = setTimeout(() => {
        slot.retryTimer = undefined;
        if (closed || slot.stopping || slots.get(accountId) !== slot) return;
        launchCapture(accountId, spec, action, rootReal, env, envKey, nextAttempts);
      }, delay);
    };
    child.once('error', onEnd);
    child.once('exit', onEnd);
  }

  return {
    async reconcileAccount(account, descriptor) {
      if (closed || !opts.dataDir || !opts.helpers || !descriptor?.local) return;
      const helperName = descriptor.local.helper;
      const spec = Object.hasOwn(opts.helpers, helperName) ? opts.helpers[helperName] : undefined;
      const capture =
        spec && Object.hasOwn(spec.actions, 'capture') ? spec.actions.capture : undefined;
      if (!spec || !capture) return;
      if (account.status === 'paused' || account.status === 'auth_error') {
        await stopSlot(account.id, 'stopped');
        return;
      }
      const helperDir = accountHelperFolder(opts.dataDir, account.id);
      const rootCheck = walkPathUnderDataDir(opts.dataDir, helperDir, {
        createDirs: true,
        leaf: 'dir',
      });
      if (!rootCheck.ok) {
        await stopSlot(account.id, 'stopped');
        throw new Error(rootCheck.failure.message);
      }
      const handoverCheck = walkPathUnderDataDir(
        opts.dataDir,
        join(helperDir, ...descriptor.local.handover.split('/')),
        { createDirs: false, leaf: 'dir-or-missing' },
      );
      if (!handoverCheck.ok) {
        await stopSlot(account.id, 'stopped');
        throw new Error(handoverCheck.failure.message);
      }
      const rootReal = rootCheck.fullPath;
      const { env, missingRequired } = buildActionEnv(spec, capture, rootReal, account.config_json);
      const hasConfigKeys =
        capture.envFromConfig !== undefined && Object.keys(capture.envFromConfig).length > 0;
      const existing = slots.get(account.id);
      if (!hasConfigKeys || missingRequired) {
        if (existing) await stopSlot(account.id, 'no_chats_chosen');
        else {
          slots.set(account.id, {
            child: null,
            envKey: '',
            attempts: 0,
            status: 'no_chats_chosen',
            retryTimer: undefined,
            stopping: false,
          });
        }
        return;
      }
      const envKey = JSON.stringify(
        Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      if (
        existing &&
        existing.envKey === envKey &&
        (existing.child !== null || existing.status === 'retrying' || existing.status === 'parked')
      ) {
        return;
      }
      if (existing) await stopSlot(account.id, 'stopped');
      launchCapture(account.id, spec, capture, rootReal, env, envKey, 0);
    },

    async reconcileAll(accounts, findDescriptor, signal) {
      closed = false;
      for (const account of accounts) {
        if (signal?.aborted) return;
        await this.reconcileAccount(account, findDescriptor(account.source));
      }
    },

    async stopAccount(accountId) {
      await stopSlot(accountId, 'stopped');
    },

    trackDetached(child) {
      detached.add(child);
      const cleanup = (): void => {
        detached.delete(child);
      };
      child.once('exit', cleanup);
      child.once('error', cleanup);
    },

    getCaptureStatus(accountId) {
      return slots.get(accountId)?.status ?? 'stopped';
    },

    async stopAll() {
      closed = true;
      await Promise.all([
        ...[...slots.keys()].map((id) => stopSlot(id, 'stopped')),
        ...[...detached].map((child) => stopChildProcess(child, HELPER_STOP_GRACE_MS)),
      ]);
      detached.clear();
    },
  };
}
