// Owner's own OpenAI-compatible model server adapter (Plan 7, R46).

import type {
  Limits, ModelAvailability, ModelCallOptions, ModelJob, ModelJobInputMap, ModelProvider, ModelRunResult, ModelSpec,
} from '@olympus/memory-core';
import { cancelledError, modelError, probeOpenAIModels, runOpenAICompatJob, wrapAdapterError } from './shared.ts';

export interface ServerProviderOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly supportedJobs?: readonly ModelJob[];
  readonly limits?: Limits;
}

const DEFAULT_SERVER_JOBS: readonly ModelJob[] = ['answer', 'sort', 'rerank', 'see', 'transcribe'];

export function createServerProvider(options: ServerProviderOptions = {}): ModelProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    providerId: 'server',
    trustKind: 'provider_promise',
    trustLabel: "the provider's promise",
    supportedJobs: options.supportedJobs ?? DEFAULT_SERVER_JOBS,

    async isAvailable(spec: ModelSpec, signal?: AbortSignal): Promise<ModelAvailability> {
      if (signal?.aborted) throw cancelledError(spec, signal.reason);
      if (!options.baseUrl?.trim()) return { available: false, reason: 'No owner model server URL configured' };
      return probeOpenAIModels(options.baseUrl, options.apiKey, fetchImpl, spec, signal);
    },

    async run<J extends ModelJob>(job: J, spec: ModelSpec, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      try {
        if (callOptions?.signal?.aborted) throw cancelledError(spec, callOptions.signal.reason);
        if (!options.baseUrl?.trim()) throw modelError('unavailable', spec, false, 'No owner model server URL configured');
        return await runOpenAICompatJob(job, spec, input, {
          providerId: 'server', baseUrl: options.baseUrl, apiKey: options.apiKey, fetchImpl, spendBucket: 'local',
          ...(options.limits ? { limits: options.limits } : {}),
        }, callOptions);
      } catch (err) {
        throw wrapAdapterError(err, spec, callOptions?.signal);
      }
    },
  };
}
