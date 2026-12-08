// models.yaml loader, owner override merger, adapter-delegated validator, and merged view.
// Holds zero provider knowledge: every provider/job admission check is delegated to the adapter.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import {
  MODEL_JOBS,
  type Limits, type ModelAvailability, type ModelCapabilities, type ModelJob,
  type ModelJobAssignment, type ModelSpec, type ModelTrustKind,
} from '@olympus/memory-core';
import { readNonNegativeQuirk, readPositiveIntQuirk } from './codecs.ts';
import {
  KNOWN_PROVIDERS, PRICING_QUIRK_KEYS, getProviderDescriptor, type PricingQuirkKey,
} from './providers/index.ts';

export const TRUST_LABELS: Readonly<Record<ModelTrustKind, string>> = Object.freeze({
  local: 'on this computer',
  sealed_hardware: 'sealed hardware, checked by Olympus on each connection',
  provider_promise: "the provider's promise",
});

const VALID_JOBS: ReadonlySet<string> = new Set(MODEL_JOBS);
const CAP_KEYS: ReadonlySet<string> = new Set(['vision', 'image_embed', 'structured_output']);

export const MODEL_CAP_QUIRK_KEYS = [
  'max_batch_items',
  'max_audio_bytes',
  'max_audio_seconds',
  'max_image_bytes',
  'max_input_chars',
] as const;

export type ModelCapQuirkKey = (typeof MODEL_CAP_QUIRK_KEYS)[number];
export const MODEL_PRICING_QUIRK_KEYS = PRICING_QUIRK_KEYS;
export type ModelPricingQuirkKey = PricingQuirkKey;

export function readModelCapQuirk(spec: ModelSpec, key: ModelCapQuirkKey): number | undefined {
  return readPositiveIntQuirk(spec, key);
}

export function readModelPriceQuirk(
  spec: ModelSpec,
  key: ModelPricingQuirkKey,
): number | undefined {
  return readNonNegativeQuirk(spec, key);
}

export function getTranscribeAudioLimits(
  spec: ModelSpec,
  limits: Limits,
): { readonly maxSeconds: number; readonly maxBytes: number | null } {
  const quirkSec = readModelCapQuirk(spec, 'max_audio_seconds');
  const maxSeconds =
    quirkSec !== undefined
      ? Math.min(limits.AUDIO_CHUNK_MAX_SECONDS, quirkSec)
      : limits.AUDIO_CHUNK_MAX_SECONDS;
  return { maxSeconds, maxBytes: readModelCapQuirk(spec, 'max_audio_bytes') ?? null };
}

export interface JobCalibrationStatus {
  readonly status: 'calibrated' | 'uncalibrated' | 'not_applicable';
  readonly calibration_set?: string;
  readonly note?: string;
}

export interface ModelsRegistry {
  readonly models: Readonly<Record<string, ModelSpec>>;
  readonly jobs: Readonly<Record<ModelJob, readonly ModelSpec[]>>;
  readonly jobShortNames: Readonly<Record<ModelJob, readonly string[]>>;
  readonly calibrationSets: Readonly<Record<string, string>>;
  readonly jobCalibration: Readonly<Record<ModelJob, JobCalibrationStatus>>;
  readonly overriddenModels: readonly string[];
  readonly overriddenJobs: readonly ModelJob[];
  describeAssignments(
    availability?: Readonly<Record<string, ModelAvailability>>,
  ): readonly ModelJobAssignment[];
}

export interface LoadModelsOptions {
  readonly defaultFilePath?: string;
  readonly dataDir?: string;
  readonly photoSearchEnabled?: boolean;
  readonly allowedProviders?: ReadonlySet<string>;
}

export class ModelsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelsConfigError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function fail(message: string): never {
  throw new ModelsConfigError(message);
}

function assertOptPosInt(val: unknown, label: string): number | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
    fail(`${label} must be a positive integer`);
  }
  return val;
}

function assertOptNonNeg(val: unknown, label: string): number | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    fail(`${label} must be a non-negative number`);
  }
  return val;
}

