// Owner policy.json read, crash-safe serialized writes, and limit approval reconciliation
// (Plan 3.3, 6, P17, P21, Wall 2).

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  type ApprovedLimitRaises,
  type LimitName,
  loadLimitsFromDataDir,
  OWNER_TAP_TO_RAISE_LIMITS,
  type ResolvedLimits,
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
  readonly replace_approved_limit_raises?: boolean;
}

export type PolicyStep<R> =
  | { readonly write: false; readonly result: R }
  | {
      readonly write: true;
      readonly patch: PolicyPatch;
      readonly result: R;
    };

export type PolicyWriter = (patch: PolicyPatch) => Promise<EnginePolicy>;

export interface PolicyStore extends PolicyReader {
  readonly filePath: string;
  /** Runs a decision and its guarded write as one serialized step (Wall 2). */
  transact<R>(
    fn: (
      current: EnginePolicy,
      writePolicy: PolicyWriter,
    ) => Promise<PolicyStep<R>> | PolicyStep<R>,
  ): Promise<R>;
}

export function createSerialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<void> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

export async function readJsonFileOrNull(
  filePath: string,
  makeError: (reason: string, cause?: unknown) => Error,
): Promise<unknown | null> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return null;
    throw makeError(err instanceof Error ? err.message : String(err), err);
  }
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw makeError('invalid JSON', err);
  }
}

async function syncDir(dir: string): Promise<void> {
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

/** Crash-safe write: sibling temp file, fsync file, atomic rename, best-effort dir fsync. */
export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: OWNER_DIR_MODE });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tmpPath, 'wx', OWNER_FILE_MODE);
  let opened = true;
  try {
    await handle.writeFile(content);
    await handle.sync();
    opened = false;
    await handle.close();
    await rename(tmpPath, filePath);
  } catch (err) {
    const cleanupErrors: Array<{ readonly label: string; readonly error: unknown }> = [];
    if (opened) {
      try {
        await handle.close();
      } catch (e) {
        cleanupErrors.push({ label: `close temp ${tmpPath}`, error: e });
      }
    }
    try {
      await unlink(tmpPath);
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code !== 'ENOENT') {
        cleanupErrors.push({ label: `unlink temp ${tmpPath}`, error: e });
      }
    }
    if (cleanupErrors.length > 0) {
      const primaryMsg = err instanceof Error ? err.message : String(err);
      const parts = cleanupErrors.map(
        ({ label, error }) => `${label}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new AggregateError(
        [err, ...cleanupErrors.map((item) => item.error)],
        `${primaryMsg} (cleanup failed: ${parts.join('; ')})`,
        { cause: err },
      );
    }
    throw err;
  }
  await syncDir(dir);
}

/**
 * Computes the clamped approved_limit_raises map so no approval stands above its row's
 * value in force (or remains when the row is absent from limits.yaml or at/below default).
 * Returns null when policy.json already matches and needs no write.
 */
export function clampApprovedLimitRaises(
  current: ApprovedLimitRaises,
  limits: ResolvedLimits,
): ApprovedLimitRaises | null {
  const next: Partial<Record<LimitName, number>> = {};
  let changed = false;
  for (const [key, rawApproved] of Object.entries(current)) {
    if (rawApproved === undefined) continue;
    const name = key as LimitName;
    const entry = limits.entries.find((e) => e.name === name);
    if (!entry || !entry.overridden || entry.value <= entry.defaultValue) {
      changed = true;
      continue;
    }
    const clamped = Math.min(rawApproved, entry.value);
    if (clamped !== rawApproved) changed = true;
    next[name] = clamped;
  }
  return changed ? next : null;
}

/**
 * Lowers or removes any approval in policy.json that stands above its row's value in
 * limits.yaml (or whose row is not in the file). Must run inside the policy holder's step.
 */
export async function reconcileApprovedLimitRaises(
  dataDir: string,
  current: EnginePolicy,
  writePolicy: PolicyWriter,
  loadedLimits?: ResolvedLimits,
): Promise<ResolvedLimits> {
  const limits =
    loadedLimits ?? (await loadLimitsFromDataDir(dataDir, current.approved_limit_raises));
  const clamped = clampApprovedLimitRaises(current.approved_limit_raises, limits);
  if (clamped !== null) {
    await writePolicy({ approved_limit_raises: clamped, replace_approved_limit_raises: true });
  }
  return limits;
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
  const nextApproved = patch.approved_limit_raises
    ? patch.replace_approved_limit_raises
      ? { ...patch.approved_limit_raises }
      : { ...current.approved_limit_raises, ...patch.approved_limit_raises }
    : current.approved_limit_raises;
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
      approved_limit_raises: nextApproved,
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
  const serialize = createSerialQueue();
  const parsed = await readJsonFileOrNull(filePath, (reason, cause) =>
    damagedPolicy(filePath, reason, cause),
  );
  let current = parsed !== null ? parsePolicy(parsed, filePath) : defaultPolicy(nowMs());

  const writePolicy: PolicyWriter = async (patch) => {
    const next = applyPatch(current, patch, nowMs(), filePath);
    await writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
    current = next;
    return next;
  };

  return {
    filePath,
    get: () => current,
    transact: <R>(
      fn: (cur: EnginePolicy, write: PolicyWriter) => Promise<PolicyStep<R>> | PolicyStep<R>,
    ): Promise<R> =>
      serialize(async () => {
        const step = await fn(current, writePolicy);
        if (!step.write) return step.result;
        await writePolicy(step.patch);
        return step.result;
      }),
  };
}
