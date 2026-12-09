// Single request sender for @olympus/models (L3 Fourth step: one table of endings, single usage source).
// Sole file in src/ that sends network requests, runs preflight/trust checks,
// arms stall timers, or builds media bodies. All call endings go through endings.ts.

import { isModelCallError } from '@olympus/memory-core';
import type * as MC from '@olympus/memory-core';
import * as codecs from '../codecs.ts';
import { unrefTimer, type LocalRunnerFailure } from '../local-runner/process.ts';
import {
  CALL_ENDINGS,
  createProofStore,
  finishCall,
  finishLocalRunnerCause,
  type CallPhase,
  type FixedEndingKey,
} from './endings.ts';
import {
  createSpendGate,
  estimateStepSpend,
  type SpendGate,
  type SpendReservation,
} from './spend-gate.ts';
import {
  BodyErr,
  classifyBodyErr,
  errMsg,
  isLoopback,
  isRedirect,
  raceAbort,
  specKey,
  stallMsg,
} from './transport-helpers.ts';
import type { BillingBinding, ProviderAdapter, TrustCheckFailure } from './types.ts';

const BIND_SYM = Symbol('olympus.models.bindRuntime');
const META_SYM = Symbol('olympus.models.providerMeta');

interface TransportProvider extends MC.ModelProvider {
  readonly [META_SYM]: {
    billed: boolean;
    configured: boolean;
    unconfiguredReason?: string;
    hasLedger: boolean;
  };
  readonly [BIND_SYM]: (binding: BillingBinding) => MC.ModelProvider;
}

type PreflightOut =
  | { ok: true; verifiedTrustKind: MC.ModelTrustKind }
  | { ok: false; cancelled: true; message: string; cause?: unknown }
  | { ok: false; cancelled?: false; ending: FixedEndingKey; message: string; cause?: unknown };

interface Endpoint {
  baseUrl: string;
  apiKey?: string;
  fetchFn: typeof fetch;
  pathPrefix?: string;
}

