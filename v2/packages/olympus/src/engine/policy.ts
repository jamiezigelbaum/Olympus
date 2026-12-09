// Owner policy.json read and crash-safe serialized writes (Plan 3.3, 6, P17, P21, Wall 2).

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  OWNER_TAP_TO_RAISE_LIMITS,
  type ApprovedLimitRaises,
  type LimitName,
} from '@olympus/memory-core';
import type { EnginePolicy, PolicyReader, SecureSendMode } from '../contracts.ts';

const OWNER_FILE_MODE = 0o600; // number-ok: POSIX owner-only file mode
const OWNER_DIR_MODE = 0o700; // number-ok: POSIX owner-only directory mode

export interface PolicyPatch {
  readonly policy_prompt?: string;
  readonly secure_send_mode?: SecureSendMode;
  readonly owner_direct_send_target?: string | null;
  readonly spending_caps_microusd?: Readonly<Record<string, number>>;
  readonly approved_limit_raises?: ApprovedLimitRaises;
}

export type PolicyStep<R> =
  | { readonly write: false; readonly result: R }
  | {
      readonly write: true;
      readonly patch: PolicyPatch;
      readonly afterWrite?: (next: EnginePolicy) => Promise<void> | void;
      readonly result: R;
    };

export interface PolicyStore extends PolicyReader {
  readonly filePath: string;
  /** Runs a decision and its guarded write as one serialized step (Wall 2). */
  transact<R>(fn: (current: EnginePolicy) => Promise<PolicyStep<R>> | PolicyStep<R>): Promise<R>;
}

/** Crash-safe write: sibling temp file, fsync file, atomic rename, best-effort dir fsync. */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: OWNER_DIR_MODE });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tmpPath, 'wx', OWNER_FILE_MODE);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await handle.close();
  await rename(tmpPath, filePath);
  try {
    const dirHandle = await open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Platforms disallowing directory fsync still guarantee file data + atomic rename.
  }
}

export function defaultPolicy(nowMs: number): EnginePolicy {
  return Object.freeze({
    version: 1,
    policy_prompt: '',
    secure_send_mode: 'send_it',
    owner_direct_send_target: null,
    spending_caps_microusd: Object.freeze({}),
    approved_limit_raises: Object.freeze({}),
    updated_at: nowMs,
  });
}

function validateIntMap(raw: unknown, label: string): Record<string, number> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid policy.${label}`);
  }
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
      throw new Error(`Invalid policy.${label}["${key}"]`);
    }
    out[key] = val;
  }
  return out;
}

function parsePolicy(raw: unknown, fallbackNow: number): EnginePolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid policy.json');
  }
  const obj = raw as Record<string, unknown>;
  const mode = obj.secure_send_mode ?? 'send_it';
  if (mode !== 'send_it' && mode !== 'ask_me_first') {
    throw new Error(`Invalid secure_send_mode: ${String(mode)}`);
  }
  const prompt = obj.policy_prompt ?? '';
  const target = obj.owner_direct_send_target ?? null;
  if (typeof prompt !== 'string' || (target !== null && typeof target !== 'string')) {
    throw new Error('Invalid policy fields');
  }
  const caps = validateIntMap(obj.spending_caps_microusd, 'spending_caps_microusd');
  const raises: Partial<Record<LimitName, number>> = {};
  for (const [key, val] of Object.entries(
    validateIntMap(obj.approved_limit_raises, 'approved_limit_raises'),
  )) {
    if (!OWNER_TAP_TO_RAISE_LIMITS.has(key as LimitName)) {
      throw new Error(`Invalid approved_limit_raises key: ${key}`);
    }
    raises[key as LimitName] = val;
  }
  const updatedAt =
    typeof obj.updated_at === 'number' && Number.isFinite(obj.updated_at)
      ? obj.updated_at
      : fallbackNow;
  return Object.freeze({
    version: 1,
    policy_prompt: prompt,
    secure_send_mode: mode,
    owner_direct_send_target: target,
    spending_caps_microusd: Object.freeze(caps),
    approved_limit_raises: Object.freeze(raises),
    updated_at: updatedAt,
  });
}

function applyPatch(current: EnginePolicy, patch: PolicyPatch, now: number): EnginePolicy {
  return parsePolicy(
    {
      version: 1,
      policy_prompt: patch.policy_prompt ?? current.policy_prompt,
      secure_send_mode: patch.secure_send_mode ?? current.secure_send_mode,
      owner_direct_send_target:
        patch.owner_direct_send_target !== undefined
          ? patch.owner_direct_send_target
          : current.owner_direct_send_target,
      spending_caps_microusd: patch.spending_caps_microusd
        ? { ...current.spending_caps_microusd, ...patch.spending_caps_microusd }
        : current.spending_caps_microusd,
      approved_limit_raises: patch.approved_limit_raises
        ? { ...current.approved_limit_raises, ...patch.approved_limit_raises }
        : current.approved_limit_raises,
      updated_at: now,
    },
    now,
  );
}

export async function createPolicyStore(
  dataDir: string,
  nowMs: () => number = Date.now,
): Promise<PolicyStore> {
  const filePath = join(dataDir, 'policy.json');
  let current = defaultPolicy(nowMs());
  let chain: Promise<void> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  try {
    current = parsePolicy(JSON.parse(await readFile(filePath, 'utf8')), nowMs());
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
  }

  return {
    filePath,
    get: () => current,
    transact: <R>(fn: (cur: EnginePolicy) => Promise<PolicyStep<R>> | PolicyStep<R>): Promise<R> =>
      serialize(async () => {
        const step = await fn(current);
        if (!step.write) return step.result;
        const next = applyPatch(current, step.patch, nowMs());
        await writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
        current = next;
        if (step.afterWrite) await step.afterWrite(next);
        return step.result;
      }),
  };
}
