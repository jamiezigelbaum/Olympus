// Single request sender for @olympus/models (L3 step-back + fix round).
// Sole file in src/ that sends network requests, runs preflight/trust checks,
// arms stall timers, or builds media bodies. Spend accounting lives in spend-gate.ts.

import {
  isModelCallError,
  type EmbedJobInput,
  type EmbedOutputItem,
  type ModelAvailability,
  type ModelCallOptions,
  type ModelJob,
  type ModelJobInputMap,
  type ModelJobOutputMap,
  type ModelProvider,
  type ModelRunResult,
  type ModelSpec,
  type ModelSpendReport,
  type ModelTrustKind,
} from '@olympus/memory-core';
import {
  FIXED_AUDIO_FILENAME,
  FIXED_AUDIO_MIME,
  buildEmbedBatches,
  buildOpenAIJobPlan,
  cancelledError,
  consumeSseLine,
  modelError,
  prepareMedia,
  type HttpJobPlan,
  type HttpJobStep,
  type StepParseResult,
  type StreamAccumulator,
  type TokenUsage,
} from '../codecs.ts';
import {
  attachSpend,
  computeStepSpend,
  createSpendGate,
  mergeSpend,
  type SpendReservation,
} from './spend-gate.ts';
import type { BillingBinding, ProviderAdapter } from './types.ts';

const DEFAULT_SPEND_BUCKET = 'providers';
const LOCAL_SPEND_BUCKET = 'local';
const INTERNAL_BIND = Symbol('olympus.models.bindRuntime');
const INTERNAL_META = Symbol('olympus.models.providerMeta');

interface InternalMeta {
  readonly billed: boolean;
  readonly configured: boolean;
  readonly unconfiguredReason?: string;
  readonly hasLedger: boolean;
}

interface TransportProvider extends ModelProvider {
  readonly [INTERNAL_META]: InternalMeta;
  readonly [INTERNAL_BIND]: (binding: BillingBinding) => ModelProvider;
}

type PreflightOutcome =
  | { readonly status: 'reachable'; readonly verifiedTrustKind: ModelTrustKind }
  | { readonly status: 'unavailable'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string; readonly retryable: boolean };

interface PreflightRecord {
  readonly verifiedTrustKind: ModelTrustKind;
  readonly verifiedAtMs: number;
}

interface EndpointConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly fetchFn: typeof fetch;
  readonly pathPrefix?: string;
  readonly redirectError?: boolean;
}

interface BodyReadBase {
  readonly job: ModelJob;
  readonly spec: ModelSpec;
  readonly reqStartedMs: number;
  readonly firstByteStallMs: number;
  readonly streamStallMs: number;
  readonly reqAc: AbortController;
  readonly signal?: AbortSignal;
}

interface BodyReadOptions extends BodyReadBase {
  readonly onChunk: (chunkText: string) => void;
  readonly onProgress?: () => void;
}

const specKey = (s: ModelSpec): string =>
  `${s.short_name}\0${s.provider_model_id}\0${s.trust_kind}`;

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && 'unref' in timer) {
    timer.unref();
  }
}

function errMsg(err: unknown, apiKey?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const masked = raw.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return apiKey ? masked.split(apiKey).join('[redacted]') : masked;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  abortSignal: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  promise.catch(() => undefined);
  let listener: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    const fire = (): void => {
      onAbort?.();
      reject(abortSignal.reason);
    };
    if (abortSignal.aborted) {
      fire();
      return;
    }
    listener = fire;
    abortSignal.addEventListener('abort', fire, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (listener) {
      abortSignal.removeEventListener('abort', listener);
    }
  }
}

/** Sole media-request FormData builder: fixed filename & mime, zero metadata. */
function buildMediaAudioForm(modelId: string, wavBytes: Buffer): FormData {
  const form = new FormData();
  form.append('model', modelId);
  const blob = new Blob([new Uint8Array(wavBytes)], { type: FIXED_AUDIO_MIME });
  form.append('file', blob, FIXED_AUDIO_FILENAME);
  return form;
}

function firstByteStallMessage(job: ModelJob, spec: ModelSpec, waitMs: number): string {
  return (
    `Model request stalled waiting for first byte on "${job}" ` +
    `(${spec.provider}/${spec.short_name}) after ${waitMs}ms`
  );
}

