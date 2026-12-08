// models.yaml loader, owner override merger, load-time validator, and merged view (Plan 7, R46).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import {
  DEFAULT_LIMITS, MODEL_JOBS, type Limits, type ModelAvailability, type ModelCapabilities, type ModelJob,
  type ModelJobAssignment, type ModelSpec, type ModelTrustKind,
} from '@olympus/memory-core';
import { KNOWN_PROVIDERS, getProviderPolicy } from './providers/base.ts';

export const TRUST_LABELS: Readonly<Record<ModelTrustKind, string>> = Object.freeze({
  local: 'on this computer',
  sealed_hardware: 'sealed hardware, checked by Olympus on each connection',
  provider_promise: "the provider's promise",
});

const VALID_JOBS: ReadonlySet<string> = new Set(MODEL_JOBS);
const CAP_KEYS: ReadonlySet<string> = new Set(['vision', 'image_embed', 'structured_output']);
const EMBED_THRESHOLDS = ['relevance_bar', 'photo_margin_high', 'photo_margin_low'] as const;
export const MODEL_CAP_QUIRK_KEYS = ['max_batch_items', 'max_audio_bytes', 'max_audio_seconds', 'max_image_bytes', 'max_input_chars'] as const;
export type ModelCapQuirkKey = (typeof MODEL_CAP_QUIRK_KEYS)[number];
export const MODEL_PRICING_QUIRK_KEYS = ['pricing_microusd_per_1m_in', 'pricing_microusd_per_1m_out', 'pricing_microusd_per_audio_second', 'pricing_microusd_per_image', 'pricing_microusd_per_call'] as const;
export type ModelPricingQuirkKey = (typeof MODEL_PRICING_QUIRK_KEYS)[number];

export function readModelCapQuirk(spec: ModelSpec, key: ModelCapQuirkKey): number | undefined {
  const val = spec.quirks?.[key];
  return typeof val === 'number' && Number.isInteger(val) && val > 0 ? val : undefined;
}
export function readModelPriceQuirk(spec: ModelSpec, key: ModelPricingQuirkKey): number | undefined {
  const val = spec.quirks?.[key];
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : undefined;
}
export function getTranscribeChunkLimits(spec: ModelSpec, limits: Limits = DEFAULT_LIMITS): { readonly maxSeconds: number; readonly maxBytes: number | null } {
  const quirkSec = readModelCapQuirk(spec, 'max_audio_seconds');
  return { maxSeconds: quirkSec !== undefined ? Math.min(limits.AUDIO_CHUNK_MAX_SECONDS, quirkSec) : limits.AUDIO_CHUNK_MAX_SECONDS, maxBytes: readModelCapQuirk(spec, 'max_audio_bytes') ?? null };
}

export interface JobCalibrationStatus { readonly status: 'calibrated' | 'uncalibrated' | 'not_applicable'; readonly calibration_set?: string; readonly note?: string; }
export interface ModelsRegistry {
  readonly models: Readonly<Record<string, ModelSpec>>; readonly jobs: Readonly<Record<ModelJob, readonly ModelSpec[]>>;
  readonly jobShortNames: Readonly<Record<ModelJob, readonly string[]>>; readonly calibrationSets: Readonly<Record<string, string>>;
  readonly jobCalibration: Readonly<Record<ModelJob, JobCalibrationStatus>>; readonly overriddenModels: readonly string[]; readonly overriddenJobs: readonly ModelJob[];
  describeAssignments(availability?: Readonly<Record<string, ModelAvailability>>): readonly ModelJobAssignment[];
}
export interface LoadModelsOptions { readonly defaultFilePath?: string; readonly dataDir?: string; readonly photoSearchEnabled?: boolean; readonly allowedProviders?: ReadonlySet<string>; }
export class ModelsConfigError extends Error { constructor(message: string) { super(message); this.name = 'ModelsConfigError'; } }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function fail(msg: string): never { throw new ModelsConfigError(msg); }

