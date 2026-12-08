// Single request sender for @olympus/models (L3 step-back).
// Sole file in src/ that sends network requests, runs preflight/trust checks,
// meters billed requests to the ledger, arms stream stall timers, or builds media bodies.

import { readFile } from 'node:fs/promises';
import {
  isModelCallError,
  type EmbedJobInput, type EmbedOutputItem, type Limits, type ModelAvailability,
  type ModelCallOptions, type ModelJob, type ModelJobInputMap, type ModelJobOutputMap,
  type ModelProvider, type ModelRunResult, type ModelSpec, type ModelSpendReport,
  type ModelTrustKind, type SeeJobInput, type TranscribeJobInput,
} from '@olympus/memory-core';
import {
  FIXED_AUDIO_FILENAME, FIXED_AUDIO_MIME, assertMaxImageBytes, buildEmbedBatches,
  buildOpenAIJobPlan, cancelledError, modelError, readNonNegativeQuirk, validateImageMimeType,
  validatePreparedWav, type HttpJobPlan, type HttpJobStep, type PreparedMedia,
  type StepParseResult, type StreamAccumulator, type TokenUsage,
} from '../codecs.ts';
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
  | { readonly status: 'trust_mismatch'; readonly reason: string };

interface EndpointConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly fetchFn: typeof fetch;
  readonly pathPrefix?: string;
  readonly redirectError?: boolean;
}

const utcDay = (ms: number): string => new Date(ms).toISOString().split('T')[0]!;
const specKey = (s: ModelSpec): string =>
  `${s.short_name}\0${s.provider_model_id}\0${s.trust_kind}`;

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && 'unref' in timer) timer.unref();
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

function attachSpend(err: ReturnType<typeof modelError>, spend?: ModelSpendReport) {
  if (!spend) return err;
  const spec = { provider: err.provider, short_name: err.model_short_name } as ModelSpec;
  return modelError(err.kind, spec, err.retryable, err.message, err.cause, spend);
}

function computeStepSpend(
  spec: ModelSpec,
  billed: boolean,
  bucket: string,
  m: {
    readonly usage?: TokenUsage;
    readonly fallbackInputChars: number;
    readonly fallbackOutputChars: number;
    readonly audioSeconds?: number;
    readonly imageCount?: number;
  },
): ModelSpendReport {
  const inTok =
    m.usage?.inputTokens ?? (billed ? Math.max(1, Math.ceil(m.fallbackInputChars / 2)) : undefined);
  const outTok =
    m.usage?.outputTokens ??
    (billed && m.fallbackOutputChars > 0 ? Math.ceil(m.fallbackOutputChars / 2) : undefined);
  const meta = {
    ...(inTok !== undefined ? { input_tokens: inTok } : {}),
    ...(outTok !== undefined ? { output_tokens: outTok } : {}),
    ...(m.audioSeconds !== undefined ? { audio_seconds: m.audioSeconds } : {}),
    ...(m.imageCount !== undefined ? { image_count: m.imageCount } : {}),
  };
  if (!billed) return { bucket, cost_microusd: 0, ...meta };
  const inRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_1m_in') ?? 0;
  const outRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_1m_out') ?? 0;
  const audioRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_audio_second') ?? 0;
  const imageRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_image') ?? 0;
  const callRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_call') ?? 0;
  const raw =
    ((inTok ?? 0) * inRate + (outTok ?? 0) * outRate) / 1_000_000 +
    (m.audioSeconds ?? 0) * audioRate +
    (m.imageCount ?? 0) * imageRate +
    callRate;
  return { bucket, cost_microusd: Math.max(1, Math.ceil(raw)), ...meta };
}

function mergeSpend(base: ModelSpendReport | undefined, d: ModelSpendReport): ModelSpendReport {
  if (!base) return d;
  const add = (a?: number, b?: number) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const inT = add(base.input_tokens, d.input_tokens);
  const outT = add(base.output_tokens, d.output_tokens);
  const aud = add(base.audio_seconds, d.audio_seconds);
  const img = add(base.image_count, d.image_count);
  return {
    bucket: d.bucket,
    cost_microusd: base.cost_microusd + d.cost_microusd,
    ...(inT !== undefined ? { input_tokens: inT } : {}),
    ...(outT !== undefined ? { output_tokens: outT } : {}),
    ...(aud !== undefined ? { audio_seconds: aud } : {}),
    ...(img !== undefined ? { image_count: img } : {}),
  };
}

