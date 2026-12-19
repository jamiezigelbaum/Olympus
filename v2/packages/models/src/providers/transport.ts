// Single request sender for @olympus/models (L3 Sixth step: single writer for requestLeft).
// Sole file in src/ that sends network requests, runs preflight/trust checks,
// arms stall timers, or builds media bodies. All call endings go through endings.ts.

import { ModelCallError } from '@olympus/memory-core';
import type * as MC from '@olympus/memory-core';
import * as codecs from '../codecs.ts';
import { safeInstanceOf } from '../err-msg.ts';
import { raceAbort, unrefTimer, type LocalRunnerFailure } from '../local-runner/process.ts';
import {
  CALL_ENDINGS,
  createProofStore,
  finishCall,
  finishLocalRunnerCause,
  type CallPhase,
  type FinishCallCommon,
  type FixedEndingKey,
} from './endings.ts';
import { createSpendGate, estimateStepSpend, type SpendReservation } from './spend-gate.ts';
import { BodyErr, classifyBodyErr, isLoopback, isRedirect, specKey } from './transport-helpers.ts';
import type { BillingBinding, ProviderAdapter, TrustCheckFailure } from './types.ts';

const BIND_SYM = Symbol('olympus.models.bindRuntime');
const META_SYM = Symbol('olympus.models.providerMeta');

interface TransportProvider extends MC.ModelProvider {
  readonly [META_SYM]: {
    configured: boolean;
    unconfiguredReason?: string;
    hasLedger: boolean;
  };
  readonly [BIND_SYM]: (binding: BillingBinding) => MC.ModelProvider;
}

type PreflightOut =
  | { ok: true; verifiedTrustKind: MC.ModelTrustKind; resolvedModelId?: string }
  | { ok: false; cancelled: true }
  | {
      ok: false;
      cancelled?: false;
      ending: FixedEndingKey;
      detail?: codecs.ModelErrorDetail;
      nums?: codecs.ModelErrorNumbers;
    };

interface Endpoint {
  baseUrl: string;
  apiKey?: string;
  fetchFn: typeof fetch;
  pathPrefix?: string;
}

interface ReadBase {
  startedMs: number;
  firstMs: number;
  streamMs: number;
  reqAc: AbortController;
  signal?: AbortSignal;
}

const TRUST_ENDING: Readonly<Record<TrustCheckFailure, FixedEndingKey>> = Object.freeze({
  error_status: 'prove: error status or redirect',
  unreadable: 'prove: body cut, silent or unreadable',
  trust_mismatch: 'prove: trust mismatch',
});

/** Sole media-request FormData builder: fixed filename & mime, zero metadata. */
function buildAudioForm(modelId: string, wavBytes: Buffer): FormData {
  const form = new FormData();
  form.append('model', modelId);
  const blob = new Blob([new Uint8Array(wavBytes)], { type: codecs.FIXED_AUDIO_MIME });
  form.append('file', blob, codecs.FIXED_AUDIO_FILENAME);
  return form;
}