function parseCapabilities(shortName: string, raw: unknown): ModelCapabilities {
  if (raw === undefined || raw === null) return Object.freeze({});
  if (!isRecord(raw)) fail(`Model "${shortName}": capabilities must be a mapping`);
  const out: { vision?: boolean; image_embed?: boolean; structured_output?: boolean } = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!CAP_KEYS.has(k)) fail(`Model "${shortName}": unknown capability "${k}"`);
    if (typeof v !== 'boolean') fail(`Model "${shortName}": capability "${k}" must be a boolean`);
    if (k === 'vision') out.vision = v; else if (k === 'image_embed') out.image_embed = v; else out.structured_output = v;
  }
  return Object.freeze(out);
}

function validatePricing(spec: ModelSpec): void {
  const inPrice = readModelPriceQuirk(spec, 'pricing_microusd_per_1m_in'), outPrice = readModelPriceQuirk(spec, 'pricing_microusd_per_1m_out');
  const hasToken = inPrice !== undefined && outPrice !== undefined && (inPrice > 0 || outPrice > 0);
  const hasUnit = (readModelPriceQuirk(spec, 'pricing_microusd_per_audio_second') ?? 0) > 0 || (readModelPriceQuirk(spec, 'pricing_microusd_per_image') ?? 0) > 0 || (readModelPriceQuirk(spec, 'pricing_microusd_per_call') ?? 0) > 0;
  if (!hasToken && !hasUnit) fail(`Model "${spec.short_name}": billed provider "${spec.provider}" requires positive pricing in quirks (pricing_microusd_per_1m_in + pricing_microusd_per_1m_out, or per-unit pricing)`);
}

