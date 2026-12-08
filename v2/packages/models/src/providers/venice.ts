// Venice adapter: Milestone 1 supports no-retention private mode only ("the provider's promise").

import type {
  Limits, ModelAvailability, ModelCallOptions, ModelJob, ModelJobInputMap, ModelProvider, ModelRunResult, ModelSpec,
} from '@olympus/memory-core';
import { validateVeniceSpec } from './base.ts';
import { cancelledError, modelError, runOpenAICompatJob, wrapAdapterError } from './shared.ts';

export type VeniceMode = 'private';
export interface VeniceProviderOptions { readonly apiKey?: string; readonly baseUrl?: string; readonly fetchImpl?: typeof fetch; readonly limits?: Limits; }
export const DEFAULT_VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const VENICE_JOBS: readonly ModelJob[] = ['answer', 'sort', 'see', 'transcribe'];

export function createVeniceProvider(options: VeniceProviderOptions = {}): ModelProvider {
  const apiKey = options.apiKey?.trim() ?? '';
  const baseUrl = options.baseUrl ?? DEFAULT_VENICE_BASE_URL;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    providerId: 'venice',
    trustKind: 'provider_promise',
    trustLabel: "the provider's promise",
    supportedJobs: VENICE_JOBS,

    async isAvailable(spec: ModelSpec, signal?: AbortSignal): Promise<ModelAvailability> {
      if (signal?.aborted) throw cancelledError(spec, signal.reason);
      const policyErr = validateVeniceSpec(spec);
      if (policyErr) return { available: false, reason: policyErr };
      return apiKey ? { available: true } : { available: false, reason: 'No Venice API key configured' };
    },

    async run<J extends ModelJob>(job: J, spec: ModelSpec, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      try {
        if (callOptions?.signal?.aborted) throw cancelledError(spec, callOptions.signal.reason);
        if (!apiKey) throw modelError('unavailable', spec, false, 'No Venice API key configured');
        const policyErr = validateVeniceSpec(spec);
        if (policyErr) throw modelError('provider_error', spec, false, policyErr);
        return await runOpenAICompatJob(job, spec, input, {
          providerId: 'venice', baseUrl, apiKey, fetchImpl, spendBucket: 'providers',
          ...(options.limits ? { limits: options.limits } : {}),
          extraBody: (s) => ({
            venice_parameters: {
              enable_web_search: 'off', enable_web_scraping: false, enable_web_citations: false,
              include_venice_system_prompt: false, strip_thinking_response: true,
              disable_thinking: s.quirks?.disable_thinking === true,
            },
          }),
        }, callOptions);
      } catch (err) {
        throw wrapAdapterError(err, spec, callOptions?.signal);
      }
    },
  };
}
