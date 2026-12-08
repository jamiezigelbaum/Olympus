// Six-job model router: reachability-only failover, cancel seam, spend cap & ledger (Plan 7, R46, P12).

import {
  DEFAULT_LIMITS, MODEL_JOBS, ModelCallError, isModelCallError,
  type Limits, type ModelAvailability, type ModelCallOptions, type ModelJob, type ModelJobAssignment,
  type ModelJobInputMap, type ModelProvider, type ModelRouter, type ModelRunResult,
  type ModelSpec, type ModelSpendLedger, type ModelSpendReport,
} from '@olympus/memory-core';
import { isBilledProvider } from './providers/base.ts';
import type { ModelsRegistry } from './registry.ts';

export interface ModelRouterOptions {
  readonly registry: ModelsRegistry; readonly providers: readonly ModelProvider[]; readonly limits?: Limits;
  readonly spending?: ModelSpendLedger; readonly spendBucket?: string; readonly now?: () => number;
}
export interface ManagedModelRouter extends ModelRouter {
  refreshAssignments(signal?: AbortSignal): Promise<readonly ModelJobAssignment[]>;
}

const DEFAULT_SPEND_BUCKET = 'providers';
const utcDay = (ms: number): string => new Date(ms).toISOString().split('T')[0]!;
const unrefTimer = (t: ReturnType<typeof setTimeout>): void => { if (typeof t === 'object' && 'unref' in t) t.unref(); };
const cancelled = (spec: ModelSpec, cause?: unknown): ModelCallError =>
  new ModelCallError(`Model call cancelled (${spec.provider}/${spec.short_name})`, { kind: 'cancelled', provider: spec.provider, model_short_name: spec.short_name, retryable: false, cause });

