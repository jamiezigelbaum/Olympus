// Local provider adapter: dispatches embed-stdio and llama-server via LocalRunnerSupervisor (Plan 7, 11.1).

import type {
  EmbedJobInput, EmbedOutputItem, Limits, ModelAvailability, ModelCallOptions, ModelJob,
  ModelJobInputMap, ModelJobOutputMap, ModelProvider, ModelRunResult, ModelSpec,
} from '@olympus/memory-core';
import type { LocalRunnerSupervisor } from '../local-runner/supervisor.ts';
import { readModelCapQuirk } from '../registry.ts';
import { assertMaxInputChars, cancelledError, modelError, runOpenAICompatJob, sliceBatches } from './shared.ts';

export interface LocalProviderOptions {
  readonly supervisor: LocalRunnerSupervisor;
  readonly fetchImpl?: typeof fetch;
  readonly supportedJobs?: readonly ModelJob[];
  readonly limits?: Limits;
}

const DEFAULT_LOCAL_JOBS: readonly ModelJob[] = ['embed', 'sort', 'answer'];

export function createLocalProvider(options: LocalProviderOptions): ModelProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    providerId: 'local',
    trustKind: 'local',
    trustLabel: 'on this computer',
    supportedJobs: options.supportedJobs ?? DEFAULT_LOCAL_JOBS,

    async isAvailable(spec: ModelSpec): Promise<ModelAvailability> { return options.supervisor.checkAvailability(spec); },

    async run<J extends ModelJob>(job: J, spec: ModelSpec, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      if (callOptions?.signal?.aborted) throw cancelledError('local', spec.short_name, callOptions.signal.reason);
      const started = Date.now();
      return options.supervisor.withRunner(spec, callOptions?.signal, async (handle) => {
        if (handle.kind === 'embed-stdio' && 'embed' in handle) {
          if (job !== 'embed') throw modelError('provider_error', 'local', spec.short_name, false, `Runner "embed-stdio" only supports job "embed", got "${job}"`);
          const req = input as EmbedJobInput;
          assertMaxInputChars(req.items.map((i) => i.text), spec, 'local');
          const batches = sliceBatches(req.items, readModelCapQuirk(spec, 'max_batch_items'));
          const vectors: EmbedOutputItem[] = [];
          for (const batch of batches) {
            if (callOptions?.signal?.aborted) throw cancelledError('local', spec.short_name, callOptions.signal.reason);
            if (!handle.isAlive()) throw modelError('unavailable', 'local', spec.short_name, true, `Local embed runner exited for "${spec.short_name}"`);
            const out = await handle.embed({ items: batch }, callOptions?.signal, callOptions?.onProgress);
            vectors.push(...out.vectors);
          }
          return { job, output: { vectors } as unknown as ModelJobOutputMap[J], model_short_name: spec.short_name, provider: 'local', latency_ms: Date.now() - started, spend: { bucket: 'local', cost_microusd: 0 } };
        }
        if (handle.kind === 'llama-server' && 'baseUrl' in handle) {
          return runOpenAICompatJob(job, spec, input, {
            providerId: 'local', baseUrl: handle.baseUrl, apiKey: handle.apiKey, fetchImpl, spendBucket: 'local',
            ...(options.limits ? { limits: options.limits } : {}),
          }, callOptions);
        }
        throw modelError('unavailable', 'local', spec.short_name, false, `Unsupported local runner kind "${handle.kind}" for job "${job}"`);
      });
    },
  };
}