function parseCapabilities(shortName: string, raw: unknown): ModelCapabilities {
  if (raw === undefined || raw === null) return Object.freeze({});
  if (!isRecord(raw)) fail(`Model "${shortName}": capabilities must be a mapping`);
  const out: { vision?: boolean; image_embed?: boolean; structured_output?: boolean } = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!CAP_KEYS.has(k)) fail(`Model "${shortName}": unknown capability "${k}"`);
    if (typeof v !== 'boolean') fail(`Model "${shortName}": capability "${k}" must be a boolean`);
    if (k === 'vision') out.vision = v;
    else if (k === 'image_embed') out.image_embed = v;
    else out.structured_output = v;
  }
  return Object.freeze(out);
}

function parseQuirks(
  shortName: string,
  raw: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) fail(`Model "${shortName}": quirks must be a mapping`);
  for (const key of MODEL_CAP_QUIRK_KEYS) {
    assertOptPosInt(raw[key], `Model "${shortName}": quirk "${key}"`);
  }
  for (const key of MODEL_PRICING_QUIRK_KEYS) {
    assertOptNonNeg(raw[key], `Model "${shortName}": quirk "${key}"`);
  }
  return Object.freeze({ ...raw });
}

function validateModelEntry(
  shortName: string,
  raw: unknown,
  allowedProviders: ReadonlySet<string>,
): { readonly spec: ModelSpec; readonly calibrationSet?: string } {
  if (!shortName.trim() || /\s/.test(shortName)) fail(`Invalid model short name "${shortName}"`);
  if (!isRecord(raw)) fail(`Model "${shortName}": entry must be a mapping`);
  const provider = raw.provider;
  if (typeof provider !== 'string' || !allowedProviders.has(provider)) {
    fail(`Model "${shortName}": unsupported provider "${String(provider)}" (secure only)`);
  }
  const providerModelId = raw.provider_model_id;
  if (typeof providerModelId !== 'string' || !providerModelId.trim()) {
    fail(`Model "${shortName}": missing non-empty provider_model_id`);
  }
  const trustKind = raw.trust_kind;
  const validTrust =
    trustKind === 'local' || trustKind === 'sealed_hardware' || trustKind === 'provider_promise';
  if (!validTrust) fail(`Model "${shortName}": invalid trust_kind "${String(trustKind)}"`);
  const expectedLabel = TRUST_LABELS[trustKind];
  const trustLabel = raw.trust_label ?? expectedLabel;
  if (trustLabel !== expectedLabel) {
    fail(`Model "${shortName}": trust_label "${String(trustLabel)}" must be "${expectedLabel}"`);
  }

  const contextWindow = assertOptPosInt(raw.context_window, `Model "${shortName}": context_window`);
  const minRamGb = assertOptNonNeg(raw.min_ram_gb, `Model "${shortName}": min_ram_gb`);
  const capabilities = parseCapabilities(shortName, raw.capabilities);
  const quirks = parseQuirks(shortName, raw.quirks);

  let thresholds: Readonly<Record<string, number>> | undefined;
  if (raw.calibrated_thresholds !== undefined && raw.calibrated_thresholds !== null) {
    if (!isRecord(raw.calibrated_thresholds)) {
      fail(`Model "${shortName}": calibrated_thresholds must be a mapping`);
    }
    const map: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.calibrated_thresholds)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        fail(`Model "${shortName}": threshold "${k}" not finite`);
      }
      map[k] = v;
    }
    thresholds = Object.freeze(map);
  }
  const rawSet = raw.calibration_set;
  const calibrationSet = typeof rawSet === 'string' && rawSet.trim() ? rawSet.trim() : undefined;
  if (thresholds && Object.keys(thresholds).length > 0 && !calibrationSet) {
    fail(`Model "${shortName}": calibrated_thresholds requires calibration_set`);
  }

  const spec: ModelSpec = Object.freeze({
    short_name: shortName,
    provider,
    provider_model_id: providerModelId,
    trust_kind: trustKind,
    trust_label: trustLabel,
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    capabilities,
    ...(minRamGb !== undefined ? { min_ram_gb: minRamGb } : {}),
    ...(quirks ? { quirks } : {}),
    ...(thresholds ? { calibrated_thresholds: thresholds } : {}),
  });

  const descriptor = getProviderDescriptor(provider);
  if (!descriptor) fail(`Model "${shortName}": provider "${provider}" has no adapter descriptor`);
  const admitErr = descriptor.admitModel(spec);
  if (admitErr) fail(admitErr);
  return { spec, ...(calibrationSet ? { calibrationSet } : {}) };
}

