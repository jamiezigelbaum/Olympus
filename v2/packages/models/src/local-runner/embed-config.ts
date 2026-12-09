// Shared embed-helper config and sole effective-settings resolver (zero hardcoded model numbers).

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { ModelSpec } from '@olympus/memory-core';
import { isObj } from '../err-msg.ts';

export interface DeviceAttempt {
  readonly device: 'gpu' | 'cpu';
  readonly vision: boolean;
}

export interface EmbedHelperConfig {
  readonly dimension: number;
  readonly vision_tokens_per_image: number;
  readonly max_input_length: number;
  readonly min_input_length: number;
  readonly max_image_bytes: number;
  readonly num_threads: number;
  readonly activation_data_type: number;
  readonly overflow_strategy: number;
  readonly normalize: boolean;
  readonly min_log_level: number;
  readonly query_prefix: string;
  readonly document_prefix: string;
  readonly device_order: readonly DeviceAttempt[];
}

export type ParsedEmbedHelperArgs = Partial<
  Record<'modelPath' | 'libraryPath' | 'librarySha256' | 'cacheDir' | 'configRaw', string>
>;

const ACTIVATION_MODES: Readonly<Record<string, number>> = { float32: 0 };
const OVERFLOW_MODES: Readonly<Record<string, number>> = { chunk_and_average: 0 };
const EMBED_SPACE_KEYS = [
  'query_prefix',
  'document_prefix',
  'max_input_length',
  'overflow_strategy',
  'vision_tokens_per_image',
] as const;
const POS_INT_KEYS = [
  'dimension',
  'vision_tokens_per_image',
  'max_input_length',
  'min_input_length',
  'max_image_bytes',
  'num_threads',
] as const;
const FLAG_MAP: Readonly<Record<string, keyof ParsedEmbedHelperArgs>> = {
  '--model': 'modelPath',
  '--library': 'libraryPath',
  '--library-sha256': 'librarySha256',
  '--cache-dir': 'cacheDir',
  '--config': 'configRaw',
};

const isInt = (v: unknown, min: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min;
const readMode = (v: unknown, table: Readonly<Record<string, number>>): number | undefined =>
  typeof v === 'string' ? table[v] : isInt(v, 0) ? v : undefined;

/** Sole resolver for an embed entry's six effective settings (read by embedSpaceId and helper). */
export function resolveEmbedSettings(spec: ModelSpec) {
  const q = spec.quirks;
  const dl = q?.download;
  const sha =
    isObj(dl) && typeof dl.sha256 === 'string' ? dl.sha256.trim().toLowerCase() || null : null;
  const cut = q?.max_input_length ?? spec.context_window;
  const identity: readonly ['local', string | null] | readonly ['remote', string, string] =
    spec.provider === 'local' ? ['local', sha] : ['remote', spec.provider, spec.provider_model_id];
  return {
    identity,
    query_prefix: typeof q?.query_prefix === 'string' ? q.query_prefix : undefined,
    document_prefix: typeof q?.document_prefix === 'string' ? q.document_prefix : undefined,
    max_input_length: isInt(cut, 1) ? cut : undefined,
    overflow_strategy: readMode(q?.overflow_strategy, OVERFLOW_MODES),
    vision_tokens_per_image: isInt(q?.vision_tokens_per_image, 1)
      ? q.vision_tokens_per_image
      : undefined,
  };
}

export function missingEmbedSetting(spec: ModelSpec): string | null {
  const s = resolveEmbedSettings(spec);
  if (s.identity[0] === 'local' && s.identity[1] === null) return 'download.sha256';
  return EMBED_SPACE_KEYS.find((k) => s[k] === undefined) ?? null;
}

/** Sole embed space identity: sha256 over resolved effective model identity and input settings. */
export function embedSpaceId(entry: ModelSpec): string {
  const s = resolveEmbedSettings(entry);
  const payload = JSON.stringify([s.identity, ...EMBED_SPACE_KEYS.map((k) => s[k] ?? null)]);
  return createHash('sha256').update(payload).digest('hex');
}

function readDeviceOrder(value: unknown): readonly DeviceAttempt[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: DeviceAttempt[] = [];
  for (const item of value) {
    if (!isObj(item)) return undefined;
    const { device, vision } = item;
    if ((device !== 'gpu' && device !== 'cpu') || typeof vision !== 'boolean') return undefined;
    out.push({ device, vision });
  }
  return out;
}

export function parseEmbedHelperConfig(raw: unknown): EmbedHelperConfig | string {
  if (!isObj(raw)) return 'Embedding model configuration must be a JSON object';
  const out: Record<string, unknown> = {};
  for (const key of POS_INT_KEYS) {
    if (!isInt(raw[key], 1)) return `Missing positive integer setting: ${key}`;
    out[key] = raw[key];
  }
  const activation_data_type = readMode(raw.activation_data_type, ACTIVATION_MODES);
  if (activation_data_type === undefined) return 'Missing valid setting: activation_data_type';
  const overflow_strategy = readMode(raw.overflow_strategy, OVERFLOW_MODES);
  if (overflow_strategy === undefined) return 'Missing valid setting: overflow_strategy';
  if (typeof raw.normalize !== 'boolean') return 'Missing boolean setting: normalize';
  if (!isInt(raw.min_log_level, 0)) return 'Missing non-negative integer setting: min_log_level';
  if (typeof raw.query_prefix !== 'string') return 'Missing string setting: query_prefix';
  if (typeof raw.document_prefix !== 'string') return 'Missing string setting: document_prefix';
  const device_order = readDeviceOrder(raw.device_order);
  if (!device_order) return 'Missing non-empty setting: device_order';
  return {
    ...out,
    activation_data_type,
    overflow_strategy,
    normalize: raw.normalize,
    min_log_level: raw.min_log_level,
    query_prefix: raw.query_prefix,
    document_prefix: raw.document_prefix,
    device_order,
  } as unknown as EmbedHelperConfig;
}

export function extractEmbedHelperConfig(spec: ModelSpec): Record<string, unknown> | null {
  const q = spec.quirks;
  if (!q || (q.device_order === undefined && q.vision_tokens_per_image === undefined)) return null;
  const { identity: _id, ...effective } = resolveEmbedSettings(spec);
  const merged: Record<string, unknown> = { ...q, ...effective };
  const parsed = parseEmbedHelperConfig(merged);
  if (typeof parsed !== 'string') return parsed as unknown as Record<string, unknown>;
  const { download: _d, runtime_downloads: _r, ...rest } = merged;
  return rest;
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
  const isShipped = !cfg || (typeof base[1] === 'string' && resolve(base[1]) === shippedPath);
  if (isShipped) {
    const flags: readonly [string, string | null | undefined][] = [
      ['--library', ctx.libraryPath],
      ['--library-sha256', ctx.librarySha256],
      ['--cache-dir', ctx.cacheDir],
    ];
    for (const [flag, val] of flags) if (val) cmd.push(flag, val);
    const embedConfig = extractEmbedHelperConfig(spec);
    if (embedConfig) cmd.push('--config', JSON.stringify(embedConfig));
  }
  return cmd;
}

export function parseEmbedHelperArgs(argv: readonly string[]): ParsedEmbedHelperArgs {
  const out: ParsedEmbedHelperArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = FLAG_MAP[argv[i]!];
    if (key && argv[i + 1] !== undefined) {
      out[key] = argv[i + 1]!;
      i += 1;
    }
  }
  return out;
}