function validateModelEntry(shortName: string, raw: unknown, allowedProviders: ReadonlySet<string>): { readonly spec: ModelSpec; readonly calibrationSet?: string } {
  if (!shortName.trim() || /\s/.test(shortName)) fail(`Invalid model short name "${shortName}"`);
  if (!isRecord(raw)) fail(`Model "${shortName}": entry must be a mapping`);
  const provider = raw.provider;
  if (typeof provider !== 'string' || !allowedProviders.has(provider)) fail(`Model "${shortName}": unsupported provider "${String(provider)}" (only secure providers are allowed)`);
  const providerModelId = raw.provider_model_id;
  if (typeof providerModelId !== 'string' || !providerModelId.trim()) fail(`Model "${shortName}": missing non-empty provider_model_id`);
  const trustKind = raw.trust_kind;
  if (trustKind !== 'local' && trustKind !== 'sealed_hardware' && trustKind !== 'provider_promise') fail(`Model "${shortName}": invalid trust_kind "${String(trustKind)}"`);

  // Trust label must be earned by provider + mode + transport, never freely declared.
  const policy = getProviderPolicy(provider);
  if (policy) {
    if (!policy.allowedTrustKinds.has(trustKind)) fail(`Model "${shortName}": provider "${provider}" cannot claim trust_kind "${trustKind}" (allowed: ${[...policy.allowedTrustKinds].join(', ')})`);
  } else if (trustKind === 'local' || trustKind === 'sealed_hardware') {
    fail(`Model "${shortName}": provider "${provider}" cannot claim trust_kind "${trustKind}" without a verified adapter policy`);
  }

  const expectedLabel = TRUST_LABELS[trustKind], trustLabel = raw.trust_label ?? expectedLabel;
  if (trustLabel !== expectedLabel) fail(`Model "${shortName}": trust_label "${String(trustLabel)}" must be "${expectedLabel}" for trust_kind "${trustKind}"`);
  let contextWindow: number | undefined;
  if (raw.context_window !== undefined && raw.context_window !== null) {
    if (typeof raw.context_window !== 'number' || !Number.isInteger(raw.context_window) || raw.context_window <= 0) fail(`Model "${shortName}": context_window must be a positive integer`);
    contextWindow = raw.context_window;
  }
  let minRamGb: number | undefined;
  if (raw.min_ram_gb !== undefined && raw.min_ram_gb !== null) {
    if (typeof raw.min_ram_gb !== 'number' || !Number.isFinite(raw.min_ram_gb) || raw.min_ram_gb < 0) fail(`Model "${shortName}": min_ram_gb must be a non-negative number`);
    minRamGb = raw.min_ram_gb;
  }
  const capabilities = parseCapabilities(shortName, raw.capabilities);
  let quirks: Readonly<Record<string, unknown>> | undefined;
  if (raw.quirks !== undefined && raw.quirks !== null) {
    if (!isRecord(raw.quirks)) fail(`Model "${shortName}": quirks must be a mapping`);
    for (const key of MODEL_CAP_QUIRK_KEYS) {
      const val = raw.quirks[key];
      if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isInteger(val) || val <= 0)) fail(`Model "${shortName}": quirk "${key}" must be a positive integer`);
    }
    for (const key of MODEL_PRICING_QUIRK_KEYS) {
      const val = raw.quirks[key];
      if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) fail(`Model "${shortName}": quirk "${key}" must be a non-negative finite number`);
    }
    quirks = Object.freeze({ ...raw.quirks });
  }
  let thresholds: Readonly<Record<string, number>> | undefined;
  if (raw.calibrated_thresholds !== undefined && raw.calibrated_thresholds !== null) {
    if (!isRecord(raw.calibrated_thresholds)) fail(`Model "${shortName}": calibrated_thresholds must be a mapping`);
    const map: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.calibrated_thresholds)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) fail(`Model "${shortName}": threshold "${k}" must be a finite number`);
      map[k] = v;
    }
    thresholds = Object.freeze(map);
  }
  const calibrationSet = typeof raw.calibration_set === 'string' && raw.calibration_set.trim() ? raw.calibration_set.trim() : undefined;
  if (thresholds && Object.keys(thresholds).length > 0 && !calibrationSet) fail(`Model "${shortName}": calibrated_thresholds requires calibration_set naming what it was calibrated on`);
  const spec: ModelSpec = Object.freeze({
    short_name: shortName, provider, provider_model_id: providerModelId, trust_kind: trustKind, trust_label: trustLabel,
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}), capabilities,
    ...(minRamGb !== undefined ? { min_ram_gb: minRamGb } : {}), ...(quirks ? { quirks } : {}), ...(thresholds ? { calibrated_thresholds: thresholds } : {}),
  });
  const policyErr = policy?.validateSpec?.(spec);
  if (policyErr) fail(policyErr);
  if (policy?.billed) validatePricing(spec);
  return { spec, ...(calibrationSet ? { calibrationSet } : {}) };
}

function validateJobEntry(job: ModelJob, spec: ModelSpec, calibrationSet: string | undefined, photoSearchEnabled: boolean): void {
  if (job === 'see' && spec.capabilities.vision !== true) fail(`Job "see" entry "${spec.short_name}": model lacks required capability "vision"`);
  if (job === 'answer' && (spec.context_window === undefined || spec.context_window <= 0)) fail(`Job "answer" entry "${spec.short_name}": model lacks required pinned context_window`);
  if (job === 'sort' && spec.capabilities.structured_output !== true) fail(`Job "sort" entry "${spec.short_name}": model lacks required capability "structured_output"`);
  if (job === 'embed') {
    if (spec.trust_kind !== 'local') fail(`Job "embed" entry "${spec.short_name}": embed models must run locally on this computer`);
    if (photoSearchEnabled && spec.capabilities.image_embed !== true) fail(`Job "embed" entry "${spec.short_name}": model lacks required capability "image_embed" while photo search is on`);
    for (const key of EMBED_THRESHOLDS) if (spec.calibrated_thresholds?.[key] === undefined) fail(`Job "embed" entry "${spec.short_name}": missing required calibrated threshold "${key}"`);
    if (!calibrationSet) fail(`Job "embed" entry "${spec.short_name}": missing calibration_set for calibrated thresholds`);
  }
}

