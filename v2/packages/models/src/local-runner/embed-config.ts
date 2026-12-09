// Shared embed-helper config extracted from models.yaml quirks (zero hardcoded model numbers).

import { resolve } from 'node:path';
import type { ModelSpec } from '@olympus/memory-core';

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

function readDeviceOrder(value: unknown): readonly DeviceAttempt[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: DeviceAttempt[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined;
    const { device, vision } = item as Record<string, unknown>;
    if ((device !== 'gpu' && device !== 'cpu') || typeof vision !== 'boolean') return undefined;
    out.push({ device, vision });
  }
  return out;
}

export function parseEmbedHelperConfig(raw: unknown): EmbedHelperConfig | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return 'Embedding model configuration must be a JSON object';
  }
  const r = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of POS_INT_KEYS) {
    if (!isInt(r[key], 1)) return `Missing positive integer setting: ${key}`;
    out[key] = r[key];
  }
  const activation = readMode(r.activation_data_type, ACTIVATION_MODES);
  if (activation === undefined) return 'Missing valid setting: activation_data_type';
  const overflow = readMode(r.overflow_strategy, OVERFLOW_MODES);
  if (overflow === undefined) return 'Missing valid setting: overflow_strategy';
  if (typeof r.normalize !== 'boolean') return 'Missing boolean setting: normalize';
  if (!isInt(r.min_log_level, 0)) return 'Missing non-negative integer setting: min_log_level';
  if (typeof r.query_prefix !== 'string') return 'Missing string setting: query_prefix';
  if (typeof r.document_prefix !== 'string') return 'Missing string setting: document_prefix';
  const deviceOrder = readDeviceOrder(r.device_order);
  if (!deviceOrder) return 'Missing non-empty setting: device_order';
  return {
    ...out,
    activation_data_type: activation,
    overflow_strategy: overflow,
    normalize: r.normalize,
    min_log_level: r.min_log_level,
    query_prefix: r.query_prefix,
    document_prefix: r.document_prefix,
    device_order: deviceOrder,
  } as unknown as EmbedHelperConfig;
}

export function extractEmbedHelperConfig(spec: ModelSpec): Record<string, unknown> | null {
  const q = spec.quirks;
  if (!q || (q.device_order === undefined && q.vision_tokens_per_image === undefined)) return null;
  const merged: Record<string, unknown> = {
    ...q,
    max_input_length: q.max_input_length ?? spec.context_window,
  };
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
  const usingDefault = cfg === undefined;
  const base = usingDefault ? [process.execPath, shippedPath] : cfg;
  if (base.length === 0) return base;
  const cmd = [...base];
  if (ctx.modelPath) cmd.push('--model', ctx.modelPath);
  const isShipped =
    usingDefault || (typeof base[1] === 'string' && resolve(base[1]) === shippedPath);
  if (isShipped) {
    if (ctx.libraryPath) cmd.push('--library', ctx.libraryPath);
    if (ctx.librarySha256) cmd.push('--library-sha256', ctx.librarySha256);
    if (ctx.cacheDir) cmd.push('--cache-dir', ctx.cacheDir);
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
