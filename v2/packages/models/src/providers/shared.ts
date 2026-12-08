// Shared OpenAI-compatible HTTP/SSE helper for model providers.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  DEFAULT_LIMITS, LEVEL_PRIVATE, LEVEL_SECURE, ModelCallError, isModelCallError,
  type AnswerJobCitation, type AnswerJobInput, type EmbedJobInput, type EmbedOutputItem, type Limits,
  type ModelCallErrorKind, type ModelCallOptions, type ModelJob, type ModelJobInputMap, type ModelJobOutputMap,
  type ModelRunResult, type ModelSpec, type ModelSpendReport, type RerankJobInput, type RerankScore,
  type SeeJobInput, type SortJobInput, type SortJobOutput, type TranscribeJobInput, type TranscribeJobOutput,
} from '@olympus/memory-core';
import { readModelCapQuirk } from '../registry.ts';

export interface HttpTransport {
  readonly providerId: string; readonly baseUrl: string; readonly apiKey?: string;
  readonly fetchImpl: typeof fetch; readonly spendBucket: string; readonly limits?: Limits;
  readonly extraBody?: (spec: ModelSpec) => Readonly<Record<string, unknown>>;
}
interface TokenUsage { readonly inputTokens: number; readonly outputTokens: number; }

export const modelError = (kind: ModelCallErrorKind, provider: string, shortName: string, retryable: boolean, message: string, cause?: unknown): ModelCallError =>
  new ModelCallError(message, { kind, provider, model_short_name: shortName, retryable, cause });
export const cancelledError = (provider: string, shortName: string, cause?: unknown): ModelCallError =>
  modelError('cancelled', provider, shortName, false, `Model call cancelled (${provider}/${shortName})`, cause);

export function sliceBatches<T>(items: readonly T[], batchSize: number | undefined): readonly (readonly T[])[] {
  if (items.length === 0) return [];
  const size = batchSize && batchSize > 0 ? batchSize : items.length;
  if (items.length <= size) return [items];
  const out: (readonly T[])[] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function assertMaxInputChars(texts: readonly (string | undefined)[], spec: ModelSpec, provider: string): void {
  const cap = readModelCapQuirk(spec, 'max_input_chars');
  if (cap === undefined) return;
  for (const text of texts) {
    if (text !== undefined && text.length > cap) throw modelError('provider_error', provider, spec.short_name, false, `Input exceeds ${spec.short_name} max_input_chars quirk (${text.length} > ${cap} chars)`);
  }
}

export function computeTokenSpend(spec: ModelSpec, bucket: string, usage?: TokenUsage): ModelSpendReport {
  if (!usage || spec.trust_kind === 'local') return { bucket, cost_microusd: 0, ...(usage ? { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens } : {}) };
  const inRate = typeof spec.quirks?.pricing_microusd_per_1m_in === 'number' ? spec.quirks.pricing_microusd_per_1m_in : 0;
  const outRate = typeof spec.quirks?.pricing_microusd_per_1m_out === 'number' ? spec.quirks.pricing_microusd_per_1m_out : 0;
  return { bucket, cost_microusd: Math.round((usage.inputTokens * inRate + usage.outputTokens * outRate) / 1_000_000), input_tokens: usage.inputTokens, output_tokens: usage.outputTokens };
}

export function classifyHttpError(status: number, provider: string, shortName: string, detail?: string): ModelCallError {
  const unavail = status === 502 || status === 503 || status === 504;
  return modelError(unavail ? 'unavailable' : 'provider_error', provider, shortName, unavail || status === 429 || status >= 500, `${provider} (${shortName}) returned HTTP ${status}${detail ? `: ${detail}` : ''}`);
}

export function wrapTransportError(err: unknown, provider: string, shortName: string, signal?: AbortSignal): ModelCallError {
  if (isModelCallError(err)) return err;
  if (signal?.aborted) return isModelCallError(signal.reason) ? signal.reason : cancelledError(provider, shortName, signal.reason);
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string; cause?: { code?: string } } | null)?.code ?? (err as { cause?: { code?: string } } | null)?.cause?.code;
  const isNet = err instanceof TypeError || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ECONNRESET' || /fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(msg);
  return modelError(isNet ? 'unavailable' : 'provider_error', provider, shortName, isNet, `${provider} (${shortName}) request failed: ${msg}`, err);
}

