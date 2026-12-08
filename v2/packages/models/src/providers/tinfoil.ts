// Tinfoil adapter: default secure provider using official SecureClient (EHBP + attestation).
// Pure data + pure functions; transport.ts executes ready(), fetch(), timers, and spend metering.

import { AttestationError, ConfigurationError, SecureClient } from 'tinfoil';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type Limits,
  type ModelJob,
  type ModelProvider,
  type ModelSpec,
  type ModelSpendLedger,
  type SortJobInput,
  type SortVerdict,
} from '@olympus/memory-core';
import {
  assertMaxInputChars,
  modelError,
  type HttpJobPlan,
  type HttpJobStep,
} from '../codecs.ts';
import { createTransportProvider } from './transport.ts';
import {
  admitBaseJob,
  admitBaseModel,
  type AdmitContext,
  type AttestedClientHandle,
  type ProviderDescriptor,
} from './types.ts';

export type TinfoilAttestedClient = AttestedClientHandle;

export interface TinfoilProviderOptions {
  readonly apiKey?: string;
  readonly userCacheSecret?: string;
  readonly limits: Limits;
  readonly spending?: ModelSpendLedger;
  readonly spendBucket?: string;
  readonly clientFactory?: (config: {
    readonly transport: 'ehbp';
    readonly userCacheSecret?: string;
  }) => TinfoilAttestedClient;
}

const TINFOIL_JOBS: readonly ModelJob[] = ['answer', 'sort', 'see', 'transcribe'];

export const tinfoilDescriptor: ProviderDescriptor = {
  providerId: 'tinfoil',
  trustKind: 'sealed_hardware',
  trustLabel: 'sealed hardware, checked by Olympus on each connection',
  billed: true,
  supportedJobs: TINFOIL_JOBS,

  admitModel(spec: ModelSpec): string | null {
    return admitBaseModel(tinfoilDescriptor, spec);
  },

  admit(spec: ModelSpec, job: ModelJob, context: AdmitContext): string | null {
    const err = tinfoilDescriptor.admitModel(spec);
    if (err) return err;
    if (spec.quirks?.tinfoil_endpoint === 'decisions' && job !== 'sort') {
      return (
        `Job "${job}" entry "${spec.short_name}": ` +
        'Tinfoil decisions endpoint only supports "sort"'
      );
    }
    return admitBaseJob(tinfoilDescriptor, spec, job, context);
  },
};

function buildDecisionsSortPlan(spec: ModelSpec, input: SortJobInput): HttpJobPlan<'sort'> {
  const seen = new Set<string>();
  const steps: HttpJobStep[] = [];
  for (const item of input.items) {
    const key = `${item.item_id}\0${item.window_index}`;
    if (seen.has(key)) {
      const msg = `Duplicate item/window (${item.item_id}, ${item.window_index}) in sort request`;
      throw modelError('bad_output', spec, false, msg);
    }
    seen.add(key);
    const bodyText = [item.title, item.metadata_summary, item.text].filter(Boolean).join('\n');
    assertMaxInputChars([bodyText], spec);
    steps.push({
      path: '/decisions',
      payload: {
        kind: 'json',
        body: {
          model: spec.provider_model_id,
          input: bodyText,
          questions: [
            {
              type: 'choice',
              name: 'level',
              instructions: input.policy_prompt,
              choices: [{ value: 'Private' }, { value: 'Secure' }],
            },
          ],
        },
      },
      fallbackInputChars: Math.max(1, input.policy_prompt.length + bodyText.length),
      parseJson(data) {
        const r = data as {
          answers?: Array<{ probabilities?: Array<{ value?: string; probability?: number }> }>;
          usage?: { prompt_tokens?: number; input_tokens?: number };
        } | null;
        const probs = r?.answers?.[0]?.probabilities;
        const pPriv = Array.isArray(probs)
          ? probs.find((p) => p.value === 'Private')?.probability
          : undefined;
        const pSec = Array.isArray(probs)
          ? probs.find((p) => p.value === 'Secure')?.probability
          : undefined;
        if (
          typeof pPriv !== 'number' ||
          !Number.isFinite(pPriv) ||
          typeof pSec !== 'number' ||
          !Number.isFinite(pSec)
        ) {
          const msg = `tinfoil (${spec.short_name}) decision missing Private/Secure probabilities`;
          throw modelError('bad_output', spec, false, msg);
        }
        const isPriv = pPriv > pSec;
        const verdict: SortVerdict = {
          item_id: item.item_id,
          window_index: item.window_index,
          level: isPriv ? LEVEL_PRIVATE : LEVEL_SECURE,
          reason: isPriv ? 'Decision favored Private' : 'Decision held Secure',
        };
        const uIn = r?.usage?.prompt_tokens ?? r?.usage?.input_tokens;
        const usage =
          typeof uIn === 'number' && Number.isFinite(uIn)
            ? { inputTokens: uIn, outputTokens: 0 }
            : undefined;
        return { value: verdict, ...(usage ? { usage } : {}) };
      },
    });
  }
  return { steps, assemble: (values) => ({ verdicts: values as SortVerdict[] }) };
}

export function createTinfoilProvider(options: TinfoilProviderOptions): ModelProvider {
  const apiKey = options.apiKey?.trim() ?? '';
  let cached: TinfoilAttestedClient | null = null;
  const getClient = (): TinfoilAttestedClient => {
    if (!cached) {
      const factory = options.clientFactory ?? ((cfg) => new SecureClient(cfg));
      cached = factory({
        transport: 'ehbp',
        ...(options.userCacheSecret ? { userCacheSecret: options.userCacheSecret } : {}),
      });
    }
    return cached;
  };
  return createTransportProvider({
    descriptor: tinfoilDescriptor,
    configured: apiKey.length > 0,
    unconfiguredReason: 'No Tinfoil API key configured',
    apiKey,
    limits: options.limits,
    spending: options.spending,
    spendBucket: options.spendBucket,
    pathPrefix: '/v1',
    preflight: {
      kind: 'attested',
      proofLifetime: 'connection',
      getClient,
      isTrustFailure: (err) => err instanceof AttestationError || err instanceof ConfigurationError,
      formatTrustFailure: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        return `Tinfoil sealed-hardware attestation check failed; refusing to send: ${msg}`;
      },
    },
    customHttpPlan<J extends ModelJob>(job: J, spec: ModelSpec, input: unknown) {
      if (job === 'sort' && spec.quirks?.tinfoil_endpoint === 'decisions') {
        return buildDecisionsSortPlan(spec, input as SortJobInput) as unknown as HttpJobPlan<J>;
      }
      return null;
    },
  });
}
