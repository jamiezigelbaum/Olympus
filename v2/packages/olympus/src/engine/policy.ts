// Owner policy.json read and crash-safe serialized writes (Plan 3.3, 6, P17, P21, Wall 2).

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  type ApprovedLimitRaises,
  type LimitName,
  OWNER_TAP_TO_RAISE_LIMITS,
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

function damagedPolicy(filePath: string, reason: string, cause?: unknown): Error {
  return new Error(
    `Damaged policy file ${filePath}: ${reason}. Repair or restore it before starting the engine.`,
    cause !== undefined ? { cause } : undefined,
  );
}

function validateIntMap(raw: unknown, label: string, filePath: string): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw damagedPolicy(filePath, `missing or invalid "${label}"`);
  }
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
      throw damagedPolicy(filePath, `invalid "${label}[${key}]"`);
    }
    out[key] = val;
  }
  return out;
}

function parsePolicy(raw: unknown, filePath: string): EnginePolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw damagedPolicy(filePath, 'expected a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw damagedPolicy(filePath, `unsupported or missing version (${String(obj.version)})`);
  }
  if (typeof obj.policy_prompt !== 'string') {
    throw damagedPolicy(filePath, 'missing or invalid "policy_prompt"');
  }
  if (obj.secure_send_mode !== 'send_it' && obj.secure_send_mode !== 'ask_me_first') {
    throw damagedPolicy(filePath, `missing or invalid "secure_send_mode"`);
  }
  if (
    !('owner_direct_send_target' in obj) ||
    (obj.owner_direct_send_target !== null && typeof obj.owner_direct_send_target !== 'string')
  ) {
    throw damagedPolicy(filePath, 'missing or invalid "owner_direct_send_target"');
  }
  const caps = validateIntMap(obj.spending_caps_microusd, 'spending_caps_microusd', filePath);
  const raises: Partial<Record<LimitName, number>> = {};
  for (const [key, val] of Object.entries(
    validateIntMap(obj.approved_limit_raises, 'approved_limit_raises', filePath),
  )) {
    if (!OWNER_TAP_TO_RAISE_LIMITS.has(key as LimitName)) {
      throw damagedPolicy(filePath, `unknown approved_limit_raises key "${key}"`);
    }
    raises[key as LimitName] = val;
  }
  if (typeof obj.updated_at !== 'number' || !Number.isFinite(obj.updated_at)) {
    throw damagedPolicy(filePath, 'missing or invalid "updated_at"');
  }
  return Object.freeze({
    version: 1,
    policy_prompt: obj.policy_prompt,
    secure_send_mode: obj.secure_send_mode,
    owner_direct_send_target: obj.owner_direct_send_target,
    spending_caps_microusd: Object.freeze(caps),
    approved_limit_raises: Object.freeze(raises),
    updated_at: obj.updated_at,
  });
}

function applyPatch(
  current: EnginePolicy,
  patch: PolicyPatch,
  now: number,
  filePath: string,
): EnginePolicy {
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
    filePath,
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

  let rawText: string | null = null;
  try {
    rawText = await readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') {
      throw damagedPolicy(filePath, err instanceof Error ? err.message : String(err), err);
    }
  }
  if (rawText !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw damagedPolicy(filePath, 'invalid JSON', err);
    }
    current = parsePolicy(parsed, filePath);
  }

  return {
    filePath,
    get: () => current,
    transact: <R>(fn: (cur: EnginePolicy) => Promise<PolicyStep<R>> | PolicyStep<R>): Promise<R> =>
      serialize(async () => {
        const step = await fn(current);
        if (!step.write) return step.result;
        const next = applyPatch(current, step.patch, nowMs(), filePath);
        await writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
        current = next;
        if (step.afterWrite) await step.afterWrite(next);
        return step.result;
      }),
  };
}
