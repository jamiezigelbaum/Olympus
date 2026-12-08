// Tinfoil adapter: default secure provider using official SecureClient (EHBP + enclave attestation).

import { AttestationError, SecureClient, TinfoilError } from 'tinfoil';
import {
  DEFAULT_LIMITS, LEVEL_PRIVATE, LEVEL_SECURE, isModelCallError,
  type Limits, type ModelAvailability, type ModelCallOptions, type ModelJob, type ModelJobInputMap,
  type ModelProvider, type ModelRunResult, type ModelSpec, type SortJobInput, type SortVerdict,
} from '@olympus/memory-core';
import {
  assertMaxInputChars, cancelledError, classifyHttpError, classifyTransportError,
  computeCallSpend, modelError, parseJsonResponse, runOpenAICompatJob, wrapAdapterError,
} from './shared.ts';

export interface TinfoilAttestedClient { ready(): Promise<void>; readonly fetch: typeof fetch; }
export interface TinfoilProviderOptions {
  readonly apiKey?: string; readonly userCacheSecret?: string; readonly limits?: Limits;
  readonly clientFactory?: (config: { readonly transport: 'ehbp'; readonly userCacheSecret?: string }) => TinfoilAttestedClient;
}

const TINFOIL_JOBS: readonly ModelJob[] = ['answer', 'sort', 'see', 'transcribe'];
const TINFOIL_ORIGIN = 'https://tinfoil.invalid';
const redactKey = (text: string, key: string): string => text.split(key).join('[redacted]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');

async function waitAttestedReady(client: TinfoilAttestedClient, timeoutMs: number, spec: ModelSpec, apiKey: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw cancelledError(spec, signal.reason);
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      client.ready(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(modelError('unavailable', spec, true, `Tinfoil enclave connect/attestation timed out after ${timeoutMs}ms`)), timeoutMs);
        if (typeof timer === 'object' && 'unref' in timer) timer.unref();
        onAbort = () => reject(cancelledError(spec, signal?.reason));
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } catch (err) {
    if (signal?.aborted) throw cancelledError(spec, signal.reason);
    if (isModelCallError(err)) throw err;
    const msg = redactKey(err instanceof Error ? err.message : String(err), apiKey);
    if (err instanceof AttestationError || err instanceof TinfoilError || /attest|enclave|verif|signature|measurement/i.test(msg)) {
      throw modelError('provider_error', spec, false, `Tinfoil sealed-hardware attestation check failed; refusing to send: ${msg}`, err);
    }
    throw classifyTransportError(err, spec, signal);
  } finally { if (timer !== undefined) clearTimeout(timer); if (onAbort) signal?.removeEventListener('abort', onAbort); }
}