async function probeForStatus(provider: ModelProvider, spec: ModelSpec, connectMs: number, signal?: AbortSignal): Promise<ModelAvailability> {
  if (signal?.aborted) throw cancelled(spec, signal.reason);
  const ac = new AbortController();
  let timedOut = false;
  const onAbort = (): void => ac.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('connect probe timed out')); }, connectMs);
  unrefTimer(timer);
  try {
    const res = await provider.isAvailable(spec, ac.signal);
    if (signal?.aborted) throw cancelled(spec, signal.reason);
    return res;
  } catch (err) {
    if (signal?.aborted) throw cancelled(spec, signal.reason);
    return timedOut ? { available: false, reason: `Connect probe timed out after ${connectMs}ms waiting for ${spec.provider}` } : { available: false, reason: err instanceof Error ? err.message : String(err) };
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

async function runWithCancel<J extends ModelJob>(
  provider: ModelProvider, job: J, spec: ModelSpec, input: ModelJobInputMap[J], options?: ModelCallOptions,
): Promise<ModelRunResult<J>> {
  const signal = options?.signal;
  if (signal?.aborted) throw cancelled(spec, signal.reason);
  let onAbort: (() => void) | undefined;
  const abortPromise = signal ? new Promise<never>((_, reject) => { onAbort = () => reject(cancelled(spec, signal.reason)); signal.addEventListener('abort', onAbort, { once: true }); }) : null;
  try {
    const work = provider.run(job, spec, input, options);
    if (abortPromise) work.catch(() => undefined);
    const res = abortPromise ? await Promise.race([work, abortPromise]) : await work;
    if (signal?.aborted) throw cancelled(spec, signal.reason);
    return res;
  } catch (err) {
    if (signal?.aborted) throw cancelled(spec, signal.reason);
    if (isModelCallError(err)) throw err;
    throw new ModelCallError(err instanceof Error ? err.message : String(err), { kind: 'provider_error', provider: spec.provider, model_short_name: spec.short_name, retryable: false, cause: err });
  } finally { if (onAbort) signal?.removeEventListener('abort', onAbort); }
}

export function createModelRouter(options: ModelRouterOptions): ManagedModelRouter {
  const { registry, spending } = options, limits = options.limits ?? DEFAULT_LIMITS, spendBucket = options.spendBucket ?? DEFAULT_SPEND_BUCKET, now = options.now ?? Date.now;
  const providerMap = new Map(options.providers.map((p) => [p.providerId, p]));
  const cached: Record<string, ModelAvailability> = {};
  const lastActive = new Map<ModelJob, { readonly spec: ModelSpec | null; readonly reason: string }>();

  const checkDailyCap = async (spec: ModelSpec, signal?: AbortSignal): Promise<void> => {
    if (!isBilledProvider(spec.provider)) return;
    if (!spending) throw new ModelCallError(`ModelSpendLedger is required before calling billed provider "${spec.provider}" (${spec.short_name})`, { kind: 'provider_error', provider: spec.provider, model_short_name: spec.short_name, retryable: false });
    const day = utcDay(now());
    const status = await spending.checkDailyCap(spendBucket, day);
    if (signal?.aborted) throw cancelled(spec, signal.reason);
    const effectiveCap = status.cap_microusd ?? limits.PROVIDER_DAILY_CAP_MICROUSD;
    if (!status.allowed || status.spent_microusd >= effectiveCap) {
      throw new ModelCallError(`Daily provider spending cap reached (${status.spent_microusd}/${effectiveCap} microUSD on ${day}); job is waiting for owner approval`, { kind: 'cap_reached', provider: spec.provider, model_short_name: spec.short_name, retryable: false });
    }
  };

  // Always records to the exact same spendBucket that checkDailyCap verified before dispatch.
  const recordSpend = async (job: ModelJob, spec: ModelSpec, spend: ModelSpendReport): Promise<void> => {
    const billed = isBilledProvider(spec.provider);
    if (!spending || (!billed && spend.cost_microusd <= 0)) return;
    const units = (spend.input_tokens ?? 0) + (spend.output_tokens ?? 0) + (spend.audio_seconds ?? 0) + (spend.image_count ?? 0);
    await spending.recordSpend({ bucket: spendBucket, job, model_short_name: spec.short_name, day_utc: utcDay(now()), cost_microusd: spend.cost_microusd, units });
  };

  return {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      const chain = registry.jobs[job];
      if (chain.length === 0) throw new ModelCallError(`No models configured for job "${job}"`, { kind: 'unavailable', provider: 'none', model_short_name: 'none', retryable: false });
      const skipped: string[] = [];
      for (const spec of chain) {
        if (callOptions?.signal?.aborted) throw cancelled(spec, callOptions.signal.reason);
        const provider = providerMap.get(spec.provider);
        if (!provider) {
          const reason = `Provider "${spec.provider}" is not registered`;
          cached[spec.short_name] = { available: false, reason }; skipped.push(`${spec.short_name} (${reason})`);
          if (job === 'embed') break;
          continue;
        }
        await checkDailyCap(spec, callOptions?.signal);
        try {
          const result = await runWithCancel(provider, job, spec, input, callOptions);
          await recordSpend(job, spec, result.spend);
          cached[spec.short_name] = { available: true };
          const prefix = skipped.length > 0 ? `Skipped ${skipped.join('; ')}; using ` : 'First reachable model: ';
          lastActive.set(job, { spec, reason: `${prefix}${spec.short_name} (${spec.trust_label})` });
          return isBilledProvider(spec.provider) ? { ...result, spend: { ...result.spend, bucket: spendBucket } } : result;
        } catch (err) {
          if (callOptions?.signal?.aborted) throw cancelled(spec, callOptions.signal.reason);
          if (isModelCallError(err) && err.spend) await recordSpend(job, spec, err.spend);
          if (isModelCallError(err) && err.kind === 'unavailable' && job !== 'embed') {
            cached[spec.short_name] = { available: false, reason: err.message }; skipped.push(`${spec.short_name} (${err.message})`); continue;
          }
          throw err;
        }
      }
      const first = chain[0]!, reason = `No reachable model for job "${job}": ${skipped.join('; ')}`;
      lastActive.set(job, { spec: null, reason });
      throw new ModelCallError(reason, { kind: 'unavailable', provider: first.provider, model_short_name: first.short_name, retryable: true });
    },

    getActiveModel(job: ModelJob): ModelSpec | null { return lastActive.has(job) ? lastActive.get(job)!.spec : (registry.jobs[job][0] ?? null); },

    listJobAssignments(): readonly ModelJobAssignment[] {
      if (Object.keys(cached).length === 0 && lastActive.size === 0) return registry.describeAssignments();
      const base = registry.describeAssignments(cached);
      return MODEL_JOBS.map((job) => { const rec = lastActive.get(job); return rec ? { job, chain: registry.jobs[job], active: rec.spec, reason: rec.reason } : base.find((a) => a.job === job)!; });
    },

    async refreshAssignments(signal?: AbortSignal): Promise<readonly ModelJobAssignment[]> {
      const seen = new Set<string>();
      for (const job of MODEL_JOBS) {
        for (const spec of registry.jobs[job]) {
          if (signal?.aborted) throw cancelled(spec, signal.reason);
          if (seen.has(spec.short_name)) continue;
          seen.add(spec.short_name);
          const p = providerMap.get(spec.provider);
          cached[spec.short_name] = p ? await probeForStatus(p, spec, limits.MODEL_CONNECT_TIMEOUT_MS, signal) : { available: false, reason: `Provider "${spec.provider}" is not registered` };
        }
      }
      const list = registry.describeAssignments(cached);
      for (const a of list) lastActive.set(a.job, { spec: a.active, reason: a.reason });
      return list;
    },
  };
}
