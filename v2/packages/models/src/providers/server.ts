// Owner's own OpenAI-compatible model server adapter (Plan 7, R46).

import type { ModelAvailability, ModelCallOptions, ModelJob, ModelJobInputMap, ModelProvider, ModelRunResult, ModelSpec } from '@olympus/memory-core';
import { callError, cancelledError } from '../errors.ts';
import { probeOpenAIModels, runOpenAICompatJob } from './shared.ts';

export interface ServerProviderOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly supportedJobs?: readonly ModelJob[];
}

const DEFAULT_SERVER_JOBS: readonly ModelJob[] = ['answer', 'sort', 'rerank', 'see', 'transcribe'];

export function createServerProvider(options: ServerProviderOptions = {}): ModelProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    providerId: 'server',
    trustKind: 'local',
    trustLabel: 'on this computer',
    supportedJobs: options.supportedJobs ?? DEFAULT_SERVER_JOBS,

    async isAvailable(_spec: ModelSpec, signal?: AbortSignal): Promise<ModelAvailability> {
      if (!options.baseUrl?.trim()) return { available: false, reason: 'No owner model server URL configured' };
      return probeOpenAIModels(options.baseUrl, options.apiKey, fetchImpl, signal);
    },

    async run<J extends ModelJob>(job: J, spec: ModelSpec, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      if (callOptions?.signal?.aborted) throw cancelledError('server', spec.short_name, callOptions.signal.reason);
      if (!options.baseUrl?.trim()) throw callError('unavailable', 'server', spec.short_name, false, 'No owner model server URL configured');
      return runOpenAICompatJob(job, spec, input, {
        providerId: 'server', baseUrl: options.baseUrl, apiKey: options.apiKey, fetchImpl, spendBucket: 'local',
      }, callOptions);
    },
  };
}
