// Six-job model router: reachability failover, stream stall/cancel, spend caps (Plan 7, R46, P12).

import {
  DEFAULT_LIMITS, MODEL_JOBS, ModelCallError, isModelCallError,
  type Limits, type ModelAvailability, type ModelCallOptions, type ModelJob, type ModelJobAssignment,
  type ModelJobInputMap, type ModelProvider, type ModelRouter, type ModelRunResult,
  type ModelSpec, type ModelSpendLedger, type ModelSpendReport,
} from '@olympus/memory-core';
import type { ModelsRegistry } from './registry.ts';

export interface ModelRouterOptions {
  readonly registry: ModelsRegistry;
  readonly providers: readonly ModelProvider[];
  readonly limits?: Limits;
  readonly spending?: ModelSpendLedger;
  readonly spendBucket?: string;
  readonly now?: () => number;
}

export interface ManagedModelRouter extends ModelRouter {
  refreshAssignments(signal?: AbortSignal): Promise<readonly ModelJobAssignment[]>;
}

const DEFAULT_SPEND_BUCKET = 'providers';
// MODEL_STREAM_STALL_MS applies only to streamed output jobs; non-streaming jobs bound work in batches/chunks via onProgress.
const STREAMED_JOBS: ReadonlySet<ModelJob> = new Set<ModelJob>(['sort', 'answer']);
const utcDay = (ms: number): string => new Date(ms).toISOString().split('T')[0]!;
const unrefTimer = (t: ReturnType<typeof setTimeout>): void => { if (typeof t === 'object' && 'unref' in t) t.unref(); };
const cancelled = (provider: string, shortName: string, cause?: unknown): ModelCallError =>
  new ModelCallError(`Model call cancelled (${provider}/${shortName})`, { kind: 'cancelled', provider, model_short_name: shortName, retryable: false, cause });

async function probeAvailability(provider: ModelProvider, spec: ModelSpec, connectMs: number, signal?: AbortSignal): Promise<ModelAvailability> {
  if (signal?.aborted) throw cancelled(spec.provider, spec.short_name, signal.reason);
  const ac = new AbortController();
  let timedOut = false;
  const onAbort = (): void => ac.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('connect probe timed out')); }, connectMs);
  unrefTimer(timer);
  try { return await provider.isAvailable(spec, ac.signal); }
  catch (err) {
    if (signal?.aborted) throw cancelled(spec.provider, spec.short_name, signal.reason);
    return timedOut
      ? { available: false, reason: `Connect probe timed out after ${connectMs}ms waiting for ${spec.provider}` }
      : { available: false, reason: err instanceof Error ? err.message : String(err) };
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

async function runWithStallAndCancel<J extends ModelJob>(
  provider: ModelProvider, job: J, spec: ModelSpec, input: ModelJobInputMap[J], stallMs: number, options?: ModelCallOptions,
): Promise<ModelRunResult<J>> {
  const outer = options?.signal;
  if (outer?.aborted) throw cancelled(spec.provider, spec.short_name, outer.reason);
  const ac = new AbortController();
  const trackStreamStall = STREAMED_JOBS.has(job);
  let stallErr: ModelCallError | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    if (!trackStreamStall) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      stallErr = new ModelCallError(
        `Model stream stalled waiting for "${job}" output from ${spec.provider} (${spec.short_name}) after ${stallMs}ms of silence`,
        { kind: 'stalled', provider: spec.provider, model_short_name: spec.short_name, retryable: true },
      );
      ac.abort(stallErr);
    }, stallMs);
    unrefTimer(timer);
  };
  const onOuter = (): void => ac.abort(outer?.reason);
  outer?.addEventListener('abort', onOuter, { once: true });
  arm();
  const abortPromise = new Promise<never>((_, reject) => {
    ac.signal.addEventListener('abort', () => reject(stallErr ?? cancelled(spec.provider, spec.short_name, outer?.reason)), { once: true });
  });
  try {
    const work = provider.run(job, spec, input, {
      ...options,
      signal: ac.signal,
      onProgress: () => { if (!stallErr && !ac.signal.aborted) arm(); options?.onProgress?.(); },
    });
    work.catch(() => undefined);
    return await Promise.race([work, abortPromise]);
  } catch (err) {
    if (stallErr) throw stallErr;
    if (outer?.aborted) throw cancelled(spec.provider, spec.short_name, outer.reason);
    if (isModelCallError(err)) throw err;
    throw new ModelCallError(err instanceof Error ? err.message : String(err), {
      kind: 'provider_error', provider: spec.provider, model_short_name: spec.short_name, retryable: false, cause: err,
    });
  } finally { if (timer !== undefined) clearTimeout(timer); outer?.removeEventListener('abort', onOuter); }
}

