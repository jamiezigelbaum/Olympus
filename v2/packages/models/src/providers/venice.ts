// Venice adapter: private (provider's promise), tee, and e2ee modes; refuses anonymized (Plan 7, review sec 8).

import type {
  Limits, ModelAvailability, ModelCallOptions, ModelJob, ModelJobInputMap, ModelProvider, ModelRunResult, ModelSpec,
} from '@olympus/memory-core';
import { cancelledError, modelError, runOpenAICompatJob } from './shared.ts';

export type VeniceMode = 'private' | 'tee' | 'e2ee';
export interface VeniceProviderOptions { readonly apiKey?: string; readonly baseUrl?: string; readonly fetchImpl?: typeof fetch; readonly limits?: Limits; }
export const DEFAULT_VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const VENICE_JOBS: readonly ModelJob[] = ['answer', 'sort', 'see', 'transcribe'];

function validateVeniceMode(spec: ModelSpec): VeniceMode {
  const mode = spec.quirks?.venice_mode;
  if (mode === 'private' || mode === 'tee' || mode === 'e2ee') {
    if (mode === 'private' && spec.trust_kind !== 'provider_promise') {
      throw modelError('provider_error', 'venice', spec.short_name, false, `Venice private-mode entry "${spec.short_name}" must use trust_kind "provider_promise"`);
    }
    return mode;
  }
  throw modelError('provider_error', 'venice', spec.short_name, false, `Venice entry "${spec.short_name}" has disallowed venice_mode "${String(mode)}" (anonymized is refused)`);
}

export function createVeniceProvider(options: VeniceProviderOptions = {}): ModelProvider {
  const apiKey = options.apiKey?.trim() ?? '';
  const baseUrl = options.baseUrl ?? DEFAULT_VENICE_BASE_URL;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    providerId: 'venice',
    trustKind: 'provider_promise',
    trustLabel: "the provider's promise",
    supportedJobs: VENICE_JOBS,

    async isAvailable(): Promise<ModelAvailability> {
      return apiKey ? { available: true } : { available: false, reason: 'No Venice API key configured' };
    },

    async run<J extends ModelJob>(job: J, spec: ModelSpec, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      if (callOptions?.signal?.aborted) throw cancelledError('venice', spec.short_name, callOptions.signal.reason);
      if (!apiKey) throw modelError('unavailable', 'venice', spec.short_name, false, 'No Venice API key configured');
      validateVeniceMode(spec);
      return runOpenAICompatJob(job, spec, input, {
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
    },
  };
}
