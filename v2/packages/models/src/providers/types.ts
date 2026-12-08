// Shared adapter & descriptor contracts for src/providers/.
// Adapters are pure data + pure functions; transport.ts is the sole request sender.

import type {
  Limits,
  ModelAvailability,
  ModelJob,
  ModelJobInputMap,
  ModelSpec,
  ModelSpendLedger,
  ModelTrustKind,
} from '@olympus/memory-core';
import { readNonNegativeQuirk, type HttpJobPlan, type PreparedMedia } from '../codecs.ts';
import type { LocalRunnerSupervisor } from '../local-runner/supervisor.ts';
import type { SpendGate } from './spend-gate.ts';

export interface AdmitContext {
  readonly photoSearchEnabled: boolean;
}

export interface ProviderDescriptor {
  readonly providerId: string;
  readonly trustKind: ModelTrustKind;
  readonly trustLabel: string;
  readonly billed: boolean;
  readonly supportedJobs: readonly ModelJob[];
  admitModel(spec: ModelSpec): string | null;
  admit(spec: ModelSpec, job: ModelJob, context: AdmitContext): string | null;
}

export type TrustCheckResult =
  | { readonly ok: true; readonly verifiedTrustKind: ModelTrustKind }
  | { readonly ok: false; readonly reason: string; readonly retryable?: boolean };

export type TrustProofLifetime = 'recheck' | 'connection';

export interface AttestedClientHandle {
  ready(): Promise<void>;
  readonly fetch: typeof fetch;
}

export type PreflightSpec =
  | {
      readonly kind: 'http';
      readonly path: string;
      readonly method: 'GET' | 'HEAD';
      readonly proofLifetime: TrustProofLifetime;
      verify(status: number, bodyText: string, spec: ModelSpec): TrustCheckResult;
    }
  | {
      readonly kind: 'attested';
      readonly proofLifetime: TrustProofLifetime;
      getClient(): AttestedClientHandle;
      isTrustFailure(err: unknown): boolean;
      formatTrustFailure(err: unknown): string;
    }
  | {
      readonly kind: 'local';
      readonly proofLifetime: TrustProofLifetime;
      check(spec: ModelSpec): ModelAvailability;
    };

export interface ProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  readonly configured: boolean;
  readonly unconfiguredReason?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly limits: Limits;
  readonly spending?: ModelSpendLedger;
  readonly spendBucket?: string;
  readonly supervisor?: LocalRunnerSupervisor;
  readonly pathPrefix?: string;
  readonly preflight: PreflightSpec;
  readonly extraChatBody?: (spec: ModelSpec) => Readonly<Record<string, unknown>>;
  customHttpPlan?<J extends ModelJob>(
    job: J,
    spec: ModelSpec,
    input: ModelJobInputMap[J],
    limits: Limits,
    media: PreparedMedia,
  ): HttpJobPlan<J> | null;
}

export interface BillingBinding {
  readonly limits: Limits;
  readonly spending?: ModelSpendLedger;
  readonly spendBucket: string;
  readonly now: () => number;
  readonly spendGate?: SpendGate;
}

const EMBED_THRESHOLDS = ['relevance_bar', 'photo_margin_high', 'photo_margin_low'] as const;

export const PRICING_QUIRK_KEYS = [
  'pricing_microusd_per_1m_in',
  'pricing_microusd_per_1m_out',
  'pricing_microusd_per_audio_second',
  'pricing_microusd_per_image',
  'pricing_microusd_per_call',
] as const;

export type PricingQuirkKey = (typeof PRICING_QUIRK_KEYS)[number];

export function hasPositivePricing(spec: ModelSpec): boolean {
  const inP = readNonNegativeQuirk(spec, 'pricing_microusd_per_1m_in');
  const outP = readNonNegativeQuirk(spec, 'pricing_microusd_per_1m_out');
  const hasToken = inP !== undefined && outP !== undefined && (inP > 0 || outP > 0);
  const hasUnit =
    (readNonNegativeQuirk(spec, 'pricing_microusd_per_audio_second') ?? 0) > 0 ||
    (readNonNegativeQuirk(spec, 'pricing_microusd_per_image') ?? 0) > 0 ||
    (readNonNegativeQuirk(spec, 'pricing_microusd_per_call') ?? 0) > 0;
  return hasToken || hasUnit;
}

/** Shared model-level admission (trust_kind + billed pricing) called by each adapter. */
export function admitBaseModel(desc: ProviderDescriptor, spec: ModelSpec): string | null {
  if (spec.trust_kind !== desc.trustKind) {
    return (
      `Model "${spec.short_name}": provider "${desc.providerId}" cannot claim ` +
      `trust_kind "${spec.trust_kind}" (allowed: ${desc.trustKind})`
    );
  }
  if (desc.billed && !hasPositivePricing(spec)) {
    return (
      `Model "${spec.short_name}": billed provider "${desc.providerId}" ` +
      'requires positive pricing in quirks'
    );
  }
  return null;
}

/** Shared job-level admission (supportedJobs, capabilities, thresholds) called by each adapter. */
export function admitBaseJob(
  desc: ProviderDescriptor,
  spec: ModelSpec,
  job: ModelJob,
  context: AdmitContext,
): string | null {
  if (job === 'embed' && spec.trust_kind !== 'local') {
    return `Job "embed" entry "${spec.short_name}": embed models must run locally on this computer`;
  }
  if (!desc.supportedJobs.includes(job)) {
    return (
      `Job "${job}" entry "${spec.short_name}": ` +
      `provider "${desc.providerId}" does not support "${job}"`
    );
  }
  if (job === 'see' && spec.capabilities.vision !== true) {
    return `Job "see" entry "${spec.short_name}": model lacks required capability "vision"`;
  }
  if (job === 'answer' && (spec.context_window === undefined || spec.context_window <= 0)) {
    return `Job "answer" entry "${spec.short_name}": model lacks required pinned context_window`;
  }
  if (job === 'sort' && spec.capabilities.structured_output !== true) {
    return (
      `Job "sort" entry "${spec.short_name}": ` +
      'model lacks required capability "structured_output"'
    );
  }
  if (job === 'embed') {
    if (context.photoSearchEnabled && spec.capabilities.image_embed !== true) {
      return `Job "embed" entry "${spec.short_name}": model lacks required "image_embed"`;
    }
    for (const key of EMBED_THRESHOLDS) {
      if (spec.calibrated_thresholds?.[key] === undefined) {
        return `Job "embed" entry "${spec.short_name}": missing required threshold "${key}"`;
      }
    }
  }
  return null;
}
