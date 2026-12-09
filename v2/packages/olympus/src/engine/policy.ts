// Owner policy.json read and crash-safe serialized writes (Plan 3.3, 6, P17, P21, Wall 2).

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  type ApprovedLimitRaises,
  type LimitName,
  OWNER_TAP_TO_RAISE_LIMITS,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type EnginePolicy,
  type PolicyReader,
  type SecureSendMode,
} from '../contracts.ts';

const OWNER_FILE_MODE = 0o600; // number-ok: POSIX owner-only file mode
const OWNER_DIR_MODE = 0o700; // number-ok: POSIX owner-only directory mode

export const SETTINGS_INTENT_FILE = 'settings-intent.json';

const KNOWN_SETTING_HOLDERS = new Set<string>(['policy.json', 'limits.yaml', 'unlock.json']);
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

interface IntentHolderEntry {
  readonly file: string;
  readonly previous_b64: string | null;
}

interface SettingsIntentRecord {
  readonly version: 1;
  readonly holders: readonly IntentHolderEntry[];
}

export interface PolicyPatch {
  readonly policy_prompt?: string;
  readonly secure_send_mode?: SecureSendMode;
  readonly owner_direct_send_target?: string | null;
  readonly spending_caps_microusd?: Readonly<Record<string, number>>;
  readonly approved_limit_raises?: ApprovedLimitRaises;
}

export interface HolderWrite {
  readonly filePath: string;
  readonly content: string | Uint8Array;
}

export type PolicyStep<R> =
  | { readonly write: false; readonly result: R }
  | {
      readonly write: true;
      readonly patch: PolicyPatch;
      readonly companionWrites?: readonly HolderWrite[];
      readonly commit?: (writes: readonly HolderWrite[]) => Promise<void>;
      readonly result: R;
    };

export interface PolicyStore extends PolicyReader {
  readonly filePath: string;
  /** Runs a decision and its guarded write as one serialized step (Wall 2). */
  transact<R>(fn: (current: EnginePolicy) => Promise<PolicyStep<R>> | PolicyStep<R>): Promise<R>;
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
    if (opened) await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await syncDir(dir);
}

async function readFileOrNull(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return null;
    throw err;
  }
}

async function unlinkIfExists(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
  }
}

async function restoreFile(filePath: string, previous: Buffer | null): Promise<void> {
  if (previous === null) {
    await unlinkIfExists(filePath);
    return;
  }
  await writeFileAtomic(filePath, previous);
}

function holderFileName(dataDir: string, filePath: string): string {
  const name = basename(filePath);
  if (!KNOWN_SETTING_HOLDERS.has(name) || join(dataDir, name) !== filePath) {
    throw new EngineApiError('internal_error', `Unexpected settings holder path: ${name}`);
  }
  return name;
}

function damagedIntent(filePath: string, reason: string, cause?: unknown): Error {
  return new Error(
    `Damaged settings intent file ${filePath}: ${reason}. Repair or restore the settings files before starting the engine.`,
    cause !== undefined ? { cause } : undefined,
  );
}

function parseIntentRecord(raw: unknown, filePath: string): SettingsIntentRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw damagedIntent(filePath, 'expected a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'version' && key !== 'holders') {
      throw damagedIntent(filePath, `unexpected field "${key}"`);
    }
  }
  if (obj.version !== 1) {
    throw damagedIntent(filePath, `unsupported or missing version (${String(obj.version)})`);
  }
  if (!Array.isArray(obj.holders) || obj.holders.length === 0) {
    throw damagedIntent(filePath, 'missing or empty "holders"');
  }
  const seen = new Set<string>();
  const holders: IntentHolderEntry[] = [];
  for (const entry of obj.holders) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw damagedIntent(filePath, 'invalid holder entry');
    }
    const item = entry as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (key !== 'file' && key !== 'previous_b64') {
        throw damagedIntent(filePath, `unexpected holder field "${key}"`);
      }
    }
    if (typeof item.file !== 'string' || !KNOWN_SETTING_HOLDERS.has(item.file)) {
      throw damagedIntent(filePath, `unknown holder "${String(item.file)}"`);
    }
    if (seen.has(item.file)) {
      throw damagedIntent(filePath, `duplicate holder "${item.file}"`);
    }
    if (
      item.previous_b64 !== null &&
      (typeof item.previous_b64 !== 'string' || !BASE64_RE.test(item.previous_b64))
    ) {
      throw damagedIntent(filePath, `invalid previous_b64 for "${item.file}"`);
    }
    seen.add(item.file);
    holders.push({ file: item.file, previous_b64: item.previous_b64 });
  }
  return { version: 1, holders };
}