interface ReadBase {
  job: MC.ModelJob;
  spec: MC.ModelSpec;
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
      if (opts.signal?.aborted) throw new BodyErr('cancelled', 'Cancelled', opts.signal.reason);
      const waitMs = gotFirst
        ? opts.streamMs
        : Math.max(0, opts.firstMs - (Date.now() - opts.startedMs));
      const msg = stallMsg(!gotFirst, opts.job, opts.spec, gotFirst ? opts.streamMs : opts.firstMs);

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
        if (!gotFirst && waitMs === 0) return fail(new BodyErr('stall', msg));
        timer = setTimeout(() => fail(new BodyErr('stall', msg)), waitMs);
        unrefTimer(timer);
        onAbort = () => fail(new BodyErr('cancelled', 'Cancelled', opts.signal?.reason));
        opts.signal?.addEventListener('abort', onAbort, { once: true });
      });

      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        const readP = reader.read();
        readP.catch(() => undefined);
        chunk = await Promise.race([readP, guard]);
        if (guardErr) throw guardErr;
      } catch (err) {
        if (opts.signal?.aborted) throw new BodyErr('cancelled', 'Cancelled', opts.signal.reason);
        if (guardErr) throw guardErr;
        if (err instanceof BodyErr || codecs.isCodecFailure(err)) throw err;
        throw new BodyErr('reset', `Stream: ${errMsg(err)}`, err);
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
        opts.reqAc.abort(opts.signal.reason);
        await reader.cancel(opts.signal.reason).catch(() => undefined);
        throw new BodyErr('cancelled', 'Cancelled', opts.signal.reason);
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
  ): PreflightOut {
    if (verified !== spec.trust_kind) {
      const msg = `${spec.provider} verified "${verified}", not "${spec.trust_kind}"; nothing was sent`;
      return { ok: false, ending: 'prove: trust mismatch', message: msg };
    }
    proofs.setProof(specKey(spec), { verifiedTrustKind: verified, verifiedAtMs: atMs });
    return { ok: true, verifiedTrustKind: verified };
  }

  async function runPreflight(spec: MC.ModelSpec, signal?: AbortSignal): Promise<PreflightOut> {
    const bad = (ending: FixedEndingKey, message: string, cause?: unknown): PreflightOut => ({
      ok: false,
      ending,
      message,
      cause,
    });
    const aborted = (cause?: unknown): PreflightOut => ({
      ok: false,
      cancelled: true,
      message: 'Cancelled',
      cause,
    });
    if (signal?.aborted) return aborted(signal.reason);
    if (!adapter.configured) {
      const m =
        adapter.unconfiguredReason ?? `Provider "${adapter.descriptor.providerId}" not configured`;
      return bad('prove: no response headers', m);
    }
    const plan = adapter.preflight;
    if (plan.kind === 'local') {
      const chk = plan.check(spec);
      return chk.available
        ? recordVerifiedProof(spec, 'local', now())
        : bad('prove: no response headers', chk.reason ?? 'Local runner unavailable');
    }

    const ms = limits.MODEL_CONNECT_TIMEOUT_MS;
    const ac = new AbortController();
    let timedOut = false;
    let gotHeaders = false;
    const onAbort = () => ac.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`Preflight timed out after ${ms}ms`));
    }, ms);
    unrefTimer(timer);

    try {
      const checkedAt = now();
      if (plan.kind === 'attested') {
        await raceAbort(plan.getClient().ready(), ac.signal);
        return signal?.aborted
          ? aborted(signal.reason)
          : recordVerifiedProof(spec, 'sealed_hardware', checkedAt);
      }
      const url = `${(adapter.baseUrl ?? '').replace(/\/+$/, '')}${plan.path}`;
      const headers: Record<string, string> = adapter.apiKey
        ? { Authorization: `Bearer ${adapter.apiKey}` }
        : {};
      const res = await (adapter.fetchImpl ?? fetch)(url, {
        method: plan.method,
        headers,
        signal: ac.signal,
        redirect: 'manual',
      });
      gotHeaders = true;
      if (isRedirect(res)) {
        void res.body?.cancel().catch(() => undefined);
        const msg = `${spec.provider} preflight redirected (HTTP ${res.status}); nothing was sent`;
        return bad('prove: error status or redirect', msg);
      }
      const cancelBody = () => void res.body?.cancel(ac.signal.reason).catch(() => undefined);
      const text = await raceAbort(res.text(), ac.signal, cancelBody);
      if (signal?.aborted) return aborted(signal.reason);
      const trust = plan.verify(res.status, text, spec);
      return trust.ok
        ? recordVerifiedProof(spec, trust.verifiedTrustKind, checkedAt)
        : bad(TRUST_ENDING[trust.failure], trust.reason);
    } catch (err) {
      if (signal?.aborted) return aborted(signal.reason);
      if (gotHeaders) {
        const msg = timedOut
          ? `${spec.provider} preflight body timed out after ${ms}ms`
          : `${spec.provider} preflight body failed: ${errMsg(err, adapter.apiKey)}`;
        return bad('prove: body cut, silent or unreadable', msg, err);
      }
      if (plan.kind === 'attested' && plan.isTrustFailure(err)) {
        const msg = errMsg(new Error(plan.formatTrustFailure(err)), adapter.apiKey);
        return bad('prove: trust mismatch', msg, err);
      }
      const msg = timedOut
        ? `${spec.provider} preflight timed out after ${ms}ms`
        : `${spec.provider} unreachable: ${errMsg(err, adapter.apiKey)}`;
      return bad('prove: no response headers', msg, err);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  function endPreflightFailure(
    out: Extract<PreflightOut, { ok: false }>,
    ctx: {
      job: MC.ModelJob;
      spec: MC.ModelSpec;
      signal?: AbortSignal;
      proofKey: string;
      reservation?: SpendReservation | null;
      spendGate?: SpendGate;
      priorSpend?: MC.ModelSpendReport;
    },
  ): Promise<MC.ModelSpendReport | undefined> {
    if (out.cancelled) {
      return finishCall({
        ...ctx,
        proofs,
        ending: 'any: caller cancels',
        phase: 'prove',
        cause: out.cause,
      });
    }
    return finishCall({
      ...ctx,
      proofs,
      ending: out.ending,
      message: out.message,
      cause: out.cause,
    });
  }

  async function failPreSend(
    job: MC.ModelJob,
    spec: MC.ModelSpec,
    err: unknown,
    signal?: AbortSignal,
  ): Promise<never> {
    const base = { job, spec, signal, message: errMsg(err), cause: err };
    if (signal?.aborted) {
      await finishCall({
        ...base,
        ending: 'any: caller cancels',
        phase: 'check',
        cause: signal.reason,
      });
    } else if (codecs.isCodecFailure(err)) {
      await finishCall({ ...base, ending: 'check: request refused' });
    } else {
      await finishCall({ ...base, ending: 'any: unexpected fault', phase: 'check' });
    }
    throw err;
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
        return { ...base, reservation: current, priorSpend: totalSpend };
      };
      const end = (
        ending: FixedEndingKey,
        message?: string,
        extra?: { cause?: unknown; usage?: codecs.TokenUsage },
      ) => finishCall({ ...consume(), ending, message, ...extra });
      const cancel = (atPhase: CallPhase, cause?: unknown, usage?: codecs.TokenUsage) =>
        finishCall({ ...consume(), ending: 'any: caller cancels', phase: atPhase, cause, usage });
      const fault = (atPhase: CallPhase, err: unknown, usage?: codecs.TokenUsage) =>
        finishCall({
          ...consume(),
          ending: 'any: unexpected fault',
          phase: atPhase,
          message: errMsg(err, ep.apiKey),
          cause: err,
          usage,
        });
      const endBodyErr = async (err: unknown, usage?: codecs.TokenUsage): Promise<never> => {
        const c = classifyBodyErr(err, signal, ep.apiKey);
        if (c.kind === 'cancelled') await cancel('body', c.cause, usage);
        else if (c.kind === 'unexpected') throw err;
        else await end(c.ending, c.message, { cause: c.cause, usage });
        throw err;
      };

      // Phase 0: check
      if (signal?.aborted) await cancel('check', signal.reason);
      if (billed && !spending) {
        await end(
          'check: request refused',
          `ModelSpendLedger is required for billed provider "${spec.provider}"`,
        );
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
        body = buildAudioForm(step.payload.modelId, step.payload.wavBytes);
      }

      const reqAc = new AbortController();
      const onAbort = () => reqAc.abort(signal?.reason);
      const firstMs = limits.MODEL_FIRST_BYTE_STALL_MS;
      const streamMs = limits.MODEL_STREAM_STALL_MS;
      let firstTimedOut = false;
      let firstTimer: ReturnType<typeof setTimeout> | undefined;
      let startedMs = 0;
      let phase: CallPhase = 'prove';
      let stepUsage: codecs.TokenUsage | undefined;
      let caught: unknown;

      // Phase 1: admit
      if (billed) {
        const adm = await spendGate.admit({
          bucket: spendBucket,
          ledger: spending!,
          estimateMicrousd: estimate.cost_microusd,
          signal,
        });
        if (!adm.ok) {
          if (adm.ending === 'any: caller cancels') {
            await cancel('admit', adm.cause);
          } else {
            await end(adm.ending, adm.message, { cause: adm.cause });
          }
        } else {
          reservation = adm.reservation;
        }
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
          if (signal?.aborted) await cancel(phase, signal.reason);
          phase = 'leave';
          if (!isProofFresh(spec)) {
            if (
              CALL_ENDINGS['leave: aged proof is refreshed'].result === 'retry_prove' &&
              !refreshed
            ) {
              refreshed = true;
              continue;
            }
            const msg = `Trust proof expired before send (${spec.provider}/${spec.short_name}); nothing was sent`;
            await end('prove: trust mismatch', msg);
          }
          startedMs = Date.now();
          firstTimer = setTimeout(() => {
            firstTimedOut = true;
            reqAc.abort(new Error(`First-byte stall after ${firstMs}ms`));
          }, firstMs);
          unrefTimer(firstTimer);
          phase = 'headers';
          fetchP = ep.fetchFn(url, {
            method: 'POST',
            headers,
            body,
            signal: reqAc.signal,
            redirect: 'manual',
          });
          break;
        }

        // Phase 4: headers
        let res: Response;
        try {
          res = await raceAbort(fetchP, reqAc.signal);
        } catch (err) {
          clearTimeout(firstTimer);
          if (signal?.aborted) {
            await cancel('headers', signal.reason);
          } else {
            const ending: FixedEndingKey = firstTimedOut
              ? 'headers: first byte stalls'
              : 'headers: connection reset';
            const msg = firstTimedOut
              ? stallMsg(true, job, spec, firstMs)
              : `${spec.provider} dropped: ${errMsg(err, ep.apiKey)}`;
            await end(ending, msg, { cause: err });
          }
          throw err;
        }
        clearTimeout(firstTimer);

        if (isRedirect(res)) {
          void res.body?.cancel().catch(() => undefined);
          await end(
            'headers: redirect',
            `${spec.provider} redirected content request (HTTP ${res.status})`,
          );
        }

        // Phase 5: body
        phase = 'body';
        const readBase: ReadBase = { job, spec, startedMs, firstMs, streamMs, reqAc, signal };
        if (!res.ok) {
          let errBody = '';
          try {
            errBody = await readText(res, readBase);
          } catch (readErr) {
            await endBodyErr(readErr);
          }
          const detail = errMsg(new Error(errBody.trim()), ep.apiKey);
          const retry = res.status === 408 || res.status === 429 || res.status >= 500;
          const ending: FixedEndingKey = retry
            ? 'body: retryable HTTP error'
            : 'body: nonretryable HTTP error';
          await end(ending, `${spec.provider} HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
        }

        let stepVal: unknown;
        try {
          let parsed: codecs.StepParseResult;
          if ((res.headers.get('content-type') ?? '').includes('text/event-stream') && res.body) {
            if (!step.parseSseEvent || !step.finalizeSse) {
              void res.body.cancel().catch(() => undefined);
              throw new SyntaxError(`${spec.short_name}: unexpected stream`);
            }
            const acc: codecs.StreamAccumulator = { text: '' };
            let buf = '';
            const handleSseLine = (raw: string): void => {
              const doc = codecs.decodeSseLine(raw);
              if (doc === undefined) return;
              const u = codecs.extractUsageFromPayload(doc);
              if (u) stepUsage = u;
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
            parsed = step.finalizeSse(acc);
          } else {
            const data: unknown = JSON.parse(await readText(res, readBase));
            const u = codecs.extractUsageFromPayload(data);
            if (u) stepUsage = u;
            parsed = step.parseJson(data);
            callOptions?.onProgress?.();
          }
          stepVal = parsed.value;
        } catch (bodyErr) {
          await endBodyErr(bodyErr, stepUsage);
        }

        // Phase 6: settle (and post-settle caller signal check per ruling 6)
        totalSpend = await end('body: decoded success', undefined, { usage: stepUsage });
        values.push(stepVal);
      } catch (err) {
        caught = err;
        throw err;
      } finally {
        clearTimeout(firstTimer);
        signal?.removeEventListener('abort', onAbort);
        if (!stepEnded || reservation !== null) {
          if (signal?.aborted) {
            await cancel(phase, signal.reason, stepUsage);
          } else {
            await fault(phase, caught ?? new Error('Step exited without settling'), stepUsage);
          }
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
        message: errMsg(err, ep.apiKey),
        cause: err,
        priorSpend: totalSpend,
      });
      throw err;
    }

    return {
      job,
      output,
      model_short_name: spec.short_name,
      provider: adapter.descriptor.providerId,
      latency_ms: Date.now() - started,
      spend: totalSpend ?? { bucket: spendBucket, cost_microusd: 0 },
    };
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
    const key = specKey(spec);
    const end = (ending: FixedEndingKey, message?: string, cause?: unknown) =>
      finishCall({ ending, job, spec, signal, proofs, proofKey: key, message, cause });

    if (!isProofFresh(spec)) {
      const out = await runPreflight(spec, signal);
      if (!out.ok) await endPreflightFailure(out, { job, spec, signal, proofKey: key });
    }
    const onFail = (f: LocalRunnerFailure): Promise<never> =>
      finishLocalRunnerCause({ ...f, spec, job, signal, proofs, proofKey: key });

    return await adapter.supervisor!.withRunner(
      spec,
      signal,
      async (handle) => {
        if (handle.kind === 'embed-stdio' && 'embed' in handle) {
          if (job !== 'embed')
            await end('check: request refused', 'embed-stdio only supports embed');
          let batches: readonly (readonly MC.EmbedJobInput['items'][number][])[];
          try {
            batches = codecs.buildEmbedBatches(input as MC.EmbedJobInput, spec);
          } catch (err) {
            return await failPreSend(job, spec, err, signal);
          }
          const vectors: MC.EmbedOutputItem[] = [];
          for (const batch of batches) {
            if (signal?.aborted) {
              await finishCall({
                ending: 'any: caller cancels',
                phase: 'body',
                job,
                spec,
                signal,
                proofs,
                proofKey: key,
                cause: signal.reason,
              });
            }
            if (!handle.isAlive())
              await end('headers: connection reset', 'Local embed runner exited');
            vectors.push(
              ...(await handle.embed({ items: batch }, signal, callOptions?.onProgress)).vectors,
            );
          }
          await end('body: decoded success');
          return {
            job,
            output: { vectors } as unknown as MC.ModelJobOutputMap[J],
            model_short_name: spec.short_name,
            provider: adapter.descriptor.providerId,
            latency_ms: Date.now() - started,
            spend: { bucket: 'local', cost_microusd: 0 },
          };
        }
        if (handle.kind === 'llama-server' && 'baseUrl' in handle) {
          if (!isLoopback(handle.baseUrl))
            await end('check: request refused', 'Local runner not on loopback');
          let plan: codecs.HttpJobPlan<J>;
          try {
            plan = codecs.buildOpenAIJobPlan(job, spec, input, limits, media);
          } catch (err) {
            return await failPreSend(job, spec, err, signal);
          }
          const ep: Endpoint = {
            baseUrl: handle.baseUrl,
            apiKey: handle.apiKey,
            fetchFn: adapter.fetchImpl ?? fetch,
          };
          return await executeHttpPlan(job, spec, plan, ep, started, callOptions);
        }
        await end('check: request refused', `Unsupported runner "${handle.kind}"`);
        throw new Error(`Unsupported runner "${handle.kind}"`);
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
      billed,
      configured: adapter.configured,
      ...(adapter.unconfiguredReason ? { unconfiguredReason: adapter.unconfiguredReason } : {}),
      hasLedger: spending !== undefined,
    },
    [BIND_SYM]: (nextBinding) => createTransportProvider(adapter, nextBinding),
    async isAvailable(spec, signal) {
      const out = await runPreflight(spec, signal);
      if (out.ok) return { available: true };
      const job = adapter.descriptor.supportedJobs[0] ?? 'answer';
      try {
        await endPreflightFailure(out, { job, spec, signal, proofKey: specKey(spec) });
      } catch (err) {
        if (isModelCallError(err) && err.kind === 'cancelled') throw err;
      }
      return { available: false, reason: out.message };
    },
    async run(job, spec, input, callOptions) {
      const signal = callOptions?.signal;
      if (signal?.aborted) {
        await finishCall({
          ending: 'any: caller cancels',
          phase: 'check',
          job,
          spec,
          signal,
          cause: signal.reason,
        });
      }
      const started = Date.now();
      let media: codecs.PreparedMedia;
      try {
        media = await codecs.prepareMedia(job, spec, input, limits);
      } catch (err) {
        return await failPreSend(job, spec, err, signal);
      }
      if (adapter.supervisor) return await runLocal(job, spec, input, media, started, callOptions);
      let plan: codecs.HttpJobPlan<typeof job>;
      try {
        plan =
          adapter.customHttpPlan?.(job, spec, input, limits, media) ??
          codecs.buildOpenAIJobPlan(job, spec, input, limits, media, adapter.extraChatBody);
      } catch (err) {
        return await failPreSend(job, spec, err, signal);
      }
      const fetchFn =
        adapter.preflight.kind === 'attested'
          ? adapter.preflight.getClient().fetch
          : (adapter.fetchImpl ?? fetch);
      const ep: Endpoint = {
        baseUrl: adapter.baseUrl ?? '',
        apiKey: adapter.apiKey,
        fetchFn,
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
