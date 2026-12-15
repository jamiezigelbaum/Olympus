// Six-job model router: configured chains at load, preflight-only failover, thin dispatch.
// Holds zero timers, zero fetch calls, zero spend ledger writes, and zero provider names.

import { MODEL_JOBS, ModelCallError } from '@olympus/memory-core';
import type * as MC from '@olympus/memory-core';
import { safeInstanceOf } from './err-msg.ts';
import {
  CALL_ENDINGS,
  bindProviderRuntime,
  createSpendGate,
  finishCall,
  getProviderUnconfiguredReason,
  isBilledProvider,
  providerHasLedger,
  type FixedEndingKey,
} from './providers/index.ts';
import {
  displayModelName,
  ModelsConfigError,
  selectJobAssignment,
  type ModelsRegistry,
} from './registry.ts';

export interface ModelRouterOptions {
  readonly registry: ModelsRegistry;
  readonly providers: readonly MC.ModelProvider[];
  readonly limits: MC.Limits;
  readonly spending?: MC.ModelSpendLedger;
  readonly spendBucket?: string;
  readonly now?: () => number;
}

export interface ManagedModelRouter extends MC.ModelRouter {
  refreshAssignments(signal?: AbortSignal): Promise<readonly MC.ModelJobAssignment[]>;
}

const DEFAULT_BUCKET = 'providers';