export function buildModelsRegistry(
  defaultsRaw: unknown, overridesRaw?: unknown,
  options: { readonly photoSearchEnabled?: boolean; readonly allowedProviders?: ReadonlySet<string> } = {},
): ModelsRegistry {
  if (!isRecord(defaultsRaw)) fail('Default models.yaml must be a YAML mapping');
  if (overridesRaw !== undefined && overridesRaw !== null && !isRecord(overridesRaw)) fail('Owner models.yaml override must be a YAML mapping');
  const photoSearchEnabled = options.photoSearchEnabled ?? true, allowedProviders = options.allowedProviders ?? KNOWN_PROVIDERS;
  const overrides = isRecord(overridesRaw) ? overridesRaw : {};
  const mergedRaw: Record<string, unknown> = isRecord(defaultsRaw.models) ? { ...defaultsRaw.models } : {};
  const overriddenModels: string[] = [];
  if (overrides.models !== undefined && overrides.models !== null) {
    if (!isRecord(overrides.models)) fail('Owner models.yaml "models" section must be a mapping');
    for (const [k, v] of Object.entries(overrides.models)) {
      const base = mergedRaw[k];
      mergedRaw[k] = isRecord(v) && isRecord(base)
        ? { ...base, ...v, ...(isRecord(base.quirks) && isRecord(v.quirks) ? { quirks: { ...base.quirks, ...v.quirks } } : {}), ...(isRecord(base.capabilities) && isRecord(v.capabilities) ? { capabilities: { ...base.capabilities, ...v.capabilities } } : {}) }
        : v;
      overriddenModels.push(k);
    }
  }

  const models: Record<string, ModelSpec> = {}, calibrationSets: Record<string, string> = {};
  for (const [name, entry] of Object.entries(mergedRaw)) {
    const parsed = validateModelEntry(name, entry, allowedProviders);
    models[name] = parsed.spec;
    if (parsed.calibrationSet) calibrationSets[name] = parsed.calibrationSet;
  }

  const defJobs: Record<string, unknown> = isRecord(defaultsRaw.jobs) ? defaultsRaw.jobs : {};
  const ovJobsRaw = overrides.jobs !== undefined && overrides.jobs !== null ? overrides.jobs : {};
  if (!isRecord(ovJobsRaw)) fail('Owner models.yaml "jobs" section must be a mapping');
  const ovJobs: Record<string, unknown> = ovJobsRaw;
  for (const key of [...Object.keys(defJobs), ...Object.keys(ovJobs)]) {
    if (!VALID_JOBS.has(key)) fail(`Unknown job "${key}" in models.yaml (only ${MODEL_JOBS.join(', ')} are allowed)`);
  }

  const jobs = {} as Record<ModelJob, readonly ModelSpec[]>, jobShortNames = {} as Record<ModelJob, readonly string[]>, overriddenJobs: ModelJob[] = [];
  for (const job of MODEL_JOBS) {
    const hasOv = Object.prototype.hasOwnProperty.call(ovJobs, job);
    if (hasOv) overriddenJobs.push(job);
    const listRaw = hasOv ? ovJobs[job] : defJobs[job];
    if (listRaw === undefined || listRaw === null) { jobs[job] = Object.freeze([]); jobShortNames[job] = Object.freeze([]); continue; }
    if (!Array.isArray(listRaw)) fail(`Job "${job}": must be an ordered list of model short names`);
    if (job === 'embed' && listRaw.length > 1) fail('Job "embed": may list at most one model (embed never fails over at runtime)');
    const specs: ModelSpec[] = [], names: string[] = [];
    for (const item of listRaw) {
      if (typeof item !== 'string' || !item.trim()) fail(`Job "${job}": entry must be a non-empty model short name`);
      const spec = models[item];
      if (!spec) fail(`Job "${job}" entry "${item}": unknown model short name`);
      validateJobEntry(job, spec, calibrationSets[item], photoSearchEnabled);
      specs.push(spec); names.push(item);
    }
    jobs[job] = Object.freeze(specs); jobShortNames[job] = Object.freeze(names);
  }

  const calSource = overrides.job_calibration ?? defaultsRaw.job_calibration, rawCal: Record<string, unknown> = isRecord(calSource) ? calSource : {};
  const jobCalibration = {} as Record<ModelJob, JobCalibrationStatus>;
  for (const job of MODEL_JOBS) {
    const e = rawCal[job];
    if (isRecord(e)) {
      const s = e.status;
      if (s !== 'calibrated' && s !== 'uncalibrated' && s !== 'not_applicable') fail(`job_calibration.${job}: invalid status "${String(s)}"`);
      jobCalibration[job] = Object.freeze({ status: s, ...(typeof e.calibration_set === 'string' ? { calibration_set: e.calibration_set } : {}), ...(typeof e.note === 'string' ? { note: e.note } : {}) });
    } else jobCalibration[job] = Object.freeze({ status: 'uncalibrated' });
  }

  const frozenJobs = Object.freeze(jobs);
  return Object.freeze({
    models: Object.freeze(models), jobs: frozenJobs, jobShortNames: Object.freeze(jobShortNames),
    calibrationSets: Object.freeze(calibrationSets), jobCalibration: Object.freeze(jobCalibration),
    overriddenModels: Object.freeze(overriddenModels), overriddenJobs: Object.freeze(overriddenJobs),
    describeAssignments(availability?: Readonly<Record<string, ModelAvailability>>): readonly ModelJobAssignment[] {
      return MODEL_JOBS.map((job): ModelJobAssignment => {
        const chain = frozenJobs[job];
        if (chain.length === 0) return { job, chain, active: null, reason: 'No models configured for this job' };
        if (!availability) return { job, chain, active: chain[0]!, reason: `First configured model (${chain[0]!.trust_label})` };
        const skipped: string[] = [];
        for (const spec of chain) {
          const st = availability[spec.short_name];
          if (st?.available) {
            const p = skipped.length > 0 ? `Skipped ${skipped.join('; ')}; using ` : 'First reachable model: ';
            return { job, chain, active: spec, reason: `${p}${spec.short_name} (${spec.trust_label})` };
          }
          skipped.push(`${spec.short_name} (${st?.reason ?? 'unavailable'})`);
        }
        return { job, chain, active: null, reason: `No reachable model: ${skipped.join('; ')}` };
      });
    },
  });
}