/** Restores any interrupted or unrecovered multi-holder settings write before daemon start loads holders. */
export async function recoverPendingSettingsWrites(dataDir: string): Promise<boolean> {
  const intentPath = join(dataDir, SETTINGS_INTENT_FILE);
  let rawText: string | null = null;
  try {
    rawText = await readFile(intentPath, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') {
      throw damagedIntent(intentPath, err instanceof Error ? err.message : String(err), err);
    }
  }
  if (rawText === null) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw damagedIntent(intentPath, 'invalid JSON', err);
  }
  const record = parseIntentRecord(parsed, intentPath);
  for (const entry of record.holders) {
    const targetPath = join(dataDir, entry.file);
    const previous = entry.previous_b64 === null ? null : Buffer.from(entry.previous_b64, 'base64');
    await restoreFile(targetPath, previous);
  }
  await syncDir(dataDir);
  await unlinkIfExists(intentPath);
  await syncDir(dataDir);
  return true;
}

/**
 * Replaces one or more settings holder files atomically with crash recovery.
 * For multiple holders, durably saves the before-bytes in `settings-intent.json` before touching
 * any holder and unlinks it only after every holder is replaced (or cleanly rolled back).
 */
export async function commitHolderWrites(
  dataDir: string,
  writes: readonly HolderWrite[],
): Promise<void> {
  if (writes.length === 0) return;
  const intentPath = join(dataDir, SETTINGS_INTENT_FILE);
  if ((await readFileOrNull(intentPath)) !== null) {
    throw new EngineApiError(
      'internal_error',
      'Previous settings change is pending recovery on restart',
      { recovery_pending: true },
    );
  }
  if (writes.length === 1) {
    await writeFileAtomic(writes[0]!.filePath, writes[0]!.content);
    return;
  }
  const seen = new Set<string>();
  const snapshots: Array<{
    readonly file: string;
    readonly filePath: string;
    readonly previous: Buffer | null;
  }> = [];
  for (const w of writes) {
    const file = holderFileName(dataDir, w.filePath);
    if (seen.has(file)) {
      throw new EngineApiError('internal_error', `Duplicate settings holder: ${file}`);
    }
    seen.add(file);
    snapshots.push({ file, filePath: w.filePath, previous: await readFileOrNull(w.filePath) });
  }
  const intent: SettingsIntentRecord = {
    version: 1,
    holders: snapshots.map((s) => ({
      file: s.file,
      previous_b64: s.previous === null ? null : s.previous.toString('base64'),
    })),
  };
  await writeFileAtomic(intentPath, `${JSON.stringify(intent, null, 2)}\n`);

  const written: Array<{
    readonly file: string;
    readonly filePath: string;
    readonly previous: Buffer | null;
  }> = [];
  try {
    for (let i = 0; i < writes.length; i += 1) {
      const w = writes[i]!;
      await writeFileAtomic(w.filePath, w.content);
      written.push(snapshots[i]!);
    }
  } catch (writeErr) {
    const restoreErrors: unknown[] = [];
    for (let i = written.length - 1; i >= 0; i -= 1) {
      const s = written[i]!;
      try {
        await restoreFile(s.filePath, s.previous);
      } catch (restoreErr) {
        restoreErrors.push(restoreErr);
      }
    }
    if (restoreErrors.length > 0) {
      throw new EngineApiError(
        'internal_error',
        'Failed to save settings; recovery will complete on restart',
        { recovery_pending: true },
        {
          cause: new AggregateError(
            [writeErr, ...restoreErrors],
            'Multi-holder write and rollback failed',
          ),
        },
      );
    }
    try {
      await unlinkIfExists(intentPath);
      await syncDir(dataDir);
    } catch (cleanupErr) {
      throw new EngineApiError(
        'internal_error',
        'Failed to save settings; recovery will complete on restart',
        { recovery_pending: true },
        {
          cause: new AggregateError(
            [writeErr, cleanupErr],
            'Multi-holder write failed and intent cleanup failed',
          ),
        },
      );
    }
    throw new EngineApiError('internal_error', 'Failed to save settings', undefined, {
      cause: writeErr,
    });
  }

  try {
    await unlinkIfExists(intentPath);
    await syncDir(dataDir);
  } catch (cleanupErr) {
    throw new EngineApiError(
      'internal_error',
      'Failed to finalize settings; recovery will complete on restart',
      { recovery_pending: true },
      { cause: cleanupErr },
    );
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
        const writes: HolderWrite[] = [
          ...(step.companionWrites ?? []),
          { filePath, content: `${JSON.stringify(next, null, 2)}\n` },
        ];
        if (step.commit) {
          await step.commit(writes);
        } else {
          await commitHolderWrites(dataDir, writes);
        }
        current = next;
        return step.result;
      }),
  };
}