export function createModelRouter(options: ModelRouterOptions): ManagedModelRouter {
  const { registry, limits, spending } = options;
  const spendBucket = options.spendBucket ?? DEFAULT_BUCKET;
  const now = options.now ?? Date.now;
  const spendGate = createSpendGate({ limits, now });

  const providerMap = new Map<string, MC.ModelProvider>();
  for (const raw of options.providers) {
    const bound = bindProviderRuntime(raw, { limits, spending, spendBucket, now, spendGate });
    providerMap.set(bound.providerId, bound);
    const needsLedger =
      isBilledProvider(bound.providerId) &&
      getProviderUnconfiguredReason(bound) === null &&
      !spending &&
      !providerHasLedger(bound);
    if (needsLedger) {
      throw new ModelsConfigError(
        `ModelSpendLedger is required at load for billed provider "${bound.providerId}"`,
      );
    }
  }

  const chains = {} as Record<MC.ModelJob, readonly MC.ModelSpec[]>;
  const excludedPrefixes = {} as Record<MC.ModelJob, string>;
  for (const job of MODEL_JOBS) {
    const active: MC.ModelSpec[] = [];
    const excluded: string[] = [];
    for (const spec of registry.jobs[job]) {
      const provider = providerMap.get(spec.provider);
      const reason = !provider
        ? `Provider "${spec.provider}" is not registered`
        : getProviderUnconfiguredReason(provider);
      if (reason !== null) excluded.push(`${spec.short_name} (${reason})`);
      else active.push(spec);
    }
    chains[job] = active;
    excludedPrefixes[job] = excluded.length > 0 ? `Excluded at load: ${excluded.join('; ')}; ` : '';
  }

  const cached: Record<string, MC.ModelAvailability> = {};
  const lastActive = new Map<
    MC.ModelJob,
    { spec: MC.ModelSpec | null; resolved_model_id?: string; reason: string }
  >();

  // Priority gate per provider: interactive calls never wait for background calls,
  // and background calls run one at a time per provider while yielding whenever
  // any interactive call is active (keeps single-concurrency local/Delphi servers responsive).
  interface ProviderLane {
    interactiveInFlight: number;
    backgroundActive: boolean;
    readonly bgWaiters: Array<() => void>;
  }
  const lanes = new Map<string, ProviderLane>();
  const laneFor = (providerId: string): ProviderLane => {
    let lane = lanes.get(providerId);
    if (!lane) {
      lane = { interactiveInFlight: 0, backgroundActive: false, bgWaiters: [] };
      lanes.set(providerId, lane);
    }
    return lane;
  };
  const pumpBackground = (lane: ProviderLane): void => {
    if (lane.interactiveInFlight > 0 || lane.backgroundActive) return;
    const next = lane.bgWaiters.shift();
    if (next) {
      lane.backgroundActive = true;
      next();
    }
  };
  const acquireLane = async (
    providerId: string,
    priority: MC.ModelCallOptions['priority'],
    signal?: AbortSignal,
  ): Promise<() => void> => {
    const lane = laneFor(providerId);
    if (priority !== 'background') {
      lane.interactiveInFlight += 1;
      return () => {
        lane.interactiveInFlight -= 1;
        pumpBackground(lane);
      };
    }
    if (lane.interactiveInFlight === 0 && !lane.backgroundActive) {
      lane.backgroundActive = true;
      return () => {
        lane.backgroundActive = false;
        pumpBackground(lane);
      };
    }
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      const wake = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const idx = lane.bgWaiters.indexOf(wake);
        if (idx !== -1) lane.bgWaiters.splice(idx, 1);
        reject(new Error('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      lane.bgWaiters.push(wake);
    });
    return () => {
      lane.backgroundActive = false;
      pumpBackground(lane);
    };
  };
  const buildAssignment = (job: MC.ModelJob): MC.ModelJobAssignment => {
    const rec = lastActive.get(job);
    return rec
      ? {
          job,
          chain: chains[job],
          active: rec.spec,
          ...(rec.resolved_model_id ? { resolved_model_id: rec.resolved_model_id } : {}),
          reason: rec.reason,
        }
      : selectJobAssignment(job, chains[job], cached, excludedPrefixes[job]);
  };
  const end = (
    ending: FixedEndingKey,
    job: MC.ModelJob,
    spec: MC.ModelSpec,
    signal?: AbortSignal,
  ) => finishCall({ ending, job, spec, signal });
  const cancel = (
    job: MC.ModelJob,
    spec: MC.ModelSpec,
    extra?: { signal?: AbortSignal; priorSpend?: MC.ModelSpendReport },
  ) => finishCall({ ending: 'any: caller cancels', phase: 'route', job, spec, ...extra });
  const fault = (job: MC.ModelJob, spec: MC.ModelSpec) =>
    finishCall({ ending: 'any: unexpected fault', phase: 'route', job, spec });
  const failoverKind = CALL_ENDINGS['prove: no response headers'].result;

  return {
    async run(job, input, callOptions) {
      const signal = callOptions?.signal;
      const chain = chains[job];
      if (chain.length === 0) {
        const fb =
          registry.jobs[job][0] ?? ({ provider: 'none', short_name: 'none' } as MC.ModelSpec);
        if (signal?.aborted) await cancel(job, fb, { signal });
        await end('route: no reachable entry', job, fb, signal);
      }

      const skipped: string[] = [];
      for (const spec of chain) {
        if (signal?.aborted) await cancel(job, spec, { signal });
        let release: (() => void) | null = null;
        try {
          release = await acquireLane(spec.provider, callOptions?.priority, signal);
        } catch {
          await cancel(job, spec, { signal });
        }
        try {
          const result = await providerMap.get(spec.provider)!.run(job, spec, input, callOptions);
          const resolvedId = cached[spec.short_name]?.resolved_model_id ?? spec.provider_model_id;
          cached[spec.short_name] = { available: true, resolved_model_id: resolvedId };
          const name = displayModelName(spec, resolvedId);
          const skipPart =
            skipped.length > 0 ? `Skipped ${skipped.join('; ')}; using ` : 'First reachable: ';
          const reason = `${excludedPrefixes[job]}${skipPart}${name} (${spec.trust_label})`;
          lastActive.set(job, { spec, resolved_model_id: name, reason });
          return result;
        } catch (err) {
          if (safeInstanceOf(err, ModelCallError)) {
            if (signal?.aborted && err.kind !== 'cancelled') {
              await cancel(job, spec, { signal, priorSpend: err.spend });
            }
            if (err.kind === failoverKind && job !== 'embed') {
              const name = displayModelName(spec, cached[spec.short_name]?.resolved_model_id);
              cached[spec.short_name] = { available: false, reason: err.message };
              skipped.push(`${name} (${err.message})`);
              continue;
            }
            throw err;
          }
          if (signal?.aborted) await cancel(job, spec, { signal });
          await fault(job, spec);
        } finally {
          release?.();
        }
      }

      const reason = `${excludedPrefixes[job]}No reachable model for "${job}": ${skipped.join('; ')}`;
      lastActive.set(job, { spec: null, reason });
      await end('route: no reachable entry', job, chain[0]!, signal);
      throw new Error(reason);
    },

    getActiveModel: (job) =>
      lastActive.has(job) ? lastActive.get(job)!.spec : (chains[job][0] ?? null),
    listJobAssignments: () => MODEL_JOBS.map(buildAssignment),

    async refreshAssignments(signal) {
      const seen = new Set<string>();
      for (const job of MODEL_JOBS) {
        for (const spec of chains[job]) {
          if (signal?.aborted) await cancel(job, spec, { signal });
          if (seen.has(spec.short_name)) continue;
          seen.add(spec.short_name);
          cached[spec.short_name] = await providerMap.get(spec.provider)!.isAvailable(spec, signal);
        }
      }
      lastActive.clear();
      const assignments = MODEL_JOBS.map(buildAssignment);
      for (const a of assignments) {
        lastActive.set(a.job, {
          spec: a.active,
          ...(a.resolved_model_id ? { resolved_model_id: a.resolved_model_id } : {}),
          reason: a.reason,
        });
      }
      return assignments;
    },
  };
}
