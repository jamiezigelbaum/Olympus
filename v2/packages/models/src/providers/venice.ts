// Venice adapter: Milestone 1 verifies privacy class from Venice's own /models list.
// Self-declared trust fields (venice_mode) and unverified TEE/E2EE entries are refused at load.

import type * as MC from '@olympus/memory-core';
import { createTransportProvider } from './transport.ts';
import {
  admitBaseJob,
  admitBaseModel,
  type ProviderDescriptor,
  type TrustCheckResult,
} from './types.ts';

export interface VeniceProviderOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly limits: MC.Limits;
  readonly spending?: MC.ModelSpendLedger;
  readonly spendBucket?: string;
}

export const DEFAULT_VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const VENICE_JOBS: readonly MC.ModelJob[] = ['answer', 'sort', 'see', 'transcribe'];
const UNVERIFIED_SEALED_PREFIX_RE = /^(?:tee|e2ee)[-_]/i;

export const veniceDescriptor: ProviderDescriptor = {
  providerId: 'venice',
  displayName: 'Venice',
  apiKeyEnvVar: 'VENICE_API_KEY',
  trustKind: 'provider_promise',
  trustLabel: "the provider's promise",
  billed: true,
  billingUrl: 'https://venice.ai',
  supportedJobs: VENICE_JOBS,
  admitModel(spec) {
    if (spec.quirks && Object.hasOwn(spec.quirks, 'venice_mode')) {
      return `Model "${spec.short_name}": self-declared trust field "venice_mode" is not allowed`;
    }
    if (UNVERIFIED_SEALED_PREFIX_RE.test(spec.provider_model_id)) {
      return `Model "${spec.short_name}": Venice TEE/E2EE model "${spec.provider_model_id}" is refused at load until attestation is verified`;
    }
    return admitBaseModel(veniceDescriptor, spec);
  },
  admit: (spec, job, context) =>
    veniceDescriptor.admitModel(spec) ?? admitBaseJob(veniceDescriptor, spec, job, context),
};

function verifyVeniceModelList(
  status: number,
  bodyText: string,
  spec: MC.ModelSpec,
): TrustCheckResult {
  if (status < 200 || status >= 300) return { ok: false, failure: 'error_status', status };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, failure: 'unreadable' };
  }
  const data = (parsed as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return { ok: false, failure: 'unreadable' };
  const found = data.find(
    (item): item is { id?: string; model_spec?: { privacy?: string } } =>
      typeof item === 'object' &&
      item !== null &&
      (item as { id?: unknown }).id === spec.provider_model_id,
  );
  if (!found) return { ok: false, failure: 'trust_mismatch' };
  const privacy = found.model_spec?.privacy;
  if (privacy === 'private') return { ok: true, verifiedTrustKind: 'provider_promise' };
  if (privacy === 'anonymized') {
    return { ok: false, failure: 'trust_mismatch', detail: 'trust_anonymized' };
  }
  return { ok: false, failure: 'trust_mismatch' };
}

export function createVeniceProvider(options: VeniceProviderOptions): MC.ModelProvider {
  const apiKey = options.apiKey?.trim() ?? '';
  return createTransportProvider({
    descriptor: veniceDescriptor,
    configured: apiKey.length > 0,
    unconfiguredReason: 'No Venice API key configured',
    baseUrl: options.baseUrl ?? DEFAULT_VENICE_BASE_URL,
    apiKey,
    fetchImpl: options.fetchImpl,
    limits: options.limits,
    spending: options.spending,
    spendBucket: options.spendBucket,
    preflight: {
      kind: 'http',
      path: '/models?type=all',
      method: 'GET',
      proofLifetime: 'recheck',
      verify: verifyVeniceModelList,
    },
    extraChatBody: (spec) => ({
      venice_parameters: {
        enable_web_search: 'off',
        enable_web_scraping: false,
        enable_web_citations: false,
        include_venice_system_prompt: false,
        strip_thinking_response: true,
        disable_thinking: spec.quirks?.disable_thinking === true,
      },
    }),
  });
}