export function buildModelsRegistry(
  defaultsRaw: unknown,
  overridesRaw?: unknown,
  options: {
    readonly photoSearchEnabled?: boolean;
    readonly allowedProviders?: ReadonlySet<string>;
  } = {},
): ModelsRegistry {
  if (!isRecord(defaultsRaw)) fail('Default models.yaml must be a YAML mapping');
  if (overridesRaw !== undefined && overridesRaw !== null && !isRecord(overridesRaw)) {
    fail('Owner models.yaml override must be a YAML mapping');
  }
  const photoSearchEnabled = options.photoSearchEnabled ?? true;
  const allowedProviders = options.allowedProviders ?? KNOWN_PROVIDERS;
  const overrides = isRecord(overridesRaw) ? overridesRaw : {};
  const mergedRaw: Record<string, unknown> = isRecord(defaultsRaw.models)
    ? { ...defaultsRaw.models }
    : {};
  const overriddenModels: string[] = [];

  if (overrides.models !== undefined && overrides.models !== null) {
    if (!isRecord(overrides.models)) fail('Owner models.yaml "models" section must be a mapping');
    for (const [k, v] of Object.entries(overrides.models)) {
      const base = mergedRaw[k];
      if (isRecord(v) && isRecord(base)) {
        const quirks =
          isRecord(base.quirks) && isRecord(v.quirks)
            ? { quirks: { ...base.quirks, ...v.quirks } }
            : {};
        const caps =
          isRecord(base.capabilities) && isRecord(v.capabilities)
            ? { capabilities: { ...base.capabilities, ...v.capabilities } }
            : {};
        mergedRaw[k] = { ...base, ...v, ...quirks, ...caps };
      } else {
        mergedRaw[k] = v;
      }
      overriddenModels.push(k);
    }
  }

  const models: Record<string, ModelSpec> = {};
  const calibrationSets: Record<string, string> = {};
  for (const [name, entry] of Object.entries(mergedRaw)) {
    const parsed = validateModelEntry(name, entry, allowedProviders);
    models[name] = parsed.spec;
    if (parsed.calibrationSet) calibrationSets[name] = parsed.calibrationSet;
  }

  const defJobs: Record<string, unknown> = isRecord(defaultsRaw.jobs) ? defaultsRaw.jobs : {};
  const ovJobsRaw = overrides.jobs !== undefined && overrides.jobs !== null ? overrides.jobs : {};
  if (!isRecord(ovJobsRaw)) fail('Owner models.yaml "jobs" section must be a mapping');
  for (const key of [...Object.keys(defJobs), ...Object.keys(ovJobsRaw)]) {
    if (!VALID_JOBS.has(key)) {
      fail(`Unknown job "${key}" in models.yaml (only ${MODEL_JOBS.join(', ')})`);
    }
  }

  const jobs = {} as Record<ModelJob, readonly ModelSpec[]>;
  const jobShortNames = {} as Record<ModelJob, readonly string[]>;
  const overriddenJobs: ModelJob[] = [];

  for (const job of MODEL_JOBS) {
    const hasOv = Object.prototype.hasOwnProperty.call(ovJobsRaw, job);
    if (hasOv) overriddenJobs.push(job);
    const listRaw = hasOv ? ovJobsRaw[job] : defJobs[job];
    if (listRaw === undefined || listRaw === null) {
      jobs[job] = Object.freeze([]);
      jobShortNames[job] = Object.freeze([]);
      continue;
    }
    if (!Array.isArray(listRaw)) fail(`Job "${job}": must be an ordered list of model short names`);
    if (job === 'embed' && listRaw.length > 1) {
      fail('Job "embed": may list at most one model (embed never fails over at runtime)');
    }
    const specs: ModelSpec[] = [];
    const names: string[] = [];
    for (const item of listRaw) {
      if (typeof item !== 'string' || !item.trim()) {
        fail(`Job "${job}": entry must be a short name`);
      }
      const spec = models[item];
      if (!spec) fail(`Job "${job}" entry "${item}": unknown model short name`);
      const descriptor = getProviderDescriptor(spec.provider);
      if (!descriptor) {
        fail(`Job "${job}" entry "${item}": provider "${spec.provider}" has no descriptor`);
      }
      const admitErr = descriptor.admit(spec, job, { photoSearchEnabled });
      if (admitErr) fail(admitErr);
      if (job === 'embed' && !calibrationSets[item]) {
        fail(`Job "embed" entry "${item}": missing calibration_set for calibrated thresholds`);
      }
      specs.push(spec);
      names.push(item);
    }
    jobs[job] = Object.freeze(specs);
    jobShortNames[job] = Object.freeze(names);
  }

  const calSource = overrides.job_calibration ?? defaultsRaw.job_calibration;
  const rawCal: Record<string, unknown> = isRecord(calSource) ? calSource : {};
  const jobCalibration = {} as Record<ModelJob, JobCalibrationStatus>;
  for (const job of MODEL_JOBS) {
    const e = rawCal[job];
    if (isRecord(e)) {
      const s = e.status;
      if (s !== 'calibrated' && s !== 'uncalibrated' && s !== 'not_applicable') {
        fail(`job_calibration.${job}: invalid status "${String(s)}"`);
      }
      jobCalibration[job] = Object.freeze({
        status: s,
        ...(typeof e.calibration_set === 'string' ? { calibration_set: e.calibration_set } : {}),
        ...(typeof e.note === 'string' ? { note: e.note } : {}),
      });
    } else {
      jobCalibration[job] = Object.freeze({ status: 'uncalibrated' });
    }
  }

  const frozenJobs = Object.freeze(jobs);
  return Object.freeze({
    models: Object.freeze(models),
    jobs: frozenJobs,
    jobShortNames: Object.freeze(jobShortNames),
    calibrationSets: Object.freeze(calibrationSets),
    jobCalibration: Object.freeze(jobCalibration),
    overriddenModels: Object.freeze(overriddenModels),
    overriddenJobs: Object.freeze(overriddenJobs),
    describeAssignments(
      availability?: Readonly<Record<string, ModelAvailability>>,
    ): readonly ModelJobAssignment[] {
      return MODEL_JOBS.map((job): ModelJobAssignment => {
        const chain = frozenJobs[job];
        if (chain.length === 0) {
          return { job, chain, active: null, reason: 'No models configured for this job' };
        }
        if (!availability) {
          const first = chain[0]!;
          return { job, chain, active: first, reason: `First configured (${first.trust_label})` };
        }
        const skipped: string[] = [];
        for (const spec of chain) {
          const st = availability[spec.short_name];
          if (st?.available) {
            const p = skipped.length > 0 ? `Skipped ${skipped.join('; ')}; using ` : 'Reachable: ';
            const reason = `${p}${spec.short_name} (${spec.trust_label})`;
            return { job, chain, active: spec, reason };
          }
          skipped.push(`${spec.short_name} (${st?.reason ?? 'unavailable'})`);
        }
        return { job, chain, active: null, reason: `No reachable model: ${skipped.join('; ')}` };
      });
    },
  });
}