async function readSseEvents(res: Response, onEvent: (payload: string) => void, onProgress?: () => void): Promise<void> {
  const reader = res.body!.getReader(), dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    onProgress?.();
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(line.indexOf(':') + 1).trim();
      if (payload && payload !== '[DONE]') onEvent(payload);
    }
  }
}

async function readChatResponse(res: Response, provider: string, shortName: string, options?: ModelCallOptions): Promise<{ readonly text: string; readonly usage?: TokenUsage }> {
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream') || !res.body) {
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    options?.onProgress?.();
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw modelError('bad_output', provider, shortName, false, `${provider} (${shortName}) chat completion missing message text`);
    return { text, ...(data.usage ? { usage: { inputTokens: data.usage.prompt_tokens ?? 0, outputTokens: data.usage.completion_tokens ?? 0 } } : {}) };
  }
  let text = '', usage: TokenUsage | undefined;
  await readSseEvents(res, (payload) => {
    const chunk = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    if (typeof chunk.choices?.[0]?.delta?.content === 'string') text += chunk.choices[0].delta.content;
    if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0 };
  }, options?.onProgress);
  return { text, ...(usage ? { usage } : {}) };
}

async function postJson(t: HttpTransport, path: string, body: Record<string, unknown>, spec: ModelSpec, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : {}) };
  let res: Response;
  try { res = await t.fetchImpl(`${t.baseUrl.replace(/\/+$/, '')}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal }); }
  catch (err) { throw wrapTransportError(err, t.providerId, spec.short_name, signal); }
  if (!res.ok) throw classifyHttpError(res.status, t.providerId, spec.short_name, (await res.text().catch(() => '')).trim() || undefined);
  return res;
}

function parseSortOutput(rawText: string, input: SortJobInput, provider: string, shortName: string): SortJobOutput {
  let parsed: unknown;
  try { parsed = JSON.parse(rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()); }
  catch (err) { throw modelError('bad_output', provider, shortName, false, `${provider} (${shortName}) returned non-JSON sort output`, err); }
  const list = Array.isArray((parsed as { verdicts?: unknown })?.verdicts) ? (parsed as { verdicts: unknown[] }).verdicts : Array.isArray(parsed) ? parsed : null;
  if (!list) throw modelError('bad_output', provider, shortName, false, `${provider} (${shortName}) sort output missing verdicts array`);
  return {
    verdicts: list.map((entry, idx) => {
      const rec = (entry ?? {}) as Record<string, unknown>, fb = input.items[idx];
      return {
        item_id: typeof rec.item_id === 'string' ? rec.item_id : (fb?.item_id ?? ''),
        window_index: typeof rec.window_index === 'number' ? rec.window_index : (fb?.window_index ?? 0),
        level: rec.level === LEVEL_PRIVATE || rec.level === 'Private' ? LEVEL_PRIVATE : LEVEL_SECURE,
        reason: typeof rec.reason === 'string' ? rec.reason : 'Unspecified',
      };
    }),
  };
}

function extractCitations(text: string, input: AnswerJobInput): AnswerJobCitation[] {
  const valid = new Set(input.evidence.map((e) => e.item_id)), out: AnswerJobCitation[] = [], re = /\[cite:([^:\]]+):(\d+)-(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) if (valid.has(m[1]!)) out.push({ item_id: m[1]!, start_char: Number(m[2]), end_char: Number(m[3]) });
  return out;
}

export async function probeOpenAIModels(baseUrl: string, apiKey: string | undefined, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<{ readonly available: boolean; readonly reason?: string }> {
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/models`, { method: 'GET', headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal });
    return res.ok ? { available: true } : { available: false, reason: `Server returned HTTP ${res.status}` };
  } catch (err) { return { available: false, reason: err instanceof Error ? err.message : String(err) }; }
}