/** Sole media-request FormData builder: fixed filename & mime, zero metadata. */
function buildMediaAudioForm(modelId: string, wavBytes: Buffer): FormData {
  const form = new FormData();
  form.append('model', modelId);
  const blob = new Blob([new Uint8Array(wavBytes)], { type: FIXED_AUDIO_MIME });
  form.append('file', blob, FIXED_AUDIO_FILENAME);
  return form;
}

async function readLocalInputFile(filePath: string, spec: ModelSpec): Promise<Buffer> {
  try {
    return await readFile(filePath);
  } catch (err) {
    const msg = `Failed to read file for ${spec.short_name}: ${errMsg(err)}`;
    throw modelError('provider_error', spec, false, msg, err);
  }
}

async function prepareMedia<J extends ModelJob>(
  job: J,
  spec: ModelSpec,
  input: ModelJobInputMap[J],
  limits: Limits,
): Promise<PreparedMedia> {
  if (job === 'transcribe') {
    const req = input as TranscribeJobInput;
    const audioBytes = await readLocalInputFile(req.audio_path, spec);
    const { durationSeconds } = validatePreparedWav(audioBytes, spec, limits, req.mime_type);
    return { audioBytes, audioDurationSeconds: durationSeconds };
  }
  if (job === 'see') {
    const req = input as SeeJobInput;
    const imageMimeType = validateImageMimeType(req.mime_type, spec);
    const imageBytes = req.image_bytes
      ? Buffer.from(req.image_bytes)
      : req.image_path
        ? await readLocalInputFile(req.image_path, spec)
        : null;
    if (!imageBytes) {
      throw modelError('provider_error', spec, false, 'See job requires image_bytes or image_path');
    }
    assertMaxImageBytes(imageBytes.byteLength, spec);
    return { imageBytes, imageMimeType };
  }
  return {};
}