/** Single body reader loop for every content response (SSE streams, JSON, and error bodies). */
async function readBody(
  res: Response,
  opts: ReadBase & { onChunk: (text: string) => void; onProgress?: () => void },
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let gotFirst = false;
  let done = false;

  try {
    while (true) {
      if (opts.signal?.aborted) throw new BodyErr('cancelled');
      const waitMs = gotFirst
        ? opts.streamMs
        : Math.max(0, opts.firstMs - (Date.now() - opts.startedMs));
      const reportMs = gotFirst ? opts.streamMs : opts.firstMs;

      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      let guardErr: BodyErr | null = null;
      const guard = new Promise<never>((_, rej) => {
        const fail = (e: BodyErr): void => {
          guardErr = e;
          rej(e);
          opts.reqAc.abort(e);
          void reader.cancel(e).catch(() => undefined);
        };
        if (!gotFirst && waitMs === 0) return fail(new BodyErr('stall', reportMs));
        timer = setTimeout(() => fail(new BodyErr('stall', reportMs)), waitMs);
        unrefTimer(timer);
        onAbort = () => fail(new BodyErr('cancelled'));
        opts.signal?.addEventListener('abort', onAbort, { once: true });
      });

      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        const readP = reader.read();
        readP.catch(() => undefined);
        chunk = await Promise.race([readP, guard]);
        if (guardErr) throw guardErr;
      } catch (err) {
        if (opts.signal?.aborted) throw new BodyErr('cancelled');
        if (guardErr) throw guardErr;
        if (safeInstanceOf(err, BodyErr) || codecs.isCodecFailure(err)) throw err;
        throw new BodyErr('reset');
      } finally {
        clearTimeout(timer);
        if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
      }

      if (chunk.done) {
        const tail = decoder.decode();
        if (tail) opts.onChunk(tail);
        done = true;
        break;
      }
      if (!chunk.value || chunk.value.byteLength === 0) continue;
      gotFirst = true;
      opts.onChunk(decoder.decode(chunk.value, { stream: true }));
      opts.onProgress?.();
      if (opts.signal?.aborted) {
        opts.reqAc.abort();
        await reader.cancel().catch(() => undefined);
        throw new BodyErr('cancelled');
      }
    }
  } finally {
    if (!done) opts.reqAc.abort();
    reader.releaseLock();
  }
}

async function readText(res: Response, base: ReadBase): Promise<string> {
  let out = '';
  await readBody(res, { ...base, onChunk: (c) => void (out += c) });
  return out;
}