export function createModelRouter(options: ModelRouterOptions): ManagedModelRouter {
  const { registry, spending } = options;
  const limits = options.limits ?? DEFAULT_LIMITS;
  const spendBucket = options.spendBucket ?? DEFAULT_SPEND_BUCKET;
  const now = options.now ?? Date.now;
  const providerMap = new Map(options.providers.map((p) => [p.providerId, p]));
  const cached: Record<string, ModelAvailability> = {};
  const lastActive = new Map<ModelJob, { readonly spec: ModelSpec | null; readonly reason: string }>();

  const checkDailyCap = async (spec: ModelSpec): Promise<void> => {
    if (!spending || spec.trust_kind === 'local') return;
    const day = utcDay(now());
    const status = await spending.checkDailyCap(spendBucket, day);
    const effectiveCap = status.cap_microusd ?? limits.PROVIDER_DAILY_CAP_MICROUSD;
    if (!status.allowed || status.spent_microusd >= effectiveCap) {
      throw new ModelCallError(`Daily provider spending cap reached (${status.spent_microusd}/${effectiveCap} microUSD on ${day}); job is waiting for owner approval`, { kind: 'cap_reached', provider: spec.provider, model_short_name: spec.short_name, retryable: false });
    }
  };

  const recordSpend = async (job: ModelJob, spec: ModelSpec, shortName: string, spend: ModelSpendReport): Promise<void> => {
    if (!spending || (spec.trust_kind === 'local' && spend.cost_microusd <= 0)) return;
    const units = (spend.input_tokens ?? 0) + (spend.output_tokens ?? 0) + (spend.audio_seconds ?? 0) + (spend.image_count ?? 0);
    await spending.recordSpend({ bucket: spend.bucket || spendBucket, job, model_short_name: shortName, day_utc: utcDay(now()), cost_microusd: spend.cost_microusd, units });
  };

  return {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      const chain = registry.jobs[job];
      if (chain.length === 0) throw new ModelCallError(`No models configured for job "${job}"`, { kind: 'unavailable', provider: 'none', model_short_name: 'none', retryable: false });
      const skipped: string[] = [];
      for (const spec of chain) {
        if (callOptions?.signal?.aborted) throw cancelled(spec.provider, spec.short_name, callOptions.signal.reason);
        const provider = providerMap.get(spec.provider);
        const avail = provider
          ? await probeAvailability(provider, spec, limits.MODEL_CONNECT_TIMEOUT_MS, callOptions?.signal)
          : { available: false, reason: `Provider "${spec.provider}" is not registered` };
        cached[spec.short_name] = avail;
        if (!avail.available) { skipped.push(`${spec.short_name} (${avail.reason ?? 'unavailable'})`); if (job === 'embed') break; continue; }
        await checkDailyCap(spec);
        try {
          const result = await runWithStallAndCancel(provider!, job, spec, input, limits.MODEL_STREAM_STALL_MS, callOptions);
          await recordSpend(job, spec, result.model_short_name, result.spend);
          const prefix = skipped.length > 0 ? `Skipped ${skipped.join('; ')}; using ` : 'First reachable model: ';
          lastActive.set(job, { spec, reason: `${prefix}${spec.short_name} (${spec.trust_label})` });
          return result;
        } catch (err) {
          if (isModelCallError(err) && err.spend) await recordSpend(job, spec, err.model_short_name, err.spend);
          if (isModelCallError(err) && err.kind === 'unavailable' && job !== 'embed') {
            cached[spec.short_name] = { available: false, reason: err.message };
            skipped.push(`${spec.short_name} (${err.message})`);
            continue;
          }
          throw err;
        }
      }
      const first = chain[0]!;
      const reason = `No reachable model for job "${job}": ${skipped.join('; ')}`;
      lastActive.set(job, { spec: null, reason });
      throw new ModelCallError(reason, { kind: 'unavailable', provider: first.provider, model_short_name: first.short_name, retryable: true });
    },

    getActiveModel(job: ModelJob): ModelSpec | null {
      return lastActive.has(job) ? lastActive.get(job)!.spec : (registry.jobs[job][0] ?? null);
    },

    listJobAssignments(): readonly ModelJobAssignment[] {
      if (Object.keys(cached).length === 0 && lastActive.size === 0) return registry.describeAssignments();
      const base = registry.describeAssignments(cached);
      return MODEL_JOBS.map((job) => {
        const rec = lastActive.get(job);
        return rec ? { job, chain: registry.jobs[job], active: rec.spec, reason: rec.reason } : base.find((a) => a.job === job)!;
      });
    },

    async refreshAssignments(signal?: AbortSignal): Promise<readonly ModelJobAssignment[]> {
      const seen = new Set<string>();
      for (const job of MODEL_JOBS) {
        for (const spec of registry.jobs[job]) {
          if (seen.has(spec.short_name)) continue;
          seen.add(spec.short_name);
          const p = providerMap.get(spec.provider);
          cached[spec.short_name] = p
            ? await probeAvailability(p, spec, limits.MODEL_CONNECT_TIMEOUT_MS, signal)
            : { available: false, reason: `Provider "${spec.provider}" is not registered` };
        }
      }
      const list = registry.describeAssignments(cached);
      for (const a of list) lastActive.set(a.job, { spec: a.active, reason: a.reason });
      return list;
    },
  };
}
