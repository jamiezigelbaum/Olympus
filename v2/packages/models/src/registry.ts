// models.yaml loader, owner override merger, adapter-delegated validator, and merged view.
// Holds zero provider knowledge: every provider/job admission check is delegated to the adapter.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { MODEL_JOBS } from '@olympus/memory-core';
import type * as MC from '@olympus/memory-core';
import { readNonNegativeQuirk, readPositiveIntQuirk } from './codecs.ts';
import { errMsg, isObj } from './err-msg.ts';
import {
  KNOWN_PROVIDERS,
  PRICING_QUIRK_KEYS,
  getProviderDescriptor,
  type PricingQuirkKey,
} from './providers/index.ts';

export const TRUST_LABELS: Readonly<Record<MC.ModelTrustKind, string>> = Object.freeze({
  local: 'on this computer',
  sealed_hardware: 'sealed hardware, checked by Olympus on each connection',
  owner_server: 'your server',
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
  'max_doc_chars',
] as const;

export type ModelCapQuirkKey = (typeof MODEL_CAP_QUIRK_KEYS)[number];
export const MODEL_PRICING_QUIRK_KEYS = PRICING_QUIRK_KEYS;
export type ModelPricingQuirkKey = PricingQuirkKey;

export const readModelCapQuirk = (spec: MC.ModelSpec, key: ModelCapQuirkKey) =>
  readPositiveIntQuirk(spec, key);
export const readModelPriceQuirk = (spec: MC.ModelSpec, key: ModelPricingQuirkKey) =>
  readNonNegativeQuirk(spec, key);

export function getTranscribeAudioLimits(
  spec: MC.ModelSpec,
  limits: MC.Limits,
): { readonly maxSeconds: number; readonly maxBytes: number | null } {
  const qSec = readModelCapQuirk(spec, 'max_audio_seconds');
  return {
    maxSeconds: Math.min(limits.AUDIO_CHUNK_MAX_SECONDS, qSec ?? limits.AUDIO_CHUNK_MAX_SECONDS),
    maxBytes: readModelCapQuirk(spec, 'max_audio_bytes') ?? null,
  };
}

export { embedSpaceId } from './local-runner/embed-config.ts';

export interface JobCalibrationStatus {
  readonly status: 'calibrated' | 'uncalibrated' | 'not_applicable';
  readonly calibration_set?: string;
  readonly note?: string;
}

export interface ModelsRegistry {
  readonly models: Readonly<Record<string, MC.ModelSpec>>;
  readonly jobs: Readonly<Record<MC.ModelJob, readonly MC.ModelSpec[]>>;
  readonly jobShortNames: Readonly<Record<MC.ModelJob, readonly string[]>>;
  readonly calibrationSets: Readonly<Record<string, string>>;
  readonly jobCalibration: Readonly<Record<MC.ModelJob, JobCalibrationStatus>>;
  readonly overriddenModels: readonly string[];
  readonly overriddenJobs: readonly MC.ModelJob[];
  describeAssignments(
    availability?: Readonly<Record<string, MC.ModelAvailability>>,
  ): readonly MC.ModelJobAssignment[];
}

export interface RegistryBuildOptions {
  readonly photoSearchEnabled?: boolean;
  readonly allowedProviders?: ReadonlySet<string>;
  readonly localFirst?: boolean;
}

export interface LoadModelsOptions extends RegistryBuildOptions {
  readonly defaultFilePath?: string;
  readonly dataDir?: string;
}

export class ModelsConfigError extends Error {
  override name = 'ModelsConfigError';
}

function fail(msg: string): never {
  throw new ModelsConfigError(msg);
}

export function displayModelName(spec: MC.ModelSpec, resolvedModelId?: string): string {
  return resolvedModelId?.trim() || spec.provider_model_id;
}

export function selectJobAssignment(
  job: MC.ModelJob,
  chain: readonly MC.ModelSpec[],
  avail?: Readonly<Record<string, MC.ModelAvailability>>,
  prefix = '',
): MC.ModelJobAssignment {
  if (chain.length === 0) {
    return {
      job,
      chain,
      active: null,
      reason: prefix ? `${prefix}no configured models remain` : 'No models configured for this job',
    };
  }
  if (
    !avail ||
    Object.keys(avail).length === 0 ||
    chain.every((s) => avail[s.short_name] === undefined)
  ) {
    const first = chain[0]!;
    return {
      job,
      chain,
      active: first,
      resolved_model_id: first.provider_model_id,
      reason: `${prefix}First configured (${first.trust_label})`,
    };
  }
  const skipped: string[] = [];
  for (const s of chain) {
    const st = avail[s.short_name];
    const name = displayModelName(s, st?.resolved_model_id);
    if (st?.available) {
      const p = skipped.length > 0 ? `Skipped ${skipped.join('; ')}; using ` : 'Reachable: ';
      return {
        job,
        chain,
        active: s,
        resolved_model_id: name,
        reason: `${prefix}${p}${name} (${s.trust_label})`,
      };
    }
    if (st === undefined) {
      const p = skipped.length > 0 ? `Skipped ${skipped.join('; ')}; configured ` : 'Configured: ';
      return {
        job,
        chain,
        active: s,
        resolved_model_id: name,
        reason: `${prefix}${p}${name} (${s.trust_label})`,
      };
    }
    skipped.push(`${name} (${st.reason ?? 'unavailable'})`);
  }
  return { job, chain, active: null, reason: `${prefix}No reachable model: ${skipped.join('; ')}` };
}

function optNum(val: unknown, label: string, posInt: boolean): number | undefined {
  if (val === undefined || val === null) return undefined;
  const ok =
    typeof val === 'number' &&
    (posInt ? Number.isInteger(val) && val > 0 : Number.isFinite(val) && val >= 0);
  if (!ok) fail(`${label} must be a ${posInt ? 'positive integer' : 'non-negative number'}`);
  return val as number;
}

function validateModelEntry(
  name: string,
  raw: unknown,
  allowedProviders: ReadonlySet<string>,
): { spec: MC.ModelSpec; calibrationSet?: string } {
  function bad(m: string): never {
    fail(`Model "${name}": ${m}`);
  }
  if (!name.trim() || /\s/.test(name)) fail(`Invalid model short name "${name}"`);
  if (!isObj(raw)) bad('entry must be a mapping');
  const provider = raw.provider;
  if (typeof provider !== 'string' || !allowedProviders.has(provider)) {
    bad(`unsupported provider "${String(provider)}" (secure only)`);
  }
  const providerModelId = raw.provider_model_id;
  if (typeof providerModelId !== 'string' || !providerModelId.trim())
    bad('missing non-empty provider_model_id');
  const trustKind = raw.trust_kind;
  if (typeof trustKind !== 'string' || !(trustKind in TRUST_LABELS))
    bad(`invalid trust_kind "${String(trustKind)}"`);
  const checkedTrustKind = trustKind as MC.ModelTrustKind;
  const expectedLabel = TRUST_LABELS[checkedTrustKind];
  const trustLabel = raw.trust_label ?? expectedLabel;
  if (trustLabel !== expectedLabel)
    bad(`trust_label "${String(trustLabel)}" must be "${expectedLabel}"`);

  const contextWindow = optNum(raw.context_window, `Model "${name}": context_window`, true);
  const minRamGb = optNum(raw.min_ram_gb, `Model "${name}": min_ram_gb`, false);
  const capOut: { vision?: boolean; image_embed?: boolean; structured_output?: boolean } = {};
  if (raw.capabilities !== undefined && raw.capabilities !== null) {
    if (!isObj(raw.capabilities)) bad('capabilities must be a mapping');
    for (const [k, v] of Object.entries(raw.capabilities)) {
      if (!CAP_KEYS.has(k)) bad(`unknown capability "${k}"`);
      if (typeof v !== 'boolean') bad(`capability "${k}" must be a boolean`);
      capOut[k as keyof typeof capOut] = v;
    }
  }

  let quirks: Readonly<Record<string, unknown>> | undefined;
  if (raw.quirks !== undefined && raw.quirks !== null) {
    if (!isObj(raw.quirks)) bad('quirks must be a mapping');
    for (const k of MODEL_CAP_QUIRK_KEYS)
      optNum(raw.quirks[k], `Model "${name}": quirk "${k}"`, true);
    for (const k of MODEL_PRICING_QUIRK_KEYS)
      optNum(raw.quirks[k], `Model "${name}": quirk "${k}"`, false);
    quirks = { ...raw.quirks };
  }

  let thresholds: Readonly<Record<string, number>> | undefined;
  if (raw.calibrated_thresholds !== undefined && raw.calibrated_thresholds !== null) {
    if (!isObj(raw.calibrated_thresholds)) bad('calibrated_thresholds must be a mapping');
    const map: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.calibrated_thresholds)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) bad(`threshold "${k}" not finite`);
      map[k] = v;
    }
    thresholds = map;
  }
  const calibrationSet =
    typeof raw.calibration_set === 'string' && raw.calibration_set.trim()
      ? raw.calibration_set.trim()
      : undefined;
  if (thresholds && Object.keys(thresholds).length > 0 && !calibrationSet) {
    bad('calibrated_thresholds requires calibration_set');
  }

  const spec: MC.ModelSpec = {
    short_name: name,
    provider,
    provider_model_id: providerModelId,
    trust_kind: checkedTrustKind,
    trust_label: trustLabel,
    capabilities: capOut,
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    ...(minRamGb !== undefined ? { min_ram_gb: minRamGb } : {}),
    ...(quirks ? { quirks } : {}),
    ...(thresholds ? { calibrated_thresholds: thresholds } : {}),
  };
  const desc = getProviderDescriptor(provider);
  if (!desc) bad(`provider "${provider}" has no adapter descriptor`);
  const admitErr = desc.admitModel(spec);
  if (admitErr) fail(admitErr);
  return { spec, ...(calibrationSet ? { calibrationSet } : {}) };
}