function loadYamlDocument(text: string, label: string): unknown {
  try {
    return yaml.load(text);
  } catch (err) {
    fail(`Failed to parse ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function parseModelsYaml(
  defaultsYaml: string,
  overridesYaml?: string,
  options?: {
    readonly photoSearchEnabled?: boolean;
    readonly allowedProviders?: ReadonlySet<string>;
  },
): ModelsRegistry {
  const defaultsRaw = loadYamlDocument(defaultsYaml, 'default models.yaml');
  const overridesRaw = overridesYaml?.trim()
    ? loadYamlDocument(overridesYaml, 'owner models.yaml')
    : undefined;
  return buildModelsRegistry(defaultsRaw, overridesRaw, options);
}

export async function loadModelsRegistry(
  options: LoadModelsOptions = {},
): Promise<ModelsRegistry> {
  const defaultPath =
    options.defaultFilePath ?? fileURLToPath(new URL('../models.yaml', import.meta.url));
  const defaultsYaml = await readFile(defaultPath, 'utf8');
  let overridesYaml: string | undefined;
  if (options.dataDir) {
    try {
      overridesYaml = await readFile(join(options.dataDir, 'models.yaml'), 'utf8');
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
    }
  }
  return parseModelsYaml(defaultsYaml, overridesYaml, options);
}