export async function runOpenAICompatJob<J extends ModelJob>(
  job: J, spec: ModelSpec, input: ModelJobInputMap[J], t: HttpTransport, options?: ModelCallOptions,
): Promise<ModelRunResult<J>> {
  if (options?.signal?.aborted) throw cancelledError(t.providerId, spec.short_name, options.signal.reason);
  const started = Date.now(), limits = t.limits ?? DEFAULT_LIMITS;
  const extras: Record<string, unknown> = {
    ...(t.extraBody ? t.extraBody(spec) : {}),
    ...(spec.quirks?.chat_template_kwargs && typeof spec.quirks.chat_template_kwargs === 'object' ? { chat_template_kwargs: spec.quirks.chat_template_kwargs } : {}),
    ...(typeof spec.quirks?.reasoning_effort === 'string' ? { reasoning_effort: spec.quirks.reasoning_effort } : {}),
  };
  const wrap = (output: unknown, spend: ModelSpendReport): ModelRunResult<J> => ({
    job, output: output as ModelJobOutputMap[J], model_short_name: spec.short_name, provider: t.providerId, latency_ms: Date.now() - started, spend,
  });

  if (job === 'sort') {
    const req = input as SortJobInput;
    const res = await postJson(t, '/chat/completions', {
      model: spec.provider_model_id, temperature: 0, stream: true, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `${req.policy_prompt}\nReturn JSON {"verdicts":[{"item_id":string,"window_index":number,"level":0|10,"reason":string}]}.` },
        { role: 'user', content: JSON.stringify(req.items) },
      ], ...extras,
    }, spec, options?.signal);
    const { text, usage } = await readChatResponse(res, t.providerId, spec.short_name, options);
    return wrap(parseSortOutput(text, req, t.providerId, spec.short_name), computeTokenSpend(spec, t.spendBucket, usage));
  }
  if (job === 'answer') {
    const req = input as AnswerJobInput;
    const ev = req.evidence.map((e) => `[cite:${e.item_id}:${e.start_char}-${e.end_char}] ${e.title ?? ''} ${e.sender_line ?? ''}\n${e.text}`).join('\n---\n');
    const res = await postJson(t, '/chat/completions', {
      model: spec.provider_model_id, stream: true, ...(req.max_output_tokens !== undefined ? { max_tokens: req.max_output_tokens } : {}),
      messages: [{ role: 'system', content: req.system_prompt }, { role: 'user', content: `Question: ${req.question}\n\nEvidence:\n${ev}` }], ...extras,
    }, spec, options?.signal);
    const { text, usage } = await readChatResponse(res, t.providerId, spec.short_name, options);
    return wrap({ text, citations: extractCitations(text, req) }, computeTokenSpend(spec, t.spendBucket, usage));
  }
  if (job === 'see') {
    const req = input as SeeJobInput;
    assertMaxInputChars([req.prompt], spec, t.providerId);
    const bytes = req.image_bytes ? Buffer.from(req.image_bytes) : req.image_path ? await readFile(req.image_path) : null;
    if (!bytes) throw modelError('provider_error', t.providerId, spec.short_name, false, 'See job requires image_bytes or image_path');
    const maxImg = readModelCapQuirk(spec, 'max_image_bytes');
    if (maxImg !== undefined && bytes.byteLength > maxImg) throw modelError('provider_error', t.providerId, spec.short_name, false, `Image exceeds ${spec.short_name} max_image_bytes quirk (${bytes.byteLength} > ${maxImg} bytes)`);
    const res = await postJson(t, '/chat/completions', {
      model: spec.provider_model_id, stream: true,
      messages: [{ role: 'user', content: [{ type: 'text', text: req.prompt }, { type: 'image_url', image_url: { url: `data:${req.mime_type};base64,${bytes.toString('base64')}` } }] }], ...extras,
    }, spec, options?.signal);
    const { text, usage } = await readChatResponse(res, t.providerId, spec.short_name, options);
    return wrap({ text, extracted_text: text, description: text }, { ...computeTokenSpend(spec, t.spendBucket, usage), image_count: 1 });
  }
  if (job === 'rerank') {
    const req = input as RerankJobInput;
    assertMaxInputChars(req.documents.map((d) => d.text), spec, t.providerId);
    const qBatch = readModelCapQuirk(spec, 'max_batch_items');
    const batches = sliceBatches(req.documents, qBatch !== undefined ? Math.min(qBatch, limits.RERANK_MAX_CANDIDATES) : limits.RERANK_MAX_CANDIDATES);
    const scores: RerankScore[] = [];
    for (const batch of batches) {
      if (options?.signal?.aborted) throw cancelledError(t.providerId, spec.short_name, options.signal.reason);
      const res = await postJson(t, '/rerank', { model: spec.provider_model_id, query: req.query, documents: batch.map((d) => d.text), ...(req.top_n !== undefined ? { top_n: req.top_n } : {}) }, spec, options?.signal);
      const data = (await res.json()) as { results?: Array<{ index?: number; relevance_score?: number }> };
      if (!Array.isArray(data.results)) throw modelError('bad_output', t.providerId, spec.short_name, false, 'Rerank response missing results array');
      for (const r of data.results) if (typeof r.index === 'number' && batch[r.index]) scores.push({ id: batch[r.index]!.id, score: r.relevance_score ?? 0 });
      options?.onProgress?.();
    }
    const merged = batches.length > 1 ? scores.sort((a, b) => b.score - a.score) : scores;
    return wrap({ results: req.top_n !== undefined ? merged.slice(0, req.top_n) : merged }, computeTokenSpend(spec, t.spendBucket));
  }
  if (job === 'transcribe') {
    const req = input as TranscribeJobInput;
    const audioBytes = await readFile(req.audio_path);
    const maxAudio = readModelCapQuirk(spec, 'max_audio_bytes');
    if (maxAudio !== undefined && audioBytes.byteLength > maxAudio) throw modelError('provider_error', t.providerId, spec.short_name, false, `Audio exceeds ${spec.short_name} max_audio_bytes quirk (${audioBytes.byteLength} > ${maxAudio} bytes)`);
    const form = new FormData();
    form.append('model', spec.provider_model_id);
    form.append('file', new Blob([audioBytes], { type: req.mime_type ?? 'audio/wav' }), basename(req.audio_path));
    if (req.language_hint) form.append('language', req.language_hint);
    let res: Response;
    try { res = await t.fetchImpl(`${t.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, { method: 'POST', headers: t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : {}, body: form, signal: options?.signal }); }
    catch (err) { throw wrapTransportError(err, t.providerId, spec.short_name, options?.signal); }
    if (!res.ok) throw classifyHttpError(res.status, t.providerId, spec.short_name);
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream') && res.body) {
      let text = '';
      await readSseEvents(res, (p) => { const ev = JSON.parse(p) as { delta?: string; text?: string }; if (typeof ev.delta === 'string') text += ev.delta; else if (typeof ev.text === 'string') text = ev.text; }, options?.onProgress);
      return wrap({ text } satisfies TranscribeJobOutput, { bucket: t.spendBucket, cost_microusd: 0 });
    }
    options?.onProgress?.();
    const d = (await res.json()) as { text?: string; language?: string; duration?: number; segments?: Array<{ start?: number; end?: number; text?: string }> };
    const out: TranscribeJobOutput = {
      text: d.text ?? '', ...(d.language ? { language: d.language } : {}), ...(typeof d.duration === 'number' ? { duration_seconds: d.duration } : {}),
      ...(Array.isArray(d.segments) ? { segments: d.segments.map((s) => ({ start_sec: s.start ?? 0, end_sec: s.end ?? 0, text: s.text ?? '' })) } : {}),
    };
    return wrap(out, { bucket: t.spendBucket, cost_microusd: 0, ...(out.duration_seconds ? { audio_seconds: out.duration_seconds } : {}) });
  }
  const req = input as EmbedJobInput;
  assertMaxInputChars(req.items.map((i) => i.text), spec, t.providerId);
  const vectors: EmbedOutputItem[] = [];
  for (const batch of sliceBatches(req.items, readModelCapQuirk(spec, 'max_batch_items'))) {
    if (options?.signal?.aborted) throw cancelledError(t.providerId, spec.short_name, options.signal.reason);
    const res = await postJson(t, '/embeddings', { model: spec.provider_model_id, input: batch.map((i) => i.text ?? '') }, spec, options?.signal);
    const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
    if (!Array.isArray(data.data) || data.data.length !== batch.length) throw modelError('bad_output', t.providerId, spec.short_name, false, 'Embedding response length mismatch');
    for (let i = 0; i < batch.length; i += 1) { const v = new Float32Array(data.data[i]?.embedding ?? []); vectors.push({ id: batch[i]!.id, vector: v, dim: v.length }); }
    options?.onProgress?.();
  }
  return wrap({ vectors }, computeTokenSpend(spec, t.spendBucket));
}