function betweenBytesStallMessage(job: ModelJob, spec: ModelSpec, waitMs: number): string {
  return (
    `Model response stalled between bytes on "${job}" ` +
    `(${spec.provider}/${spec.short_name}) after ${waitMs}ms`
  );
}

/** Single body reader loop for every content response (SSE streams and JSON/text bodies). */
async function readResponseBody(res: Response, opts: BodyReadOptions): Promise<void> {
  if (!res.body) {
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let gotFirstByte = false;

  async function nextChunk() {
    if (opts.signal?.aborted) {
      throw cancelledError(opts.spec, opts.signal.reason);
    }
    const waitMs = gotFirstByte
      ? opts.streamStallMs
      : Math.max(0, opts.firstByteStallMs - (Date.now() - opts.reqStartedMs));
    const stallMsg = gotFirstByte
      ? betweenBytesStallMessage(opts.job, opts.spec, opts.streamStallMs)
      : firstByteStallMessage(opts.job, opts.spec, opts.firstByteStallMs);
    if (!gotFirstByte && waitMs === 0) {
      const err = modelError('stalled', opts.spec, true, stallMsg);
      opts.reqAc.abort(err);
      await reader.cancel(err).catch(() => undefined);
      throw err;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let guardErr: ReturnType<typeof modelError> | null = null;
    const guard = new Promise<never>((_, reject) => {
      const cancelWith = (err: ReturnType<typeof modelError>): void => {
        guardErr = err;
        reject(err);
        opts.reqAc.abort(err);
        void reader.cancel(err).catch(() => undefined);
      };
      timer = setTimeout(
        () => cancelWith(modelError('stalled', opts.spec, true, stallMsg)),
        waitMs,
      );
      unrefTimer(timer);
      onAbort = () => cancelWith(cancelledError(opts.spec, opts.signal?.reason));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const readPromise = reader.read();
      readPromise.catch(() => undefined);
      const chunk = await Promise.race([readPromise, guard]);
      if (guardErr) {
        throw guardErr;
      }
      return chunk;
    } catch (err) {
      if (opts.signal?.aborted) {
        throw cancelledError(opts.spec, opts.signal.reason);
      }
      if (guardErr) {
        throw guardErr;
      }
      if (isModelCallError(err)) {
        throw err;
      }
      throw modelError('provider_error', opts.spec, true, `Stream: ${errMsg(err)}`, err);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort) {
        opts.signal?.removeEventListener('abort', onAbort);
      }
    }
  }

  try {
    while (true) {
      const { done, value } = await nextChunk();
      if (done) {
        const tail = decoder.decode();
        if (tail) {
          opts.onChunk(tail);
        }
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      gotFirstByte = true;
      opts.onChunk(decoder.decode(value, { stream: true }));
      opts.onProgress?.();
      if (opts.signal?.aborted) {
        opts.reqAc.abort(opts.signal.reason);
        await reader.cancel(opts.signal.reason).catch(() => undefined);
        throw cancelledError(opts.spec, opts.signal.reason);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function readSseBody(
  res: Response,
  step: HttpJobStep,
  base: BodyReadBase,
  onProgress?: () => void,
): Promise<{ readonly parsed: StepParseResult; readonly outputChars: number }> {
  if (!step.parseSseEvent || !step.finalizeSse) {
    throw modelError('bad_output', base.spec, false, `${base.spec.short_name}: unexpected stream`);
  }
  const acc: StreamAccumulator = { text: '' };
  let buf = '';
  await readResponseBody(res, {
    ...base,
    onProgress,
    onChunk(chunkText) {
      buf += chunkText;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const raw of lines) {
        consumeSseLine(raw, step, base.spec, acc);
      }
    },
  });
  if (buf.trim().length > 0) {
    consumeSseLine(buf, step, base.spec, acc);
  }
  return { parsed: step.finalizeSse(acc), outputChars: acc.text.length };
}

export function createTransportProvider(
  adapter: ProviderAdapter,
  binding?: BillingBinding,
): ModelProvider {
  const limits = binding?.limits ?? adapter.limits;
  const spending = binding?.spending ?? adapter.spending;
  const billed = adapter.descriptor.billed;
  const spendBucket =
    binding?.spendBucket ??
    adapter.spendBucket ??
    (billed ? DEFAULT_SPEND_BUCKET : LOCAL_SPEND_BUCKET);
  const now = binding?.now ?? Date.now;
  const spendGate = binding?.spendGate ?? createSpendGate({ limits, now });
  const preflightState = new Map<string, PreflightRecord>();

  function verifyTrust(
    spec: ModelSpec,
    verified: ModelTrustKind,
    verifiedAtMs: number,
  ): PreflightOutcome {
    if (verified !== spec.trust_kind) {
      preflightState.delete(specKey(spec));
      const msg = `${spec.provider} verified "${verified}", not "${spec.trust_kind}"`;
      return { status: 'failed', reason: `${msg}; nothing was sent`, retryable: false };
    }
    preflightState.set(specKey(spec), { verifiedTrustKind: verified, verifiedAtMs });
    return { status: 'reachable', verifiedTrustKind: verified };
  }

  async function runPreflight(spec: ModelSpec, signal?: AbortSignal): Promise<PreflightOutcome> {
    if (signal?.aborted) {
      throw cancelledError(spec, signal.reason);
    }
    if (!adapter.configured) {
      const fallback = `Provider "${adapter.descriptor.providerId}" not configured`;
      return { status: 'unavailable', reason: adapter.unconfiguredReason ?? fallback };
    }
    const plan = adapter.preflight;
    if (plan.kind === 'local') {
      const check = plan.check(spec);
      if (!check.available) {
        return { status: 'unavailable', reason: check.reason ?? 'Local runner unavailable' };
      }
      return verifyTrust(spec, 'local', now());
    }

    const timeoutMs = limits.MODEL_CONNECT_TIMEOUT_MS;
    const ac = new AbortController();
    let timedOut = false;
    let headersArrived = false;
    const onAbort = (): void => ac.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`Preflight timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    unrefTimer(timer);

    try {
      const checkedAtMs = now();
      if (plan.kind === 'attested') {
        await raceWithAbort(plan.getClient().ready(), ac.signal);
        if (signal?.aborted) {
          throw cancelledError(spec, signal.reason);
        }
        return verifyTrust(spec, 'sealed_hardware', checkedAtMs);
      }

      const fetchFn = adapter.fetchImpl ?? fetch;
      const url = `${(adapter.baseUrl ?? '').replace(/\/+$/, '')}${plan.path}`;
      const headers: Record<string, string> = adapter.apiKey
        ? { Authorization: `Bearer ${adapter.apiKey}` }
        : {};
      const res = await fetchFn(url, { method: plan.method, headers, signal: ac.signal });
      headersArrived = true;
      const bodyText = await raceWithAbort(res.text(), ac.signal, () => {
        void res.body?.cancel(ac.signal.reason).catch(() => undefined);
      });
      if (signal?.aborted) {
        throw cancelledError(spec, signal.reason);
      }

      const trust = plan.verify(res.status, bodyText, spec);
      if (!trust.ok) {
        preflightState.delete(specKey(spec));
        return {
          status: 'failed',
          reason: trust.reason,
          retryable: trust.retryable === true,
        };
      }
      return verifyTrust(spec, trust.verifiedTrustKind, checkedAtMs);
    } catch (err) {
      preflightState.delete(specKey(spec));
      if (signal?.aborted) {
        throw cancelledError(spec, signal.reason);
      }
      if (headersArrived) {
        const reason = timedOut
          ? `${spec.provider} preflight body timed out after ${timeoutMs}ms`
          : `${spec.provider} preflight body failed: ${errMsg(err, adapter.apiKey)}`;
        return { status: 'failed', reason, retryable: true };
      }
      if (plan.kind === 'attested' && plan.isTrustFailure(err)) {
        const reason = errMsg(new Error(plan.formatTrustFailure(err)), adapter.apiKey);
        return { status: 'failed', reason, retryable: false };
      }
      const reason = timedOut
        ? `${spec.provider} preflight timed out after ${timeoutMs}ms`
        : `${spec.provider} unreachable: ${errMsg(err, adapter.apiKey)}`;
      return { status: 'unavailable', reason };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function ensurePreflight(spec: ModelSpec, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw cancelledError(spec, signal.reason);
    }
    const cached = preflightState.get(specKey(spec));
    const ages = adapter.preflight.proofLifetime === 'recheck';
    const ageMs = cached ? now() - cached.verifiedAtMs : -1;
    const fresh =
      cached !== undefined &&
      cached.verifiedTrustKind === spec.trust_kind &&
      (!ages || (ageMs >= 0 && ageMs < limits.MODEL_TRUST_RECHECK_MS));
    if (fresh) {
      return;
    }
    const outcome = await runPreflight(spec, signal);
    if (outcome.status === 'reachable') {
      return;
    }
    if (outcome.status === 'unavailable') {
      throw modelError('unavailable', spec, true, outcome.reason);
    }
    throw modelError('provider_error', spec, outcome.retryable, outcome.reason);
  }

  async function executeHttpPlan<J extends ModelJob>(
    job: J,
    spec: ModelSpec,
    plan: HttpJobPlan<J>,
    ep: EndpointConfig,
    started: number,
    callOptions?: ModelCallOptions,
  ): Promise<ModelRunResult<J>> {
    const signal = callOptions?.signal;
    const key = specKey(spec);
    const values: unknown[] = [];
    let totalSpend: ModelSpendReport | undefined;

    for (const step of plan.steps) {
      if (signal?.aborted) {
        throw cancelledError(spec, signal.reason, totalSpend);
      }

      const url = ep.pathPrefix
        ? `${ep.pathPrefix}${step.path}`
        : `${ep.baseUrl.replace(/\/+$/, '')}${step.path}`;
      const headers: Record<string, string> = ep.apiKey
        ? { Authorization: `Bearer ${ep.apiKey}` }
        : {};
      let body: string | FormData;
      if (step.payload.kind === 'json') {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(step.payload.body);
      } else {
        body = buildMediaAudioForm(step.payload.modelId, step.payload.wavBytes);
      }

      let reservation: SpendReservation | null = null;
      if (billed) {
        if (!spending) {
          const msg = `ModelSpendLedger is required for billed provider "${spec.provider}"`;
          throw modelError('provider_error', spec, false, msg, undefined, totalSpend);
        }
        const estimate = computeStepSpend(spec, true, spendBucket, {
          fallbackInputChars: step.fallbackInputChars,
          fallbackOutputChars: 0,
          estimatedOutputTokens: step.maxOutputTokens,
          audioSeconds: step.audioSeconds,
          imageCount: step.imageCount,
        });
        reservation = await spendGate.admit({
          bucket: spendBucket,
          ledger: spending,
          spec,
          estimateMicrousd: estimate.cost_microusd,
          signal,
          priorSpend: totalSpend,
        });
      }

      let stepUsage: TokenUsage | undefined;
      let stepOutChars = 0;
      let stepAudioSec = step.audioSeconds;
      let stepError: ReturnType<typeof modelError> | null = null;
      let stepVal: unknown;

      const reqAc = new AbortController();
      const onCallerAbort = (): void => reqAc.abort(signal?.reason);
      signal?.addEventListener('abort', onCallerAbort, { once: true });

      const firstByteStallMs = limits.MODEL_FIRST_BYTE_STALL_MS;
      const streamStallMs = limits.MODEL_STREAM_STALL_MS;
      const reqStartedMs = Date.now();
      const bodyReadBase: BodyReadBase = {
        job,
        spec,
        reqStartedMs,
        firstByteStallMs,
        streamStallMs,
        reqAc,
        signal,
      };
      let firstByteTimedOut = false;
      let firstByteTimer: ReturnType<typeof setTimeout> | undefined;

      try {
        let res: Response;
        firstByteTimer = setTimeout(() => {
          firstByteTimedOut = true;
          reqAc.abort(new Error(`First-byte stall after ${firstByteStallMs}ms`));
        }, firstByteStallMs);
        unrefTimer(firstByteTimer);

        try {
          const reqInit: RequestInit = {
            method: 'POST',
            headers,
            body,
            signal: reqAc.signal,
            ...(ep.redirectError ? { redirect: 'error' as const } : {}),
          };
          res = await raceWithAbort(ep.fetchFn(url, reqInit), reqAc.signal);
        } catch (err) {
          if (signal?.aborted) {
            throw cancelledError(spec, signal.reason);
          }
          if (firstByteTimedOut) {
            const msg = firstByteStallMessage(job, spec, firstByteStallMs);
            throw modelError('stalled', spec, true, msg, err);
          }
          if (adapter.preflight.kind === 'attested' && adapter.preflight.isTrustFailure(err)) {
            const msg = errMsg(new Error(adapter.preflight.formatTrustFailure(err)), ep.apiKey);
            throw modelError('provider_error', spec, false, msg, err);
          }
          preflightState.delete(key);
          const msg = `${spec.provider} dropped: ${errMsg(err, ep.apiKey)}`;
          throw modelError('provider_error', spec, true, msg, err);
        } finally {
          if (firstByteTimer !== undefined) {
            clearTimeout(firstByteTimer);
            firstByteTimer = undefined;
          }
        }

        if (!res.ok) {
          let errBody = '';
          try {
            await readResponseBody(res, {
              ...bodyReadBase,
              onChunk(chunk) {
                errBody += chunk;
              },
            });
          } catch (readErr) {
            if (signal?.aborted) {
              throw cancelledError(spec, signal.reason);
            }
            void readErr;
          }
          const detail = errMsg(new Error(errBody.trim()), ep.apiKey);
          const retry = res.status === 429 || res.status >= 500;
          const msg = `${spec.provider} HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
          throw modelError('provider_error', spec, retry, msg);
        }

        const isSse = (res.headers.get('content-type') ?? '').includes('text/event-stream');
        if (isSse && res.body) {
          const s = await readSseBody(res, step, bodyReadBase, callOptions?.onProgress);
          stepVal = s.parsed.value;
          stepUsage = s.parsed.usage;
          stepOutChars = s.parsed.outputChars ?? s.outputChars;
          if (s.parsed.audioSeconds !== undefined) {
            stepAudioSec = s.parsed.audioSeconds;
          }
        } else {
          let rawText = '';
          await readResponseBody(res, {
            ...bodyReadBase,
            onChunk(chunk) {
              rawText += chunk;
            },
          });
          let data: unknown;
          try {
            data = JSON.parse(rawText);
          } catch (err) {
            if (signal?.aborted) {
              throw cancelledError(spec, signal.reason);
            }
            throw modelError('bad_output', spec, false, errMsg(err), err);
          }
          const parsed = step.parseJson(data);
          stepVal = parsed.value;
          stepUsage = parsed.usage;
          stepOutChars = parsed.outputChars ?? 0;
          if (parsed.audioSeconds !== undefined) {
            stepAudioSec = parsed.audioSeconds;
          }
          callOptions?.onProgress?.();
        }
      } catch (err) {
        if (signal?.aborted) {
          stepError = cancelledError(spec, signal.reason);
        } else if (isModelCallError(err)) {
          stepError = err;
        } else {
          stepError = modelError('provider_error', spec, false, errMsg(err, ep.apiKey), err);
        }
      } finally {
        if (firstByteTimer !== undefined) {
          clearTimeout(firstByteTimer);
        }
        signal?.removeEventListener('abort', onCallerAbort);
        const stepSpend = computeStepSpend(spec, billed, spendBucket, {
          usage: stepUsage,
          fallbackInputChars: step.fallbackInputChars,
          fallbackOutputChars: stepOutChars,
          audioSeconds: stepAudioSec,
          imageCount: step.imageCount,
        });
        totalSpend = mergeSpend(totalSpend, stepSpend);
        if (reservation !== null) {
          const units =
            (stepSpend.input_tokens ?? 0) +
            (stepSpend.output_tokens ?? 0) +
            (stepSpend.audio_seconds ?? 0) +
            (stepSpend.image_count ?? 0);
          await spendGate.settle(reservation, {
            job,
            model_short_name: spec.short_name,
            cost_microusd: stepSpend.cost_microusd,
            units,
          });
        }
      }

      if (stepError) {
        throw attachSpend(stepError, totalSpend);
      }
      values.push(stepVal);
    }

    return {
      job,
      output: plan.assemble(values),
      model_short_name: spec.short_name,
      provider: adapter.descriptor.providerId,
      latency_ms: Date.now() - started,
      spend: totalSpend ?? { bucket: spendBucket, cost_microusd: 0 },
    };
  }

  const provider: TransportProvider = {
    providerId: adapter.descriptor.providerId,
    trustKind: adapter.descriptor.trustKind,
    trustLabel: adapter.descriptor.trustLabel,
    supportedJobs: adapter.descriptor.supportedJobs,
    [INTERNAL_META]: {
      billed,
      configured: adapter.configured,
      ...(adapter.unconfiguredReason ? { unconfiguredReason: adapter.unconfiguredReason } : {}),
      hasLedger: spending !== undefined,
    },
    [INTERNAL_BIND](nextBinding: BillingBinding): ModelProvider {
      return createTransportProvider(adapter, nextBinding);
    },
    async isAvailable(spec: ModelSpec, signal?: AbortSignal): Promise<ModelAvailability> {
      const outcome = await runPreflight(spec, signal);
      return outcome.status === 'reachable'
        ? { available: true }
        : { available: false, reason: outcome.reason };
    },
    async run<J extends ModelJob>(
      job: J,
      spec: ModelSpec,
      input: ModelJobInputMap[J],
      callOptions?: ModelCallOptions,
    ): Promise<ModelRunResult<J>> {
      const signal = callOptions?.signal;
      if (signal?.aborted) {
        throw cancelledError(spec, signal.reason);
      }
      const started = Date.now();
      await ensurePreflight(spec, signal);
      const media = await prepareMedia(job, spec, input, limits);

      if (adapter.supervisor) {
        return await adapter.supervisor.withRunner(spec, signal, async (handle) => {
          if (handle.kind === 'embed-stdio' && 'embed' in handle) {
            if (job !== 'embed') {
              throw modelError('provider_error', spec, false, 'embed-stdio only supports embed');
            }
            const vectors: EmbedOutputItem[] = [];
            for (const batch of buildEmbedBatches(input as EmbedJobInput, spec)) {
              if (signal?.aborted) {
                throw cancelledError(spec, signal.reason);
              }
              if (!handle.isAlive()) {
                preflightState.delete(specKey(spec));
                throw modelError('provider_error', spec, true, 'Local embed runner exited');
              }
              const out = await handle.embed({ items: batch }, signal, callOptions?.onProgress);
              vectors.push(...out.vectors);
            }
            return {
              job,
              output: { vectors } as unknown as ModelJobOutputMap[J],
              model_short_name: spec.short_name,
              provider: adapter.descriptor.providerId,
              latency_ms: Date.now() - started,
              spend: { bucket: LOCAL_SPEND_BUCKET, cost_microusd: 0 },
            };
          }
          if (handle.kind === 'llama-server' && 'baseUrl' in handle) {
            if (!isLoopbackUrl(handle.baseUrl)) {
              throw modelError('provider_error', spec, false, 'Local runner not on loopback');
            }
            const plan = buildOpenAIJobPlan(job, spec, input, limits, media);
            const ep: EndpointConfig = {
              baseUrl: handle.baseUrl,
              apiKey: handle.apiKey,
              fetchFn: adapter.fetchImpl ?? fetch,
            };
            return await executeHttpPlan(job, spec, plan, ep, started, callOptions);
          }
          throw modelError('provider_error', spec, false, `Unsupported runner "${handle.kind}"`);
        });
      }

      const plan =
        adapter.customHttpPlan?.(job, spec, input, limits, media) ??
        buildOpenAIJobPlan(job, spec, input, limits, media, adapter.extraChatBody);
      const ep: EndpointConfig = {
        baseUrl: adapter.baseUrl ?? '',
        apiKey: adapter.apiKey,
        fetchFn:
          adapter.preflight.kind === 'attested'
            ? adapter.preflight.getClient().fetch
            : (adapter.fetchImpl ?? fetch),
        pathPrefix: adapter.pathPrefix,
        redirectError: adapter.preflight.kind === 'attested',
      };
      return await executeHttpPlan(job, spec, plan, ep, started, callOptions);
    },
  };
  return provider;
}

export function bindProviderRuntime(
  provider: ModelProvider,
  binding: BillingBinding,
): ModelProvider {
  const c = provider as Partial<TransportProvider>;
  return typeof c[INTERNAL_BIND] === 'function' ? c[INTERNAL_BIND](binding) : provider;
}

export function getProviderUnconfiguredReason(provider: ModelProvider): string | null {
  const meta = (provider as Partial<TransportProvider>)[INTERNAL_META];
  if (!meta || meta.configured) {
    return null;
  }
  return meta.unconfiguredReason ?? `Provider "${provider.providerId}" is not configured`;
}

export function providerHasLedger(provider: ModelProvider): boolean {
  return (provider as Partial<TransportProvider>)[INTERNAL_META]?.hasLedger === true;
}