async function runDecisionSort(client: TinfoilAttestedClient, apiKey: string, spec: ModelSpec, input: SortJobInput, options?: ModelCallOptions): Promise<ModelRunResult<'sort'>> {
  const started = Date.now(), verdicts: SortVerdict[] = [], seen = new Set<string>();
  let totalInputTokens = 0, hasUsage = false, totalInputChars = 0;
  for (const item of input.items) {
    if (options?.signal?.aborted) throw cancelledError(spec, options.signal.reason);
    const key = `${item.item_id}\0${item.window_index}`;
    if (seen.has(key)) throw modelError('bad_output', spec, false, `Duplicate item/window (${item.item_id}, ${item.window_index}) in sort request`);
    seen.add(key);
    const bodyText = [item.title, item.metadata_summary, item.text].filter(Boolean).join('\n');
    assertMaxInputChars([bodyText], spec);
    totalInputChars += input.policy_prompt.length + bodyText.length;
    let res: Response;
    try {
      res = await client.fetch('/v1/decisions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, signal: options?.signal, redirect: 'error',
        body: JSON.stringify({ model: spec.provider_model_id, input: bodyText, questions: [{ type: 'choice', name: 'level', instructions: input.policy_prompt, choices: [{ value: 'Private' }, { value: 'Secure' }] }] }),
      });
    } catch (err) {
      if (options?.signal?.aborted) throw cancelledError(spec, options.signal.reason);
      if (err instanceof AttestationError || err instanceof TinfoilError) throw modelError('provider_error', spec, false, `Tinfoil attested request refused: ${redactKey(err.message, apiKey)}`, err);
      throw classifyTransportError(err, spec, options?.signal);
    }
    if (!res.ok) throw classifyHttpError(res.status, spec, (await res.text().catch(() => '')).trim() || undefined);
    const data = await parseJsonResponse<{ answers?: Array<{ probabilities?: Array<{ value?: string; probability?: number }> }>; usage?: { prompt_tokens?: number; input_tokens?: number } }>(res, spec, options?.signal);
    const probs = data.answers?.[0]?.probabilities;
    const pPriv = Array.isArray(probs) ? probs.find((p) => p.value === 'Private')?.probability : undefined;
    const pSec = Array.isArray(probs) ? probs.find((p) => p.value === 'Secure')?.probability : undefined;
    if (typeof pPriv !== 'number' || !Number.isFinite(pPriv) || typeof pSec !== 'number' || !Number.isFinite(pSec)) {
      throw modelError('bad_output', spec, false, `Tinfoil (${spec.short_name}) decision response missing Private/Secure probabilities for "${item.item_id}"`);
    }
    const uIn = data.usage?.prompt_tokens ?? data.usage?.input_tokens;
    if (typeof uIn === 'number' && Number.isFinite(uIn)) { totalInputTokens += uIn; hasUsage = true; }
    const isPrivate = pPriv > pSec;
    verdicts.push({ item_id: item.item_id, window_index: item.window_index, level: isPrivate ? LEVEL_PRIVATE : LEVEL_SECURE, reason: isPrivate ? 'Decision favored Private' : 'Decision held Secure' });
    options?.onProgress?.();
  }
  return {
    job: 'sort', output: { verdicts }, model_short_name: spec.short_name, provider: 'tinfoil', latency_ms: Date.now() - started,
    spend: computeCallSpend(spec, 'providers', { ...(hasUsage ? { inputTokens: totalInputTokens, outputTokens: 0 } : { fallbackInputChars: totalInputChars || 1 }) }),
  };
}

export function createTinfoilProvider(options: TinfoilProviderOptions = {}): ModelProvider {
  const limits = options.limits ?? DEFAULT_LIMITS, apiKey = options.apiKey?.trim() ?? '';
  let client: TinfoilAttestedClient | null = null;
  const getClient = (): TinfoilAttestedClient => (client ??= (options.clientFactory ?? ((cfg) => new SecureClient(cfg)))({ transport: 'ehbp', ...(options.userCacheSecret ? { userCacheSecret: options.userCacheSecret } : {}) }));

  return {
    providerId: 'tinfoil', trustKind: 'sealed_hardware', trustLabel: 'sealed hardware, checked by Olympus on each connection', supportedJobs: TINFOIL_JOBS,
    async isAvailable(spec: ModelSpec, signal?: AbortSignal): Promise<ModelAvailability> {
      if (signal?.aborted) throw cancelledError(spec, signal.reason);
      return apiKey ? { available: true } : { available: false, reason: 'No Tinfoil API key configured' };
    },
    async run<J extends ModelJob>(job: J, spec: ModelSpec, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      try {
        if (callOptions?.signal?.aborted) throw cancelledError(spec, callOptions.signal.reason);
        if (!apiKey) throw modelError('unavailable', spec, false, 'No Tinfoil API key configured');
        const attested = getClient();
        await waitAttestedReady(attested, limits.MODEL_CONNECT_TIMEOUT_MS, spec, apiKey, callOptions?.signal);
        if (job === 'sort' && spec.quirks?.tinfoil_endpoint === 'decisions') return (await runDecisionSort(attested, apiKey, spec, input as SortJobInput, callOptions)) as ModelRunResult<J>;
        const attestedFetch: typeof fetch = async (url, init) => {
          try { return await attested.fetch(new URL(String(url), TINFOIL_ORIGIN).pathname, { ...init, redirect: 'error' }); }
          catch (err) {
            if (init?.signal?.aborted) throw cancelledError(spec, init.signal.reason);
            if (err instanceof AttestationError || err instanceof TinfoilError) throw modelError('provider_error', spec, false, `Tinfoil attested request refused: ${redactKey(err.message, apiKey)}`, err);
            throw err;
          }
        };
        return await runOpenAICompatJob(job, spec, input, { providerId: 'tinfoil', baseUrl: `${TINFOIL_ORIGIN}/v1`, apiKey, fetchImpl: attestedFetch, spendBucket: 'providers', limits }, callOptions);
      } catch (err) { throw wrapAdapterError(err, spec, callOptions?.signal); }
    },
  };
}