/** Sole place in the package where MODEL_STREAM_STALL_MS is armed (event streams only). */
async function readSseStream(
  res: Response,
  step: HttpJobStep,
  stallMs: number,
  job: ModelJob,
  spec: ModelSpec,
  signal?: AbortSignal,
  onProgress?: () => void,
): Promise<{ readonly parsed: StepParseResult; readonly outputChars: number }> {
  if (!step.parseSseEvent || !step.finalizeSse) {
    throw modelError('bad_output', spec, false, `${spec.short_name}: unexpected stream`);
  }
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const acc: StreamAccumulator = { text: '' };
  let buf = '';

  async function nextChunk() {
    if (signal?.aborted) throw cancelledError(spec, signal.reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let guardErr: ReturnType<typeof modelError> | null = null;
    const guard = new Promise<never>((_, reject) => {
      const cancelWith = (err: ReturnType<typeof modelError>): void => {
        guardErr = err;
        reject(err);
        void reader.cancel(err).catch(() => undefined);
      };
      const stallMsg =
        `Model stream stalled on "${job}" (${spec.provider}/${spec.short_name}) after ${stallMs}ms`;
      timer = setTimeout(() => cancelWith(modelError('stalled', spec, true, stallMsg)), stallMs);
      unrefTimer(timer);
      onAbort = () => cancelWith(cancelledError(spec, signal?.reason));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const readPromise = reader.read();
      readPromise.catch(() => undefined);
      const res = await Promise.race([readPromise, guard]);
      if (guardErr) throw guardErr;
      return res;
    } catch (err) {
      if (signal?.aborted) throw cancelledError(spec, signal.reason);
      if (guardErr) throw guardErr;
      if (isModelCallError(err)) throw err;
      throw modelError('provider_error', spec, true, `Stream: ${errMsg(err)}`, err);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  try {
    while (true) {
      const { done, value } = await nextChunk();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(line.indexOf(':') + 1).trim();
        if (!payload || payload === '[DONE]') continue;
        let parsedPayload: unknown;
        try {
          parsedPayload = JSON.parse(payload);
        } catch (err) {
          throw modelError('bad_output', spec, false, 'Malformed SSE JSON', err);
        }
        step.parseSseEvent(parsedPayload, acc);
      }
      onProgress?.();
      if (signal?.aborted) {
        await reader.cancel(signal.reason).catch(() => undefined);
        throw cancelledError(spec, signal.reason);
      }
    }
    return { parsed: step.finalizeSse(acc), outputChars: acc.text.length };
  } finally {
    reader.releaseLock();
  }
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
  const preflightState = new Map<string, ModelTrustKind>();

  function verifyTrust(spec: ModelSpec, verified: ModelTrustKind): PreflightOutcome {
    if (verified !== spec.trust_kind) {
      const msg = `${spec.provider} verified "${verified}", not "${spec.trust_kind}"`;
      return { status: 'trust_mismatch', reason: `${msg}; nothing was sent` };
    }
    preflightState.set(specKey(spec), verified);
    return { status: 'reachable', verifiedTrustKind: verified };
  }

  async function runPreflight(spec: ModelSpec, signal?: AbortSignal): Promise<PreflightOutcome> {
    if (signal?.aborted) throw cancelledError(spec, signal.reason);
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
      return verifyTrust(spec, 'local');
    }

    const timeoutMs = limits.MODEL_CONNECT_TIMEOUT_MS;
    const ac = new AbortController();
    let timedOut = false;
    const onAbort = (): void => ac.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`Preflight timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    unrefTimer(timer);

    try {
      if (plan.kind === 'attested') {
        const abortRace = new Promise<never>((_, rej) => {
          ac.signal.addEventListener('abort', () => rej(ac.signal.reason), { once: true });
        });
        await Promise.race([plan.getClient().ready(), abortRace]);
        if (signal?.aborted) throw cancelledError(spec, signal.reason);
        return verifyTrust(spec, 'sealed_hardware');
      }
      const fetchFn = adapter.fetchImpl ?? fetch;
      const url = `${(adapter.baseUrl ?? '').replace(/\/+$/, '')}${plan.path}`;
      const headers: Record<string, string> = adapter.apiKey
        ? { Authorization: `Bearer ${adapter.apiKey}` }
        : {};
      const res = await fetchFn(url, { method: plan.method, headers, signal: ac.signal });
      const bodyText = await res.text();
      if (signal?.aborted) throw cancelledError(spec, signal.reason);
      const trust = plan.verify(res.status, bodyText, spec);
      return trust.ok
        ? verifyTrust(spec, trust.verifiedTrustKind)
        : { status: 'trust_mismatch', reason: trust.reason };
    } catch (err) {
      if (signal?.aborted) throw cancelledError(spec, signal.reason);
      if (plan.kind === 'attested' && plan.isTrustFailure(err)) {
        const reason = errMsg(new Error(plan.formatTrustFailure(err)), adapter.apiKey);
        return { status: 'trust_mismatch', reason };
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
    if (signal?.aborted) throw cancelledError(spec, signal.reason);
    if (preflightState.get(specKey(spec)) === spec.trust_kind) return;
    const outcome = await runPreflight(spec, signal);
    if (outcome.status === 'reachable') return;
    if (outcome.status === 'unavailable') {
      throw modelError('unavailable', spec, true, outcome.reason);
    }
    throw modelError('provider_error', spec, false, outcome.reason);
  }

  async function checkCapIfBilled(
    spec: ModelSpec,
    signal: AbortSignal | undefined,
    totalSpend: ModelSpendReport | undefined,
  ): Promise<void> {
    if (!billed) return;
    if (!spending) {
      const msg = `ModelSpendLedger is required for billed provider "${spec.provider}"`;
      throw modelError('provider_error', spec, false, msg, undefined, totalSpend);
    }
    const day = utcDay(now());
    const cap = await spending.checkDailyCap(spendBucket, day);
    if (signal?.aborted) throw cancelledError(spec, signal.reason, totalSpend);
    const limit = cap.cap_microusd ?? limits.PROVIDER_DAILY_CAP_MICROUSD;
    if (!cap.allowed || cap.spent_microusd >= limit) {
      const msg = `Daily cap reached (${cap.spent_microusd}/${limit} microUSD on ${day})`;
      throw modelError('cap_reached', spec, false, msg, undefined, totalSpend);
    }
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
      if (signal?.aborted) throw cancelledError(spec, signal.reason, totalSpend);
      await checkCapIfBilled(spec, signal, totalSpend);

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

      let stepUsage: TokenUsage | undefined;
      let stepOutChars = 0;
      let stepAudioSec = step.audioSeconds;
      let stepError: ReturnType<typeof modelError> | null = null;
      let stepVal: unknown;

      try {
        let res: Response;
        try {
          res = await ep.fetchFn(url, {
            method: 'POST',
            headers,
            body,
            signal,
            ...(ep.redirectError ? { redirect: 'error' as const } : {}),
          });
        } catch (err) {
          if (signal?.aborted) throw cancelledError(spec, signal.reason);
          if (adapter.preflight.kind === 'attested' && adapter.preflight.isTrustFailure(err)) {
            const msg = errMsg(new Error(adapter.preflight.formatTrustFailure(err)), ep.apiKey);
            throw modelError('provider_error', spec, false, msg, err);
          }
          preflightState.delete(key);
          const msg = `${spec.provider} dropped: ${errMsg(err, ep.apiKey)}`;
          throw modelError('provider_error', spec, true, msg, err);
        }

        if (!res.ok) {
          const detail = errMsg(new Error((await res.text().catch(() => '')).trim()), ep.apiKey);
          const retry = res.status === 429 || res.status >= 500;
          const msg = `${spec.provider} HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
          throw modelError('provider_error', spec, retry, msg);
        }

        if ((res.headers.get('content-type') ?? '').includes('text/event-stream') && res.body) {
          const s = await readSseStream(
            res, step, limits.MODEL_STREAM_STALL_MS, job, spec, signal, callOptions?.onProgress,
          );
          stepVal = s.parsed.value;
          stepUsage = s.parsed.usage;
          stepOutChars = s.parsed.outputChars ?? s.outputChars;
          if (s.parsed.audioSeconds !== undefined) stepAudioSec = s.parsed.audioSeconds;
        } else {
          let data: unknown;
          try {
            data = await res.json();
          } catch (err) {
            if (signal?.aborted) throw cancelledError(spec, signal.reason);
            const isSyntax = err instanceof SyntaxError;
            const kind = isSyntax ? 'bad_output' : 'provider_error';
            throw modelError(kind, spec, !isSyntax, errMsg(err), err);
          }
          const parsed = step.parseJson(data);
          stepVal = parsed.value;
          stepUsage = parsed.usage;
          stepOutChars = parsed.outputChars ?? 0;
          if (parsed.audioSeconds !== undefined) stepAudioSec = parsed.audioSeconds;
          callOptions?.onProgress?.();
        }
      } catch (err) {
        if (signal?.aborted) stepError = cancelledError(spec, signal.reason);
        else if (isModelCallError(err)) stepError = err;
        else stepError = modelError('provider_error', spec, false, errMsg(err, ep.apiKey), err);
      } finally {
        const stepSpend = computeStepSpend(spec, billed, spendBucket, {
          usage: stepUsage,
          fallbackInputChars: step.fallbackInputChars,
          fallbackOutputChars: stepOutChars,
          audioSeconds: stepAudioSec,
          imageCount: step.imageCount,
        });
        totalSpend = mergeSpend(totalSpend, stepSpend);
        if (billed && spending) {
          const units =
            (stepSpend.input_tokens ?? 0) +
            (stepSpend.output_tokens ?? 0) +
            (stepSpend.audio_seconds ?? 0) +
            (stepSpend.image_count ?? 0);
          await spending.recordSpend({
            bucket: spendBucket,
            job,
            model_short_name: spec.short_name,
            day_utc: utcDay(now()),
            cost_microusd: stepSpend.cost_microusd,
            units,
          });
        }
      }

      if (stepError) throw attachSpend(stepError, totalSpend);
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
      if (signal?.aborted) throw cancelledError(spec, signal.reason);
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
              if (signal?.aborted) throw cancelledError(spec, signal.reason);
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
              baseUrl: handle.baseUrl, apiKey: handle.apiKey, fetchFn: adapter.fetchImpl ?? fetch,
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
  if (!meta || meta.configured) return null;
  return meta.unconfiguredReason ?? `Provider "${provider.providerId}" is not configured`;
}

export function providerHasLedger(provider: ModelProvider): boolean {
  return (provider as Partial<TransportProvider>)[INTERNAL_META]?.hasLedger === true;
}
