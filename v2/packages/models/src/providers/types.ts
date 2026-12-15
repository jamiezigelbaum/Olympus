// Shared adapter & descriptor contracts for src/providers/.
// Adapters are pure data + pure functions; transport.ts is the sole request sender.

import type * as MC from '@olympus/memory-core';
import {
  readNonNegativeQuirk,
  type HttpJobPlan,
  type ModelErrorDetail,
  type PreparedMedia,
} from '../codecs.ts';
import { resolveEmbedEntry } from '../local-runner/embed-config.ts';
import type { LocalRunnerSupervisor } from '../local-runner/supervisor.ts';
import type { SpendGate } from './spend-gate.ts';

export interface AdmitContext {
  readonly photoSearchEnabled: boolean;
}

export interface ProviderDescriptor {
  readonly providerId: string;
  readonly displayName?: string;
  readonly apiKeyEnvVar?: string;
  readonly trustKind: MC.ModelTrustKind;
  readonly trustLabel: string;
  readonly billed: boolean;
  readonly billingUrl?: string;
  readonly supportedJobs: readonly MC.ModelJob[];
  admitModel(spec: MC.ModelSpec): string | null;
  admit(spec: MC.ModelSpec, job: MC.ModelJob, context: AdmitContext): string | null;
}

export type TrustCheckFailure = 'error_status' | 'unreadable' | 'trust_mismatch';
export type TrustCheckResult =
  | {
      readonly ok: true;
      readonly verifiedTrustKind: MC.ModelTrustKind;
      readonly resolvedModelId?: string;
    }
  | {
      readonly ok: false;
      readonly failure: TrustCheckFailure;
      readonly detail?: ModelErrorDetail;
      readonly status?: number;
    };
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
      verify(status: number, bodyText: string, spec: MC.ModelSpec): TrustCheckResult;
    }
  | {
      readonly kind: 'attested';
      readonly proofLifetime: TrustProofLifetime;
      getClient(): AttestedClientHandle;
      isTrustFailure(err: unknown): boolean;
    }
  | {
      readonly kind: 'local';
      readonly proofLifetime: TrustProofLifetime;
      check(spec: MC.ModelSpec): MC.ModelAvailability;
    };

export interface ProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  readonly configured: boolean;
  readonly unconfiguredReason?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly limits: MC.Limits;
  readonly spending?: MC.ModelSpendLedger;
  readonly spendBucket?: string;
  readonly supervisor?: LocalRunnerSupervisor;
  readonly pathPrefix?: string;
  readonly preflight: PreflightSpec;
  readonly extraChatBody?: (spec: MC.ModelSpec) => Readonly<Record<string, unknown>>;
  customHttpPlan?<J extends MC.ModelJob>(
    job: J,
    spec: MC.ModelSpec,
    input: MC.ModelJobInputMap[J],
    limits: MC.Limits,
    media: PreparedMedia,
  ): HttpJobPlan<J> | null;
}

export interface BillingBinding {
  readonly limits: MC.Limits;
  readonly spending?: MC.ModelSpendLedger;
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

export function hasPositivePricing(spec: MC.ModelSpec): boolean {
  const inP = readNonNegativeQuirk(spec, 'pricing_microusd_per_1m_in');
  const outP = readNonNegativeQuirk(spec, 'pricing_microusd_per_1m_out');
  return (
    (inP !== undefined && outP !== undefined && (inP > 0 || outP > 0)) ||
    (readNonNegativeQuirk(spec, 'pricing_microusd_per_audio_second') ?? 0) > 0 ||
    (readNonNegativeQuirk(spec, 'pricing_microusd_per_image') ?? 0) > 0 ||
    (readNonNegativeQuirk(spec, 'pricing_microusd_per_call') ?? 0) > 0
  );
}

export function admitBaseModel(desc: ProviderDescriptor, spec: MC.ModelSpec): string | null {
  const allowedKinds =
    desc.providerId === 'server'
      ? new Set<MC.ModelTrustKind>(['owner_server', 'provider_promise'])
      : new Set<MC.ModelTrustKind>([desc.trustKind]);
  if (!allowedKinds.has(spec.trust_kind)) {
    return `Model "${spec.short_name}": provider "${desc.providerId}" cannot claim trust_kind "${spec.trust_kind}" (allowed: ${desc.trustKind})`;
  }
  if (desc.billed && !hasPositivePricing(spec)) {
    return `Model "${spec.short_name}": billed provider "${desc.providerId}" requires positive pricing in quirks`;
  }
  return null;
}

export function admitBaseJob(
  desc: ProviderDescriptor,
  spec: MC.ModelSpec,
  job: MC.ModelJob,
  context: AdmitContext,
): string | null {
  const prefix = `Job "${job}" entry "${spec.short_name}"`;
  if (job === 'embed' && spec.trust_kind !== 'local')
    return `${prefix}: embed models must run locally on this computer`;
  if (!desc.supportedJobs.includes(job))
    return `${prefix}: provider "${desc.providerId}" does not support "${job}"`;
  if (job === 'see' && spec.capabilities.vision !== true)
    return `${prefix}: model lacks required capability "vision"`;
  if (job === 'answer' && !(spec.context_window && spec.context_window > 0))
    return `${prefix}: model lacks required pinned context_window`;
  if (job === 'sort' && spec.capabilities.structured_output !== true)
    return `${prefix}: model lacks required capability "structured_output"`;
  if (job === 'embed') {
    if (context.photoSearchEnabled && spec.capabilities.image_embed !== true)
      return `${prefix}: model lacks required "image_embed"`;
    for (const k of EMBED_THRESHOLDS) {
      if (spec.calibrated_thresholds?.[k] === undefined)
        return `${prefix}: missing required threshold "${k}"`;
    }
    const resolved = resolveEmbedEntry(spec);
    if (typeof resolved === 'string') return resolved;
  }
  return null;
}