export function buildModelsRegistry(
  defaultsRaw: unknown,
  overridesRaw?: unknown,
  options: RegistryBuildOptions = {},
): ModelsRegistry {
  if (!isObj(defaultsRaw)) fail('Default models.yaml must be a YAML mapping');
  if (overridesRaw !== undefined && overridesRaw !== null && !isObj(overridesRaw)) {
    fail('Owner models.yaml override must be a YAML mapping');
  }
  const photoSearchEnabled = options.photoSearchEnabled ?? true;
  const allowedProviders = options.allowedProviders ?? KNOWN_PROVIDERS;
  const overrides = isObj(overridesRaw) ? overridesRaw : {};
  const mergedRaw: Record<string, unknown> = isObj(defaultsRaw.models)
    ? { ...defaultsRaw.models }
    : {};
  const overriddenModels: string[] = [];

  if (overrides.models !== undefined && overrides.models !== null) {
    if (!isObj(overrides.models)) fail('Owner models.yaml "models" section must be a mapping');
    for (const [k, v] of Object.entries(overrides.models)) {
      const b = mergedRaw[k];
      if (isObj(v) && isObj(b)) {
        const quirks =
          isObj(b.quirks) && isObj(v.quirks) ? { quirks: { ...b.quirks, ...v.quirks } } : {};
        const caps =
          isObj(b.capabilities) && isObj(v.capabilities)
            ? { capabilities: { ...b.capabilities, ...v.capabilities } }
            : {};
        mergedRaw[k] = { ...b, ...v, ...quirks, ...caps };
      } else {
        mergedRaw[k] = v;
      }
      overriddenModels.push(k);
    }
  }

  const models: Record<string, MC.ModelSpec> = {};
  const calibrationSets: Record<string, string> = {};
  for (const [name, entry] of Object.entries(mergedRaw)) {
    const parsed = validateModelEntry(name, entry, allowedProviders);
    models[name] = parsed.spec;
    if (parsed.calibrationSet) calibrationSets[name] = parsed.calibrationSet;
  }

  const defJobs: Record<string, unknown> = isObj(defaultsRaw.jobs) ? defaultsRaw.jobs : {};
  const ovJobs = overrides.jobs !== undefined && overrides.jobs !== null ? overrides.jobs : {};
  if (!isObj(ovJobs)) fail('Owner models.yaml "jobs" section must be a mapping');
  for (const key of [...Object.keys(defJobs), ...Object.keys(ovJobs)]) {
    if (!VALID_JOBS.has(key))
      fail(`Unknown job "${key}" in models.yaml (only ${MODEL_JOBS.join(', ')})`);
  }

  const jobs = {} as Record<MC.ModelJob, readonly MC.ModelSpec[]>;
  const jobShortNames = {} as Record<MC.ModelJob, readonly string[]>;
  const overriddenJobs: MC.ModelJob[] = [];

  for (const job of MODEL_JOBS) {
    const hasOv = Object.hasOwn(ovJobs, job);
    if (hasOv) overriddenJobs.push(job);
    const listRaw = hasOv ? ovJobs[job] : defJobs[job];
    if (listRaw === undefined || listRaw === null) {
      jobs[job] = [];
      jobShortNames[job] = [];
      continue;
    }
    if (!Array.isArray(listRaw)) fail(`Job "${job}": must be an ordered list of model short names`);
    if (job === 'embed' && listRaw.length > 1) {
      fail('Job "embed": may list at most one model (embed never fails over at runtime)');
    }
    const specs: MC.ModelSpec[] = [];
    for (const item of listRaw) {
      if (typeof item !== 'string' || !item.trim())
        fail(`Job "${job}": entry must be a short name`);
      const spec = models[item];
      if (!spec) fail(`Job "${job}" entry "${item}": unknown model short name`);
      const admitErr = getProviderDescriptor(spec.provider)!.admit(spec, job, {
        photoSearchEnabled,
      });
      if (admitErr) fail(admitErr);
      if (job === 'embed' && !calibrationSets[item]) {
        fail(`Job "embed" entry "${item}": missing calibration_set for calibrated thresholds`);
      }
      specs.push(spec);
    }
    const orderedSpecs =
      options.localFirst === true && (job === 'answer' || job === 'sort')
        ? [
            ...specs.filter((s) => s.trust_kind === 'local'),
            ...specs.filter((s) => s.trust_kind !== 'local'),
          ]
        : specs;
    jobs[job] = orderedSpecs;
    jobShortNames[job] = orderedSpecs.map((s) => s.short_name);
  }

  const rawCalVal = overrides.job_calibration ?? defaultsRaw.job_calibration;
  const rawCal = isObj(rawCalVal) ? rawCalVal : {};
  const jobCalibration = {} as Record<MC.ModelJob, JobCalibrationStatus>;
  for (const job of MODEL_JOBS) {
    const e = rawCal[job];
    if (!isObj(e)) {
      jobCalibration[job] = { status: 'uncalibrated' };
      continue;
    }
    const s = e.status;
    if (s !== 'calibrated' && s !== 'uncalibrated' && s !== 'not_applicable')
      fail(`job_calibration.${job}: invalid status "${String(s)}"`);
    jobCalibration[job] = {
      status: s,
      ...(typeof e.calibration_set === 'string' ? { calibration_set: e.calibration_set } : {}),
      ...(typeof e.note === 'string' ? { note: e.note } : {}),
    };
  }

  return {
    models,
    jobs,
    jobShortNames,
    calibrationSets,
    jobCalibration,
    overriddenModels,
    overriddenJobs,
    describeAssignments: (avail) =>
      MODEL_JOBS.map((job) => selectJobAssignment(job, jobs[job], avail)),
  };
}

function loadYaml(text: string, label: string): unknown {
  try {
    return yaml.load(text);
  } catch (err) {
    fail(`Failed to parse ${label}: ${errMsg(err)}`);
  }
}

export function parseModelsYaml(
  defaultsYaml: string,
  overridesYaml?: string,
  options?: RegistryBuildOptions,
): ModelsRegistry {
  const def = loadYaml(defaultsYaml, 'default models.yaml');
  const ov = overridesYaml?.trim() ? loadYaml(overridesYaml, 'owner models.yaml') : undefined;
  return buildModelsRegistry(def, ov, options);
}

export async function loadModelsRegistry(options: LoadModelsOptions = {}): Promise<ModelsRegistry> {
  const path = options.defaultFilePath ?? fileURLToPath(new URL('../models.yaml', import.meta.url));
  const defaultsYaml = await readFile(path, 'utf8');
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
