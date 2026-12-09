// Shared embed-helper config and sole acceptance/hash authority (zero hardcoded model numbers).

import { createHash } from 'node:crypto';
import type { ModelSpec } from '@olympus/memory-core';
import { isObj } from '../err-msg.ts';

export interface DeviceAttempt {
  readonly device: 'gpu' | 'cpu';
  readonly vision: boolean;
}

export const ACTIVATION_MODES = Object.freeze({ float32: 0 } as const);
export const OVERFLOW_MODES = Object.freeze({ chunk_and_average: 0 } as const);

export interface EmbedHelperConfig {
  readonly activation_data_type: keyof typeof ACTIVATION_MODES;
  readonly device_order: readonly DeviceAttempt[];
  readonly dimension: number;
  readonly document_prefix: string;
  readonly max_image_bytes: number;
  readonly max_input_length: number;
  readonly min_input_length: number;
  readonly min_log_level: number;
  readonly normalize: boolean;
  readonly num_threads: number;
  readonly overflow_strategy: keyof typeof OVERFLOW_MODES;
  readonly query_prefix: string;
  readonly vision_tokens_per_image: number;
}

// Closed list of helper settings that cannot change a vector; every other setting is hashed.
const VECTOR_NEUTRAL_KEYS: ReadonlySet<string> = new Set([
  'num_threads',
  'min_log_level',
  'max_image_bytes',
  'device_order',
]);
const INT_FIELDS: readonly [string, number][] = [
  ['dimension', 1],
  ['vision_tokens_per_image', 1],
  ['max_input_length', 1],
  ['min_input_length', 1],
  ['max_image_bytes', 1],
  ['num_threads', 1],
  ['min_log_level', 0],
];
const MODE_TABLES = {
  activation_data_type: ACTIVATION_MODES,
  overflow_strategy: OVERFLOW_MODES,
} as const;
const STR_FIELDS = ['query_prefix', 'document_prefix'] as const;
const FLAG_MAP = {
  '--model': 'modelPath',
  '--library': 'libraryPath',
  '--library-sha256': 'librarySha256',
  '--cache-dir': 'cacheDir',
  '--config': 'configRaw',
} as const;

export type ParsedEmbedHelperArgs = Partial<
  Record<(typeof FLAG_MAP)[keyof typeof FLAG_MAP], string>
>;

const own = (obj: Readonly<Record<string, unknown>>, key: string): unknown =>
  Object.hasOwn(obj, key) ? obj[key] : undefined;
const isInt32 = (v: unknown, min: number): v is number =>
  typeof v === 'number' && Object.is(v | 0, v) && v >= min;

function readDeviceOrder(value: unknown): readonly DeviceAttempt[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: DeviceAttempt[] = [];
  for (const item of value) {
    if (!isObj(item)) return undefined;
    const device = own(item, 'device');
    const vision = own(item, 'vision');
    if ((device !== 'gpu' && device !== 'cpu') || typeof vision !== 'boolean') return undefined;
    out.push({ device, vision });
  }
  return out;
}

// One-to-one crossing to the native call (a new field kind states how it crosses or is not added):
// - int32: signed 32-bit integer taken whole (`min..2147483647`).
// - mode: own key of a table in which no two names share a number (passed as its i32 code).
// - flag: boolean (`normalize`) passed directly as bool.
// - string: well-formed Unicode (`isWellFormed()`), passed as UTF-8 bytes with byte length.
export function parseEmbedHelperConfig(raw: unknown): EmbedHelperConfig | string {
  if (!isObj(raw)) return 'Embedding model configuration must be a JSON object';
  const out: Record<string, unknown> = {};
  for (const [key, min] of INT_FIELDS) {
    const val = own(raw, key);
    if (!isInt32(val, min)) return `invalid signed 32-bit integer setting "${key}"`;
    out[key] = val;
  }
  for (const [key, table] of Object.entries(MODE_TABLES)) {
    const val = own(raw, key);
    const codes = Object.values(table);
    if (
      typeof val !== 'string' ||
      !Object.hasOwn(table, val) ||
      new Set(codes).size !== codes.length
    ) {
      return `invalid mode "${key}"`;
    }
    out[key] = val;
  }
  for (const key of STR_FIELDS) {
    const val = own(raw, key);
    if (typeof val !== 'string' || !val.isWellFormed()) return `invalid string setting "${key}"`;
    out[key] = val;
  }
  const normalize = own(raw, 'normalize');
  if (typeof normalize !== 'boolean') return 'invalid boolean setting "normalize"';
  const device_order = readDeviceOrder(own(raw, 'device_order'));
  if (!device_order) return 'invalid non-empty setting "device_order"';
  return { ...out, normalize, device_order } as unknown as EmbedHelperConfig;
}

