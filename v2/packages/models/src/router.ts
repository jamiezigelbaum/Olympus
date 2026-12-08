// Six-job model router: configured chains at load, preflight-only failover, thin dispatch.
// Holds zero timers, zero fetch calls, zero spend ledger writes, and zero provider names.

import {
  MODEL_JOBS, ModelCallError, isModelCallError,
  type Limits, type ModelAvailability, type ModelCallOptions, type ModelJob,
  type ModelJobAssignment, type ModelJobInputMap, type ModelProvider, type ModelRouter,
  type ModelRunResult, type ModelSpec, type ModelSpendLedger,
} from '@olympus/memory-core';
import { cancelledError } from './codecs.ts';
import {
  bindProviderRuntime,
  createSpendGate,
  getProviderUnconfiguredReason,
  isBilledProvider,
  providerHasLedger,
} from './providers/index.ts';
import { ModelsConfigError, type ModelsRegistry } from './registry.ts';

export interface ModelRouterOptions {
  readonly registry: ModelsRegistry;
  readonly providers: readonly ModelProvider[];
  readonly limits: Limits;
  readonly spending?: ModelSpendLedger;
  readonly spendBucket?: string;
  readonly now?: () => number;
}

export interface ManagedModelRouter extends ModelRouter {
  refreshAssignments(signal?: AbortSignal): Promise<readonly ModelJobAssignment[]>;
}

const DEFAULT_SPEND_BUCKET = 'providers';

interface ExcludedEntry {
  readonly spec: ModelSpec;
  readonly reason: string;
}

