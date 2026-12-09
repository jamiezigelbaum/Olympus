// Tinfoil adapter: default secure provider using official SecureClient (EHBP + attestation).
// Pure data + pure functions; transport.ts executes ready(), fetch(), timers, and spend metering.

import { AttestationError, ConfigurationError, SecureClient } from 'tinfoil';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '@olympus/memory-core';
import type * as MC from '@olympus/memory-core';
import {
  CodecFailure,
  assertMaxInputChars,
  type HttpJobPlan,
  type HttpJobStep,
} from '../codecs.ts';
import { createTransportProvider } from './transport.ts';
import {
  admitBaseJob,
  admitBaseModel,
  type AttestedClientHandle,
  type ProviderDescriptor,
} from './types.ts';

export type TinfoilAttestedClient = AttestedClientHandle;

export interface TinfoilProviderOptions {
  readonly apiKey?: string;
  readonly userCacheSecret?: string;
  readonly limits: MC.Limits;
  readonly spending?: MC.ModelSpendLedger;
  readonly spendBucket?: string;
  readonly clientFactory?: (config: {
    readonly transport: 'ehbp';
    readonly userCacheSecret?: string;
  }) => TinfoilAttestedClient;
}

export const tinfoilDescriptor: ProviderDescriptor = {
  providerId: 'tinfoil',
  trustKind: 'sealed_hardware',
  trustLabel: 'sealed hardware, checked by Olympus on each connection',
  billed: true,
  supportedJobs: ['answer', 'sort', 'see', 'transcribe'],
  admitModel: (spec) => admitBaseModel(tinfoilDescriptor, spec),
  admit(spec, job, context) {
    const err = tinfoilDescriptor.admitModel(spec);
    if (err) return err;
    if (spec.quirks?.tinfoil_endpoint === 'decisions' && job !== 'sort') {
      return `Job "${job}" entry "${spec.short_name}": Tinfoil decisions endpoint only supports "sort"`;
    }
    return admitBaseJob(tinfoilDescriptor, spec, job, context);
  },
};

function buildDecisionsSortPlan(spec: MC.ModelSpec, input: MC.SortJobInput): HttpJobPlan<'sort'> {
  const seen = new Set<string>();
  const steps: HttpJobStep[] = [];
  for (const item of input.items) {
    const key = `${item.item_id}\0${item.window_index}`;
    if (seen.has(key))
      throw new CodecFailure(
        'decode_failed',
        `Duplicate item/window (${item.item_id}, ${item.window_index}) in sort request`,
      );
    seen.add(key);
    const bodyText = [item.title, item.metadata_summary, item.text].filter(Boolean).join('\n');
    assertMaxInputChars([bodyText], spec);
    const question = {
      type: 'choice',
      name: 'level',
      instructions: input.policy_prompt,
      choices: [{ value: 'Private' }, { value: 'Secure' }],
    };
    steps.push({
      path: '/decisions',
      payload: {
        kind: 'json',
        body: { model: spec.provider_model_id, input: bodyText, questions: [question] },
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
        const ok =
          typeof pPriv === 'number' &&
          Number.isFinite(pPriv) &&
          typeof pSec === 'number' &&
          Number.isFinite(pSec);
        if (!ok)
          throw new CodecFailure(
            'decode_failed',
            `tinfoil (${spec.short_name}) decision missing Private/Secure probabilities`,
          );
        const isPriv = pPriv > pSec;
        const verdict: MC.SortVerdict = {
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
  return { steps, assemble: (values) => ({ verdicts: values as MC.SortVerdict[] }) };
}

export function createTinfoilProvider(options: TinfoilProviderOptions): MC.ModelProvider {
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
      formatTrustFailure: (err) =>
        `Tinfoil sealed-hardware attestation check failed; refusing to send: ${err instanceof Error ? err.message : String(err)}`,
    },
    customHttpPlan<J extends MC.ModelJob>(job: J, spec: MC.ModelSpec, input: unknown) {
      return job === 'sort' && spec.quirks?.tinfoil_endpoint === 'decisions'
        ? (buildDecisionsSortPlan(spec, input as MC.SortJobInput) as unknown as HttpJobPlan<J>)
        : null;
    },
  });
}