function loadYamlDocument(text: string, label: string): unknown {
  try { return yaml.load(text); }
  catch (err) { fail(`Failed to parse ${label}: ${err instanceof Error ? err.message : String(err)}`); }
}

export function parseModelsYaml(
  defaultsYaml: string, overridesYaml?: string,
  options?: { readonly photoSearchEnabled?: boolean; readonly allowedProviders?: ReadonlySet<string> },
): ModelsRegistry {
  const defaultsRaw = loadYamlDocument(defaultsYaml, 'default models.yaml');
  const overridesRaw = overridesYaml?.trim() ? loadYamlDocument(overridesYaml, 'owner models.yaml') : undefined;
  return buildModelsRegistry(defaultsRaw, overridesRaw, options);
}

export async function loadModelsRegistry(options: LoadModelsOptions = {}): Promise<ModelsRegistry> {
  const defaultsYaml = await readFile(options.defaultFilePath ?? fileURLToPath(new URL('../models.yaml', import.meta.url)), 'utf8');
  let overridesYaml: string | undefined;
  if (options.dataDir) {
    try { overridesYaml = await readFile(join(options.dataDir, 'models.yaml'), 'utf8'); }
    catch (err) { if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err; }
  }
  return parseModelsYaml(defaultsYaml, overridesYaml, options);
}