export function createModelRouter(options: ModelRouterOptions): ManagedModelRouter {
  const { registry, limits, spending } = options;
  const spendBucket = options.spendBucket ?? DEFAULT_SPEND_BUCKET;
  const now = options.now ?? Date.now;

  const spendGate = createSpendGate({ limits, now });

  const providerMap = new Map<string, ModelProvider>();
  for (const raw of options.providers) {
    const bound = bindProviderRuntime(raw, { limits, spending, spendBucket, now, spendGate });
    providerMap.set(bound.providerId, bound);
    if (
      isBilledProvider(bound.providerId) &&
      getProviderUnconfiguredReason(bound) === null &&
      !spending &&
      !providerHasLedger(bound)
    ) {
      throw new ModelsConfigError(
        `ModelSpendLedger is required at load for billed provider "${bound.providerId}"`,
      );
    }
  }

  const effectiveChains = {} as Record<ModelJob, readonly ModelSpec[]>;
  const excludedAtLoad = {} as Record<ModelJob, readonly ExcludedEntry[]>;
  for (const job of MODEL_JOBS) {
    const active: ModelSpec[] = [];
    const excluded: ExcludedEntry[] = [];
    for (const spec of registry.jobs[job]) {
      const provider = providerMap.get(spec.provider);
      if (!provider) {
        excluded.push({ spec, reason: `Provider "${spec.provider}" is not registered` });
        continue;
      }
      const unconfigured = getProviderUnconfiguredReason(provider);
      if (unconfigured !== null) {
        excluded.push({ spec, reason: unconfigured });
        continue;
      }
      active.push(spec);
    }
    effectiveChains[job] = Object.freeze(active);
    excludedAtLoad[job] = Object.freeze(excluded);
  }

  const cached: Record<string, ModelAvailability> = {};
  const lastActive = new Map<
    ModelJob,
    { readonly spec: ModelSpec | null; readonly reason: string }
  >();

  function excludedPrefix(job: ModelJob): string {
    const list = excludedAtLoad[job];
    if (list.length === 0) return '';
    const joined = list.map((e) => `${e.spec.short_name} (${e.reason})`).join('; ');
    return `Excluded at load: ${joined}; `;
  }

  function buildAssignment(job: ModelJob): ModelJobAssignment {
    const chain = effectiveChains[job];
    const rec = lastActive.get(job);
    if (rec) return { job, chain, active: rec.spec, reason: rec.reason };
    const prefix = excludedPrefix(job);
    if (chain.length === 0) {
      const reason = prefix ? `${prefix}no configured models remain` : 'No models configured';
      return { job, chain, active: null, reason };
    }
    if (Object.keys(cached).length === 0) {
      const first = chain[0]!;
      const reason = `${prefix}First configured (${first.trust_label})`;
      return { job, chain, active: first, reason };
    }
    const skipped: string[] = [];
    for (const spec of chain) {
      const st = cached[spec.short_name];
      if (st?.available) {
        const p = skipped.length > 0 ? `Skipped ${skipped.join('; ')}; using ` : 'Reachable: ';
        const reason = `${prefix}${p}${spec.short_name} (${spec.trust_label})`;
        return { job, chain, active: spec, reason };
      }
      skipped.push(`${spec.short_name} (${st?.reason ?? 'unavailable'})`);
    }
    const reason = `${prefix}No reachable model: ${skipped.join('; ')}`;
    return { job, chain, active: null, reason };
  }

  return {
    async run<J extends ModelJob>(
      job: J,
      input: ModelJobInputMap[J],
      callOptions?: ModelCallOptions,
    ): Promise<ModelRunResult<J>> {
      const chain = effectiveChains[job];
      if (chain.length === 0) {
        const orig = registry.jobs[job][0];
        if (callOptions?.signal?.aborted) {
          const fallback = orig ?? ({ provider: 'none', short_name: 'none' } as ModelSpec);
          throw cancelledError(fallback, callOptions.signal.reason);
        }
        throw new ModelCallError(buildAssignment(job).reason, {
          kind: 'unavailable',
          provider: orig?.provider ?? 'none',
          model_short_name: orig?.short_name ?? 'none',
          retryable: false,
        });
      }

      const skipped: string[] = [];
      for (const spec of chain) {
        if (callOptions?.signal?.aborted) throw cancelledError(spec, callOptions.signal.reason);
        const provider = providerMap.get(spec.provider)!;
        try {
          const result = await provider.run(job, spec, input, callOptions);
          cached[spec.short_name] = { available: true };
          const skipPart =
            skipped.length > 0 ? `Skipped ${skipped.join('; ')}; using ` : 'First reachable: ';
          lastActive.set(job, {
            spec,
            reason: `${excludedPrefix(job)}${skipPart}${spec.short_name} (${spec.trust_label})`,
          });
          return result;
        } catch (err) {
          if (isModelCallError(err)) {
            if (callOptions?.signal?.aborted && err.kind !== 'cancelled') {
              throw cancelledError(spec, callOptions.signal.reason, err.spend);
            }
            if (err.kind === 'unavailable' && job !== 'embed') {
              cached[spec.short_name] = { available: false, reason: err.message };
              skipped.push(`${spec.short_name} (${err.message})`);
              continue;
            }
            throw err;
          }
          if (callOptions?.signal?.aborted) throw cancelledError(spec, callOptions.signal.reason);
          const msg = err instanceof Error ? err.message : String(err);
          throw new ModelCallError(msg, {
            kind: 'provider_error',
            provider: spec.provider,
            model_short_name: spec.short_name,
            retryable: false,
            cause: err,
          });
        }
      }

      const first = chain[0]!;
      const reason = `${excludedPrefix(job)}No reachable model for "${job}": ${skipped.join('; ')}`;
      lastActive.set(job, { spec: null, reason });
      throw new ModelCallError(reason, {
        kind: 'unavailable',
        provider: first.provider,
        model_short_name: first.short_name,
        retryable: true,
      });
    },

    getActiveModel(job: ModelJob): ModelSpec | null {
      return lastActive.has(job) ? lastActive.get(job)!.spec : (effectiveChains[job][0] ?? null);
    },

    listJobAssignments(): readonly ModelJobAssignment[] {
      return MODEL_JOBS.map((job) => buildAssignment(job));
    },

    async refreshAssignments(signal?: AbortSignal): Promise<readonly ModelJobAssignment[]> {
      const seen = new Set<string>();
      for (const job of MODEL_JOBS) {
        for (const spec of effectiveChains[job]) {
          if (signal?.aborted) throw cancelledError(spec, signal.reason);
          if (seen.has(spec.short_name)) continue;
          seen.add(spec.short_name);
          cached[spec.short_name] = await providerMap.get(spec.provider)!.isAvailable(spec, signal);
        }
      }
      lastActive.clear();
      const assignments = MODEL_JOBS.map((job) => buildAssignment(job));
      for (const a of assignments) lastActive.set(a.job, { spec: a.active, reason: a.reason });
      return assignments;
    },
  };
}