export function createTransportProvider(
  adapter: ProviderAdapter,
  binding?: BillingBinding,
): MC.ModelProvider {
  const limits = binding?.limits ?? adapter.limits;
  const spending = binding?.spending ?? adapter.spending;
  const billed = adapter.descriptor.billed;
  const spendBucket =
    binding?.spendBucket ?? adapter.spendBucket ?? (billed ? 'providers' : 'local');
  const now = binding?.now ?? Date.now;
  const spendGate = binding?.spendGate ?? createSpendGate({ limits, now });
  const proofs = createProofStore();

  function makeResult<J extends MC.ModelJob>(
    job: J,
    spec: MC.ModelSpec,
    output: MC.ModelJobOutputMap[J],
    started: number,
    spend?: MC.ModelSpendReport,
  ): MC.ModelRunResult<J> {
    return {
      job,
      output,
      model_short_name: spec.short_name,
      provider: adapter.descriptor.providerId,
      latency_ms: Date.now() - started,
      spend: spend ?? { bucket: spendBucket, cost_microusd: 0 },
    };
  }

  async function tryPreSend<T>(
    job: MC.ModelJob,
    spec: MC.ModelSpec,
    signal: AbortSignal | undefined,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const base = { job, spec, signal };
      if (signal?.aborted) {
        await finishCall({ ...base, ending: 'any: caller cancels', phase: 'check' });
      } else if (codecs.isCodecFailure(err)) {
        await finishCall({
          ...base,
          ending: 'check: request refused',
          detail: err.detail,
          nums: err.nums,
        });
      } else {
        await finishCall({ ...base, ending: 'any: unexpected fault', phase: 'check' });
      }
      throw err;
    }
  }

  function isProofFresh(spec: MC.ModelSpec): boolean {
    const c = proofs.get(specKey(spec));
    if (!c || c.verifiedTrustKind !== spec.trust_kind) return false;
    if (adapter.preflight.proofLifetime !== 'recheck') return true;
    const age = now() - c.verifiedAtMs;
    return age >= 0 && age < limits.MODEL_TRUST_RECHECK_MS;
  }

  function recordVerifiedProof(
    spec: MC.ModelSpec,
    verified: MC.ModelTrustKind,
    atMs: number,
    resolvedModelId?: string,
  ): PreflightOut {
    if (verified !== spec.trust_kind) return { ok: false, ending: 'prove: trust mismatch' };
    proofs.setProof(specKey(spec), { verifiedTrustKind: verified, verifiedAtMs: atMs });
    return {
      ok: true,
      verifiedTrustKind: verified,
      ...(resolvedModelId ? { resolvedModelId } : {}),
    };
  }

  async function runPreflight(spec: MC.ModelSpec, signal?: AbortSignal): Promise<PreflightOut> {
    const bad = (
      ending: FixedEndingKey,
      detail?: codecs.ModelErrorDetail,
      nums?: codecs.ModelErrorNumbers,
    ): PreflightOut => ({ ok: false, ending, detail, nums });
    const aborted = (): PreflightOut => ({ ok: false, cancelled: true });
    if (signal?.aborted) return aborted();
    if (!adapter.configured) return bad('prove: no response headers');
    const plan = adapter.preflight;
    if (plan.kind === 'local') {
      const chk = plan.check(spec);
      return chk.available
        ? recordVerifiedProof(spec, 'local', now())
        : bad('prove: no response headers');
    }

    const ms = limits.MODEL_CONNECT_TIMEOUT_MS;
    const ac = new AbortController();
    let timedOut = false;
    let gotHeaders = false;
    const onAbort = () => ac.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, ms);
    unrefTimer(timer);

    try {
      const checkedAt = now();
      if (plan.kind === 'attested') {
        await raceAbort(plan.getClient().ready(), ac.signal);
        return signal?.aborted
          ? aborted()
          : recordVerifiedProof(spec, 'sealed_hardware', checkedAt);
      }
      const url = `${(adapter.baseUrl ?? '').replace(/\/+$/, '')}${plan.path}`;
      const headers: Record<string, string> = adapter.apiKey
        ? { Authorization: `Bearer ${adapter.apiKey}` }
        : {};
      if (adapter.descriptor.providerId === 'server') {
        // Avoid reusing stale keep-alive sockets across loopback SSH tunnels (ECONNRESET on idle peer close).
        headers.Connection = 'close';
      }
      const res = await (adapter.fetchImpl ?? fetch)(url, {
        method: plan.method,
        headers,
        signal: ac.signal,
        redirect: 'manual',
      });
      gotHeaders = true;
      if (isRedirect(res)) {
        void res.body?.cancel().catch(() => undefined);
        return bad('prove: error status or redirect', undefined, { status: res.status });
      }
      const cancelBody = () => void res.body?.cancel().catch(() => undefined);
      const text = await raceAbort(res.text(), ac.signal, cancelBody);
      if (signal?.aborted) return aborted();
      const trust = plan.verify(res.status, text, spec);
      return trust.ok
        ? recordVerifiedProof(spec, trust.verifiedTrustKind, checkedAt, trust.resolvedModelId)
        : bad(
            TRUST_ENDING[trust.failure],
            trust.detail,
            trust.status !== undefined ? { status: trust.status } : undefined,
          );
    } catch (err) {
      if (signal?.aborted) return aborted();
      if (gotHeaders) {
        return bad(
          'prove: body cut, silent or unreadable',
          undefined,
          timedOut ? { waitMs: ms } : undefined,
        );
      }
      if (plan.kind === 'attested' && plan.isTrustFailure(err)) {
        return bad('prove: trust mismatch', 'attestation_failed');
      }
      return bad('prove: no response headers', undefined, timedOut ? { waitMs: ms } : undefined);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  function endPreflightFailure(
    out: Extract<PreflightOut, { ok: false }>,
    ctx: FinishCallCommon,
  ): Promise<MC.ModelSpendReport | undefined> {
    if (out.cancelled) {
      return finishCall({ ...ctx, proofs, ending: 'any: caller cancels', phase: 'prove' });
    }
    return finishCall({
      ...ctx,
      proofs,
      ending: out.ending,
      detail: out.detail,
      nums: out.nums,
    });
  }

  async function executeHttpPlan<J extends MC.ModelJob>(
    job: J,
    spec: MC.ModelSpec,
    plan: codecs.HttpJobPlan<J>,
    ep: Endpoint,
    started: number,
    callOptions?: MC.ModelCallOptions,
  ): Promise<MC.ModelRunResult<J>> {
    const signal = callOptions?.signal;
    const key = specKey(spec);
    const values: unknown[] = [];
    let totalSpend: MC.ModelSpendReport | undefined;

    for (const step of plan.steps) {
      const estimate = estimateStepSpend(spec, billed, spendBucket, step);
      let reservation: SpendReservation | null = null;
      let stepEnded = false;
      let requestLeft = false;
      const base = {
        job,
        spec,
        signal,
        proofs,
        proofKey: key,
        spendGate,
        estimate,
        billed,
        spendBucket,
        audioSeconds: step.audioSeconds,
        imageCount: step.imageCount,
      };
      const consume = () => {
        stepEnded = true;
        const current = reservation;
        reservation = null;
        return { ...base, reservation: current, requestLeft, priorSpend: totalSpend };
      };
      const end = (
        ending: FixedEndingKey,
        extra?: {
          detail?: codecs.ModelErrorDetail;
          nums?: codecs.ModelErrorNumbers;
          usage?: codecs.TokenUsage;
        },
      ) => finishCall({ ...consume(), ending, ...extra });
      const cancel = (atPhase: CallPhase, usage?: codecs.TokenUsage) =>
        finishCall({ ...consume(), ending: 'any: caller cancels', phase: atPhase, usage });
      const fault = (atPhase: CallPhase, usage?: codecs.TokenUsage) =>
        finishCall({ ...consume(), ending: 'any: unexpected fault', phase: atPhase, usage });
      const endBodyErr = async (err: unknown, usage?: codecs.TokenUsage): Promise<never> => {
        const c = classifyBodyErr(err, signal);
        if (c.kind === 'cancelled') await cancel('body', usage);
        else if (c.kind === 'unexpected') throw err;
        else {
          const nums =
            c.ending === 'body: undecodable success' && step.undecidedIndices?.length
              ? { ...c.nums, indices: step.undecidedIndices }
              : c.nums;
          await end(c.ending, { detail: c.detail, nums, usage });
        }
        throw err;
      };

      // Phase 0: check
      if (signal?.aborted) await cancel('check');
      if (billed && !spending) await end('check: request refused');

      const url = ep.pathPrefix
        ? `${ep.pathPrefix}${step.path}`
        : `${ep.baseUrl.replace(/\/+$/, '')}${step.path}`;
      const headers: Record<string, string> = ep.apiKey
        ? { Authorization: `Bearer ${ep.apiKey}` }
        : {};
      if (adapter.descriptor.providerId === 'server') {
        // Avoid reusing stale keep-alive sockets across loopback SSH tunnels (ECONNRESET on idle peer close).
        headers.Connection = 'close';
      }
      let body: string | FormData;
      if (step.payload.kind === 'json') {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(step.payload.body);
      } else {
        body = buildAudioForm(step.payload.modelId, step.payload.wavBytes);
      }

      const reqAc = new AbortController();
      const onAbort = () => reqAc.abort();
      const firstMs = limits.MODEL_FIRST_BYTE_STALL_MS;
      const streamMs = limits.MODEL_STREAM_STALL_MS;
      let firstTimedOut = false;
      let firstTimer: ReturnType<typeof setTimeout> | undefined;
      let startedMs = 0;
      let phase: CallPhase = 'prove';
      let stepUsage: codecs.TokenUsage | undefined;

      // Phase 1: admit
      if (billed) {
        const adm = await spendGate.admit({
          bucket: spendBucket,
          ledger: spending!,
          estimateMicrousd: estimate.cost_microusd,
          signal,
        });
        if (adm.ok) reservation = adm.reservation;
        else if (adm.ending === 'any: caller cancels') await cancel('admit');
        else await end(adm.ending, { nums: adm.nums });
      }

      try {
        signal?.addEventListener('abort', onAbort, { once: true });
        // Phase 2 (prove) and Phase 3 (leave): proof age read synchronously right before fetch.
        let fetchP: Promise<Response>;
        let refreshed = false;
        let proved = false;
        while (true) {
          if (!isProofFresh(spec)) {
            phase = 'prove';
            proved = true;
            const out = await runPreflight(spec, signal);
            if (!out.ok) await endPreflightFailure(out, consume());
          }
          phase = proved ? 'prove' : 'leave';
          if (signal?.aborted) await cancel(phase);
          phase = 'leave';
          if (!isProofFresh(spec)) {
            if (
              CALL_ENDINGS['leave: aged proof is refreshed'].result === 'retry_prove' &&
              !refreshed
            ) {
              refreshed = true;
              continue;
            }
            await end('prove: trust mismatch');
          }
          startedMs = Date.now();
          firstTimer = setTimeout(() => {
            firstTimedOut = true;
            reqAc.abort();
          }, firstMs);
          unrefTimer(firstTimer);
          fetchP = ep.fetchFn(url, {
            method: 'POST',
            headers,
            body,
            signal: reqAc.signal,
            redirect: 'manual',
          });
          requestLeft = true;
          phase = 'headers';
          break;
        }

        // Phase 4: headers
        let res: Response;
        try {
          res = await raceAbort(fetchP, reqAc.signal);
        } catch (err) {
          clearTimeout(firstTimer);
          if (signal?.aborted) {
            await cancel('headers');
          } else if (firstTimedOut) {
            await end('headers: first byte stalls', { nums: { waitMs: firstMs } });
          } else {
            await end('headers: connection reset');
          }
          throw err;
        }
        clearTimeout(firstTimer);

        if (isRedirect(res)) {
          void res.body?.cancel().catch(() => undefined);
          await end('headers: redirect', { nums: { status: res.status } });
        }

        // Phase 5: body
        phase = 'body';
        const readBase: ReadBase = { startedMs, firstMs, streamMs, reqAc, signal };
        if (!res.ok) {
          let errBody = '';
          try {
            errBody = await readText(res, readBase);
          } catch (readErr) {
            await endBodyErr(readErr);
          }
          const isCreditsExhausted =
            res.status === 402 || /\binsufficient_(?:quota|credits|balance)\b/i.test(errBody);
          if (isCreditsExhausted) {
            await end('body: nonretryable HTTP error', {
              detail: 'provider_credits_exhausted',
              nums: {
                status: res.status,
                ...(adapter.descriptor.billingUrl
                  ? { billingUrl: adapter.descriptor.billingUrl }
                  : {}),
              },
            });
          }
          const retry = res.status === 408 || res.status === 429 || res.status >= 500;
          const ending: FixedEndingKey = retry
            ? 'body: retryable HTTP error'
            : 'body: nonretryable HTTP error';
          await end(ending, { nums: { status: res.status } });
        }

        let stepVal: unknown;
        try {
          if ((res.headers.get('content-type') ?? '').includes('text/event-stream') && res.body) {
            if (!step.parseSseEvent || !step.finalizeSse) {
              void res.body.cancel().catch(() => undefined);
              throw new codecs.CodecFailure('decode_failed');
            }
            const acc: codecs.StreamAccumulator = { text: '' };
            let buf = '';
            const handleSseLine = (raw: string): void => {
              const doc = codecs.decodeSseLine(raw);
              if (doc === undefined) return;
              stepUsage = codecs.extractUsageFromPayload(doc) ?? stepUsage;
              step.parseSseEvent!(doc, acc);
            };
            await readBody(res, {
              ...readBase,
              onProgress: callOptions?.onProgress,
              onChunk(txt) {
                buf += txt;
                const lines = buf.split('\n');
                buf = lines.pop() ?? '';
                for (const raw of lines) handleSseLine(raw);
              },
            });
            if (buf.trim().length > 0) handleSseLine(buf);
            stepVal = step.finalizeSse(acc);
          } else {
            const data: unknown = codecs.decodeJsonBody(await readText(res, readBase));
            stepUsage = codecs.extractUsageFromPayload(data) ?? stepUsage;
            stepVal = step.parseJson(data);
            callOptions?.onProgress?.();
          }
        } catch (bodyErr) {
          await endBodyErr(bodyErr, stepUsage);
        }

        // Phase 6: settle (and post-settle caller signal check per ruling 6)
        totalSpend = await end('body: decoded success', { usage: stepUsage });
        values.push(stepVal);
      } finally {
        clearTimeout(firstTimer);
        signal?.removeEventListener('abort', onAbort);
        if (!stepEnded || reservation !== null) {
          if (signal?.aborted) await cancel(phase, stepUsage);
          else await fault(phase, stepUsage);
        }
      }
    }

    let output: MC.ModelJobOutputMap[J];
    try {
      output = plan.assemble(values);
    } catch (err) {
      await finishCall({
        ending: 'any: unexpected fault',
        phase: 'settle',
        job,
        spec,
        signal,
        priorSpend: totalSpend,
      });
      throw err;
    }

    return makeResult(job, spec, output, started, totalSpend);
  }

  async function runLocal<J extends MC.ModelJob>(
    job: J,
    spec: MC.ModelSpec,
    input: MC.ModelJobInputMap[J],
    media: codecs.PreparedMedia,
    started: number,
    callOptions?: MC.ModelCallOptions,
  ): Promise<MC.ModelRunResult<J>> {
    const signal = callOptions?.signal;
    const localBase = { job, spec, signal, proofs, proofKey: specKey(spec) };
    const end = (ending: FixedEndingKey, detail?: codecs.ModelErrorDetail) =>
      finishCall({ ...localBase, ending, detail });

    if (!isProofFresh(spec)) {
      const out = await runPreflight(spec, signal);
      if (!out.ok) await endPreflightFailure(out, localBase);
    }
    const onFail = ({ runnerCause, detail, nums }: LocalRunnerFailure): Promise<never> =>
      finishLocalRunnerCause({ ...localBase, runnerCause, detail, nums });

    return await adapter.supervisor!.withRunner(
      spec,
      signal,
      async (handle) => {
        if (handle.kind === 'embed-stdio' && 'embed' in handle) {
          if (job !== 'embed') await end('check: request refused');
          const batches = await tryPreSend(job, spec, signal, () =>
            codecs.buildEmbedBatches(input as MC.EmbedJobInput, spec),
          );
          const vectors: MC.EmbedOutputItem[] = [];
          const stallMs = limits.HELPER_COMMAND_STALL_MS;
          for (const batch of batches) {
            if (signal?.aborted) {
              await finishCall({ ...localBase, ending: 'any: caller cancels', phase: 'body' });
            }
            if (!handle.isAlive()) await end('headers: connection reset');
            let stalled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const callAc = new AbortController();
            const onCallerAbort = (): void => callAc.abort(signal?.reason);
            signal?.addEventListener('abort', onCallerAbort, { once: true });
            const armStall = (): void => {
              if (timer !== undefined) clearTimeout(timer);
              if (stallMs > 0) {
                timer = setTimeout(() => {
                  stalled = true;
                  callAc.abort(new Error('embed_helper_stalled'));
                }, stallMs);
                unrefTimer(timer);
              }
            };
            const onProgress = (): void => {
              armStall();
              callOptions?.onProgress?.();
            };
            armStall();
            try {
              vectors.push(
                ...(await handle.embed({ items: batch }, callAc.signal, onProgress)).vectors,
              );
            } catch (err) {
              if (stalled) {
                await adapter.supervisor!.stop(spec).catch(() => undefined);
                await finishCall({
                  ...localBase,
                  ending: 'headers: first byte stalls',
                  nums: { waitMs: stallMs },
                });
              }
              throw err;
            } finally {
              if (timer !== undefined) clearTimeout(timer);
              signal?.removeEventListener('abort', onCallerAbort);
            }
          }
          await end('body: decoded success');
          return makeResult(job, spec, { vectors } as unknown as MC.ModelJobOutputMap[J], started, {
            bucket: 'local',
            cost_microusd: 0,
          });
        }
        if (handle.kind === 'llama-server' && 'baseUrl' in handle) {
          if (!isLoopback(handle.baseUrl)) await end('check: request refused');
          const plan = await tryPreSend(job, spec, signal, () =>
            codecs.buildOpenAIJobPlan(job, spec, input, limits, media),
          );
          const ep: Endpoint = {
            baseUrl: handle.baseUrl,
            apiKey: handle.apiKey,
            fetchFn: adapter.fetchImpl ?? fetch,
          };
          return await executeHttpPlan(job, spec, plan, ep, started, callOptions);
        }
        await end('check: request refused');
        throw new Error('Unreachable: unsupported runner');
      },
      onFail,
    );
  }

  return {
    providerId: adapter.descriptor.providerId,
    trustKind: adapter.descriptor.trustKind,
    trustLabel: adapter.descriptor.trustLabel,
    supportedJobs: adapter.descriptor.supportedJobs,
    [META_SYM]: {
      configured: adapter.configured,
      unconfiguredReason: adapter.unconfiguredReason,
      hasLedger: spending !== undefined,
    },
    [BIND_SYM]: (nextBinding) => createTransportProvider(adapter, nextBinding),
    async isAvailable(spec, signal) {
      const out = await runPreflight(spec, signal);
      if (out.ok) {
        return {
          available: true,
          ...(out.resolvedModelId ? { resolved_model_id: out.resolvedModelId } : {}),
        };
      }
      const job = adapter.descriptor.supportedJobs[0] ?? 'answer';
      try {
        await endPreflightFailure(out, { job, spec, signal, proofKey: specKey(spec) });
      } catch (err) {
        if (safeInstanceOf(err, ModelCallError)) {
          if (err.kind === 'cancelled') throw err;
          return { available: false, reason: err.message };
        }
      }
      return { available: false, reason: 'Unavailable' };
    },
    async run(job, spec, input, callOptions) {
      const signal = callOptions?.signal;
      if (signal?.aborted) {
        await finishCall({ ending: 'any: caller cancels', phase: 'check', job, spec, signal });
      }
      const started = Date.now();
      const media = await tryPreSend(job, spec, signal, () =>
        codecs.prepareMedia(job, spec, input, limits),
      );
      if (adapter.supervisor) return await runLocal(job, spec, input, media, started, callOptions);
      const plan = await tryPreSend(
        job,
        spec,
        signal,
        () =>
          adapter.customHttpPlan?.(job, spec, input, limits, media) ??
          codecs.buildOpenAIJobPlan(job, spec, input, limits, media, adapter.extraChatBody),
      );
      const ep: Endpoint = {
        baseUrl: adapter.baseUrl ?? '',
        apiKey: adapter.apiKey,
        fetchFn:
          adapter.preflight.kind === 'attested'
            ? adapter.preflight.getClient().fetch
            : (adapter.fetchImpl ?? fetch),
        pathPrefix: adapter.pathPrefix,
      };
      return await executeHttpPlan(job, spec, plan, ep, started, callOptions);
    },
  } as TransportProvider;
}

export const bindProviderRuntime = (p: MC.ModelProvider, b: BillingBinding): MC.ModelProvider => {
  const c = p as Partial<TransportProvider>;
  return typeof c[BIND_SYM] === 'function' ? c[BIND_SYM](b) : p;
};

export const getProviderUnconfiguredReason = (p: MC.ModelProvider): string | null => {
  const m = (p as Partial<TransportProvider>)[META_SYM];
  return !m || m.configured
    ? null
    : (m.unconfiguredReason ?? `Provider "${p.providerId}" is not configured`);
};

export const providerHasLedger = (p: MC.ModelProvider): boolean =>
  (p as Partial<TransportProvider>)[META_SYM]?.hasLedger === true;
