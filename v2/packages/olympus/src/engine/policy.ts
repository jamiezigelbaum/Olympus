// Owner policy.json read, crash-safe serialized writes, and limit approval reconciliation
// (Plan 3.3, 6, P17, P21, Wall 2).

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type Schema, Validator } from '@cfworker/json-schema';
import {
  type ApprovedLimitRaises,
  type LimitName,
  mergeLimitsOverrides,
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

export type HolderName = 'policy' | 'unlock' | 'limits';

export class DamagedHolderError extends Error {
  readonly code: `damaged_${HolderName}_holder`;

  constructor(holder: HolderName, filePath: string, reason: string, cause?: unknown) {
    super(
      `Damaged ${holder} file ${filePath}: ${reason}. Repair or remove it before starting the engine.`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'DamagedHolderError';
    this.code = `damaged_${holder}_holder`;
  }
}

export type HolderReadResult<T> =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly value: T; readonly rawText: string }
  | { readonly kind: 'damaged'; readonly error: DamagedHolderError };

export const NON_EMPTY_STR: Schema = { type: 'string', minLength: 1, pattern: '\\S' };
export const HEX_STR: Schema = { type: 'string', pattern: '^([0-9a-fA-F]{2})+$' };
const NON_NEG_INT: Schema = { type: 'integer', minimum: 0 };
export const sha256Hex = (raw: string): string =>
  createHash('sha256').update(raw, 'utf8').digest('hex');
export const safeEq = (a: Buffer, b: Buffer): boolean =>
  a.length === b.length && timingSafeEqual(a, b);
export const safeHexEq = (aHex: string, bHex: string): boolean =>
  safeEq(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));

export const strictObj = (properties: Readonly<Record<string, Schema>>): Schema => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties: { ...properties },
});

const schemaValidators = new WeakMap<Schema, Validator>();
export function validatorFor(schema: Schema): Validator {
  let validator = schemaValidators.get(schema);
  if (!validator) {
    validator = new Validator(schema, '7', true);
    schemaValidators.set(schema, validator);
  }
  return validator;
}

type BunYamlGlobal = { readonly Bun?: { readonly YAML?: { parse(text: string): unknown } } };

const isPlainMapping = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function parseHolderText(holder: HolderName, rawText: string): unknown {
  if (holder !== 'limits') return JSON.parse(rawText);
  const lines = rawText.split('\n');
  if (lines.every((line) => line.trim() === '' || line.trim().startsWith('#'))) return {};
  const yamlParser = (globalThis as BunYamlGlobal).Bun?.YAML;
  if (!yamlParser) throw new Error('YAML parser unavailable');
  return yamlParser.parse(rawText);
}

/** Single holder reader for policy.json, unlock.json, and limits.yaml (Fourteenth step). */
export async function readHolderFile<T>(
  holder: HolderName,
  filePath: string,
  schema: Schema,
): Promise<HolderReadResult<T>> {
  const damaged = (err: unknown): HolderReadResult<T> => ({
    kind: 'damaged',
    error: new DamagedHolderError(
      holder,
      filePath,
      err instanceof Error ? err.message : String(err),
      err instanceof Error ? err : undefined,
    ),
  });
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) return damaged('not a regular file');
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return { kind: 'absent' };
    return damaged(err);
  }
  try {
    const handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let rawText: string;
    try {
      if (!(await handle.stat()).isFile()) return damaged('not a regular file');
      rawText = await handle.readFile({ encoding: 'utf8' });
    } finally {
      await handle.close();
    }
    if (rawText.trim().length === 0) return damaged('empty file');
    const parsed = parseHolderText(holder, rawText);
    if (!isPlainMapping(parsed)) return damaged('root must be a mapping');
    const res = validatorFor(schema).validate(parsed);
    if (!res.valid) return damaged(res.errors[0]?.error ?? 'invalid shape');
    return { kind: 'ok', value: parsed as T, rawText };
  } catch (err) {
    return damaged(err);
  }
}

export const LIMITS_SCHEMA: Schema = {
  type: 'object',
  additionalProperties: false,
  properties: Object.fromEntries(
    mergeLimitsOverrides(undefined).entries.map((entry) => [entry.name, NON_NEG_INT]),
  ),
};

export async function readLimitsHolder(
  dataDir: string,
  approvedRaises: ApprovedLimitRaises,
): Promise<ResolvedLimits> {
  const res = await readHolderFile<Partial<Record<LimitName, number>>>(
    'limits',
    join(dataDir, 'limits.yaml'),
    LIMITS_SCHEMA,
  );
  if (res.kind === 'damaged') throw res.error;
  return mergeLimitsOverrides(res.kind === 'ok' ? res.value : undefined, approvedRaises);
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
    const cleanupErrs: unknown[] = [];
    const parts: string[] = [];
    const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
    const recordCleanup = (action: string, e: unknown): void => {
      cleanupErrs.push(e);
      parts.push(`${action} temp ${tmpPath}: ${msg(e)}`);
    };
    if (opened) await handle.close().catch((e: unknown) => recordCleanup('close', e));
    await unlink(tmpPath).catch((e: unknown) => {
      if ((e as { code?: unknown } | null)?.code !== 'ENOENT') recordCleanup('unlink', e);
    });
    if (cleanupErrs.length === 0) throw err;
    throw new AggregateError(
      [err, ...cleanupErrs],
      `${msg(err)} (cleanup failed: ${parts.join('; ')})`,
      { cause: err },
    );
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
  const limits = loadedLimits ?? (await readLimitsHolder(dataDir, current.approved_limit_raises));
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

const POLICY_SCHEMA: Schema = strictObj({
  version: { const: 1 },
  policy_prompt: { type: 'string' },
  secure_send_mode: { type: 'string', enum: ['send_it', 'ask_me_first'] },
  owner_direct_send_target: { type: ['string', 'null'] },
  spending_caps_microusd: { type: 'object', additionalProperties: NON_NEG_INT },
  approved_limit_raises: {
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(
      [...OWNER_TAP_TO_RAISE_LIMITS].map((name) => [name, NON_NEG_INT]),
    ),
  },
  updated_at: { type: 'number' },
});

const freezePolicy = (obj: EnginePolicy): EnginePolicy =>
  Object.freeze({
    ...obj,
    spending_caps_microusd: Object.freeze({ ...obj.spending_caps_microusd }),
    approved_limit_raises: Object.freeze({ ...obj.approved_limit_raises }),
  });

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
  const candidate = {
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
  };
  const res = validatorFor(POLICY_SCHEMA).validate(candidate);
  if (!res.valid || !Number.isFinite(candidate.updated_at)) {
    throw new DamagedHolderError('policy', filePath, res.errors[0]?.error ?? 'invalid policy');
  }
  return freezePolicy(candidate as EnginePolicy);
}

export async function createPolicyStore(
  dataDir: string,
  nowMs: () => number = Date.now,
): Promise<PolicyStore> {
  const filePath = join(dataDir, 'policy.json');
  const serialize = createSerialQueue();
  const loaded = await readHolderFile<EnginePolicy>('policy', filePath, POLICY_SCHEMA);
  if (loaded.kind === 'damaged') throw loaded.error;
  let current = loaded.kind === 'ok' ? freezePolicy(loaded.value) : defaultPolicy(nowMs());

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