/** Sole embed entry acceptance: resolves model identity and validated helper settings, or refuses. */
export function resolveEmbedEntry(spec: ModelSpec):
  | {
      readonly identity: readonly ['local', string] | readonly ['remote', string, string];
      readonly config: EmbedHelperConfig;
    }
  | string {
  const dl = spec.quirks ? own(spec.quirks, 'download') : undefined;
  const rawSha = isObj(dl) ? own(dl, 'sha256') : undefined;
  const sha = typeof rawSha === 'string' ? rawSha.trim().toLowerCase() : '';
  if (spec.provider === 'local' && !sha)
    return `Model "${spec.short_name}": missing "download.sha256"`;
  const config = parseEmbedHelperConfig(spec.quirks);
  if (typeof config === 'string') return `Model "${spec.short_name}": ${config}`;
  const identity =
    spec.provider === 'local'
      ? (['local', sha] as const)
      : (['remote', spec.provider, spec.provider_model_id] as const);
  return { identity, config };
}

/** Sole embed space identity: sha256 of [identity, helper settings minus VECTOR_NEUTRAL_KEYS]. */
export function embedSpaceId(entry: ModelSpec): string {
  const resolved = resolveEmbedEntry(entry);
  if (typeof resolved === 'string') throw new Error(resolved);
  const hashed = Object.fromEntries(
    Object.entries(resolved.config)
      .filter(([key]) => !VECTOR_NEUTRAL_KEYS.has(key))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return createHash('sha256')
    .update(JSON.stringify([resolved.identity, hashed]))
    .digest('hex');
}

export function buildEmbedCommand(
  cfg:
    | readonly string[]
    | ((spec: ModelSpec, modelPath: string | null) => readonly string[])
    | undefined,
  shippedPath: string,
  spec: ModelSpec,
  ctx: {
    readonly modelPath: string | null;
    readonly libraryPath?: string | null;
    readonly librarySha256?: string | null;
    readonly cacheDir?: string | null;
  },
): readonly string[] {
  if (typeof cfg === 'function') return cfg(spec, ctx.modelPath);
  const base = cfg ?? [process.execPath, shippedPath];
  if (base.length === 0) return base;
  const cmd = [...base];
  if (ctx.modelPath) cmd.push('--model', ctx.modelPath);
  if (!cfg || base[1] === shippedPath) {
    const resolved = resolveEmbedEntry(spec);
    if (typeof resolved === 'string') throw new Error(resolved);
    if (ctx.libraryPath) cmd.push('--library', ctx.libraryPath);
    if (ctx.librarySha256) cmd.push('--library-sha256', ctx.librarySha256);
    if (ctx.cacheDir) cmd.push('--cache-dir', ctx.cacheDir);
    cmd.push('--config', JSON.stringify(resolved.config));
  }
  return cmd;
}

export function parseEmbedHelperArgs(argv: readonly string[]): ParsedEmbedHelperArgs {
  const out: ParsedEmbedHelperArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    const key = Object.hasOwn(FLAG_MAP, flag) ? FLAG_MAP[flag as keyof typeof FLAG_MAP] : undefined;
    if (key && argv[i + 1] !== undefined) {
      out[key] = argv[i + 1]!;
      i += 1;
    }
  }
  return out;
}
