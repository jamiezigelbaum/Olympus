// Tinfoil adapter: default secure provider using official SecureClient (EHBP + enclave attestation).

import { AttestationError, SecureClient, TinfoilError } from 'tinfoil';
import {
  DEFAULT_LIMITS, LEVEL_PRIVATE, LEVEL_SECURE, isModelCallError,
  type Limits, type ModelAvailability, type ModelCallOptions, type ModelJob, type ModelJobInputMap,
  type ModelProvider, type ModelRunResult, type ModelSpec, type SortJobInput, type SortVerdict,
} from '@olympus/memory-core';
import { assertMaxInputChars, cancelledError, classifyHttpError, computeTokenSpend, modelError, runOpenAICompatJob, wrapTransportError } from './shared.ts';

export interface TinfoilAttestedClient { ready(): Promise<void>; readonly fetch: typeof fetch; }
export interface TinfoilProviderOptions {
  readonly apiKey?: string; readonly userCacheSecret?: string; readonly limits?: Limits;
  readonly clientFactory?: (config: { readonly transport: 'ehbp'; readonly userCacheSecret?: string }) => TinfoilAttestedClient;
}

const TINFOIL_JOBS: readonly ModelJob[] = ['answer', 'sort', 'see', 'transcribe'];
const TINFOIL_ORIGIN = 'https://tinfoil.invalid';
const redactKey = (text: string, key: string): string => text.split(key).join('[redacted]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');

async function waitAttestedReady(client: TinfoilAttestedClient, timeoutMs: number, shortName: string, apiKey: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw cancelledError('tinfoil', shortName, signal.reason);
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      client.ready(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(modelError('stalled', 'tinfoil', shortName, true, `Tinfoil enclave attestation timed out after ${timeoutMs}ms`)), timeoutMs);
        if (typeof timer === 'object' && 'unref' in timer) timer.unref();
        onAbort = () => reject(cancelledError('tinfoil', shortName, signal?.reason));
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } catch (err) {
    if (isModelCallError(err)) throw err;
    const msg = redactKey(err instanceof Error ? err.message : String(err), apiKey);
    if (err instanceof AttestationError || err instanceof TinfoilError || /attest|enclave|verif|signature|measurement/i.test(msg)) {
      throw modelError('provider_error', 'tinfoil', shortName, false, `Tinfoil sealed-hardware attestation check failed; refusing to send: ${msg}`, err);
    }
    throw wrapTransportError(err, 'tinfoil', shortName, signal);
  } finally { if (timer !== undefined) clearTimeout(timer); if (onAbort) signal?.removeEventListener('abort', onAbort); }
}

async function runDecisionSort(client: TinfoilAttestedClient, apiKey: string, spec: ModelSpec, input: SortJobInput, options?: ModelCallOptions): Promise<ModelRunResult<'sort'>> {
  const started = Date.now(), verdicts: SortVerdict[] = [];
  for (const item of input.items) {
    if (options?.signal?.aborted) throw cancelledError('tinfoil', spec.short_name, options.signal.reason);
    const bodyText = [item.title, item.metadata_summary, item.text].filter(Boolean).join('\n');
    assertMaxInputChars([bodyText], spec, 'tinfoil');
    let res: Response;
    try {
      res = await client.fetch('/v1/decisions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, signal: options?.signal, redirect: 'error',
        body: JSON.stringify({
          model: spec.provider_model_id, input: bodyText,
          questions: [{ type: 'choice', name: 'level', instructions: input.policy_prompt, choices: [{ value: 'Private' }, { value: 'Secure' }] }],
        }),
      });
    } catch (err) { throw wrapTransportError(err, 'tinfoil', spec.short_name, options?.signal); }
    if (!res.ok) throw classifyHttpError(res.status, 'tinfoil', spec.short_name);
    options?.onProgress?.();
    const probs = ((await res.json()) as { answers?: Array<{ probabilities?: Array<{ value?: string; probability?: number }> }> }).answers?.[0]?.probabilities ?? [];
    const pPriv = probs.find((p) => p.value === 'Private')?.probability, pSec = probs.find((p) => p.value === 'Secure')?.probability;
    const isPrivate = typeof pPriv === 'number' && typeof pSec === 'number' && pPriv > pSec;
    verdicts.push({ item_id: item.item_id, window_index: item.window_index, level: isPrivate ? LEVEL_PRIVATE : LEVEL_SECURE, reason: isPrivate ? 'Decision favored Private' : 'Decision held Secure' });
  }
  return { job: 'sort', output: { verdicts }, model_short_name: spec.short_name, provider: 'tinfoil', latency_ms: Date.now() - started, spend: computeTokenSpend(spec, 'providers') };
}

export function createTinfoilProvider(options: TinfoilProviderOptions = {}): ModelProvider {
  const limits = options.limits ?? DEFAULT_LIMITS, apiKey = options.apiKey?.trim() ?? '';
  let client: TinfoilAttestedClient | null = null;
  const getClient = (): TinfoilAttestedClient => (client ??= (options.clientFactory ?? ((cfg) => new SecureClient(cfg)))({
    transport: 'ehbp', ...(options.userCacheSecret ? { userCacheSecret: options.userCacheSecret } : {}),
  }));

  return {
    providerId: 'tinfoil', trustKind: 'sealed_hardware', trustLabel: 'sealed hardware, checked by Olympus on each connection', supportedJobs: TINFOIL_JOBS,
    async isAvailable(): Promise<ModelAvailability> { return apiKey ? { available: true } : { available: false, reason: 'No Tinfoil API key configured' }; },
    async run<J extends ModelJob>(job: J, spec: ModelSpec, input: ModelJobInputMap[J], callOptions?: ModelCallOptions): Promise<ModelRunResult<J>> {
      if (callOptions?.signal?.aborted) throw cancelledError('tinfoil', spec.short_name, callOptions.signal.reason);
      if (!apiKey) throw modelError('unavailable', 'tinfoil', spec.short_name, false, 'No Tinfoil API key configured');
      const attested = getClient();
      await waitAttestedReady(attested, limits.MODEL_CONNECT_TIMEOUT_MS, spec.short_name, apiKey, callOptions?.signal);
      if (job === 'sort' && spec.quirks?.tinfoil_endpoint === 'decisions') {
        return (await runDecisionSort(attested, apiKey, spec, input as SortJobInput, callOptions)) as ModelRunResult<J>;
      }
      const attestedFetch: typeof fetch = async (url, init) => {
        try { return await attested.fetch(new URL(String(url), TINFOIL_ORIGIN).pathname, { ...init, redirect: 'error' }); }
        catch (err) {
          if (err instanceof AttestationError || err instanceof TinfoilError) {
            throw modelError('provider_error', 'tinfoil', spec.short_name, false, `Tinfoil attested request refused: ${redactKey(err.message, apiKey)}`, err);
          }
          throw err;
        }
      };
      return runOpenAICompatJob(job, spec, input, { providerId: 'tinfoil', baseUrl: `${TINFOIL_ORIGIN}/v1`, apiKey, fetchImpl: attestedFetch, spendBucket: 'providers', limits }, callOptions);
    },
  };
}
