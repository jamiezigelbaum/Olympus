// Shared OpenAI-compatible HTTP/SSE helper, strict parsers, audio chunking, and availability classification.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  DEFAULT_LIMITS, LEVEL_PRIVATE, LEVEL_SECURE, ModelCallError, isModelCallError,
  type AnswerJobCitation, type AnswerJobInput, type EmbedJobInput, type EmbedOutputItem, type Limits,
  type ModelAvailability, type ModelCallErrorKind, type ModelCallOptions, type ModelJob, type ModelJobInputMap,
  type ModelJobOutputMap, type ModelRunResult, type ModelSpec, type ModelSpendReport, type RerankJobInput,
  type RerankScore, type SeeJobInput, type SortJobInput, type SortJobOutput, type SortVerdict,
  type SortVerdictLevel, type TranscribeJobInput, type TranscribeJobOutput, type TranscribeSegment,
} from '@olympus/memory-core';
import { getTranscribeChunkLimits, readModelCapQuirk, readModelPriceQuirk } from '../registry.ts';
import { isBilledProvider } from './base.ts';

export interface HttpTransport {
  readonly providerId: string; readonly baseUrl: string; readonly apiKey?: string;
  readonly fetchImpl: typeof fetch; readonly spendBucket: string; readonly limits?: Limits;
  readonly extraBody?: (spec: ModelSpec) => Readonly<Record<string, unknown>>;
}
export interface SpendMetrics {
  readonly inputTokens?: number; readonly outputTokens?: number; readonly audioSeconds?: number;
  readonly imageCount?: number; readonly fallbackInputChars?: number; readonly fallbackOutputChars?: number;
}
export interface AudioChunk { readonly bytes: Buffer; readonly offsetSec: number; readonly durationSec?: number; }
interface TokenUsage { readonly inputTokens: number; readonly outputTokens: number; }

const U16 = Uint16Array.BYTES_PER_ELEMENT, U32 = Uint32Array.BYTES_PER_ELEMENT;
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN',
  'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ECONNABORTED', 'EPROTO', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
  'ConnectionRefused', 'FailedToOpenSocket', 'UnableToConnect',
]);
const unrefTimer = (t: ReturnType<typeof setTimeout>): void => { if (typeof t === 'object' && 'unref' in t) t.unref(); };
export const modelError = (kind: ModelCallErrorKind, spec: ModelSpec, retryable: boolean, message: string, cause?: unknown, spend?: ModelSpendReport): ModelCallError =>
  new ModelCallError(message, { kind, provider: spec.provider, model_short_name: spec.short_name, retryable, cause, spend });
export const cancelledError = (spec: ModelSpec, cause?: unknown): ModelCallError =>
  modelError('cancelled', spec, false, `Model call cancelled (${spec.provider}/${spec.short_name})`, cause);
// A reachable server's HTTP response (including 502/503/504) is provider_error, never unavailable failover.
export const classifyHttpError = (status: number, spec: ModelSpec, detail?: string): ModelCallError =>
  modelError('provider_error', spec, status === 429 || status >= 500, `${spec.provider} (${spec.short_name}) returned HTTP ${status}${detail ? `: ${detail}` : ''}`);

// Only connections that could not be made (refused, DNS, TLS handshake, connect stall) are unavailable.
export function classifyTransportError(err: unknown, spec: ModelSpec, signal?: AbortSignal): ModelCallError {
  if (signal?.aborted) return cancelledError(spec, signal.reason);
  if (isModelCallError(err)) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const rec = err as { code?: string; cause?: { code?: string; message?: string } } | null;
  const code = rec?.code ?? rec?.cause?.code;
  const unreachable =
    (typeof code === 'string' && UNREACHABLE_CODES.has(code)) ||
    err instanceof TypeError ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|tls|ssl|handshake|certificate|unable to connect|connection refused/i.test(`${msg} ${rec?.cause?.message ?? ''}`);
  return modelError(unreachable ? 'unavailable' : 'provider_error', spec, unreachable, `${spec.provider} (${spec.short_name}) request failed: ${msg}`, err);
}

export function wrapAdapterError(err: unknown, spec: ModelSpec, signal?: AbortSignal): ModelCallError {
  if (signal?.aborted) return cancelledError(spec, signal.reason);
  return isModelCallError(err) ? err : modelError('provider_error', spec, false, `${spec.provider} (${spec.short_name}) error: ${err instanceof Error ? err.message : String(err)}`, err);
}
export async function parseJsonResponse<T>(res: Response, spec: ModelSpec, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw cancelledError(spec, signal.reason);
  try { return (await res.json()) as T; }
  catch (err) {
    if (signal?.aborted) throw cancelledError(spec, signal.reason);
    throw modelError(err instanceof SyntaxError ? 'bad_output' : 'provider_error', spec, false, `${spec.provider} (${spec.short_name}) invalid JSON response: ${err instanceof Error ? err.message : String(err)}`, err);
  }
}
function parseSseJson<T>(payload: string, spec: ModelSpec): T {
  try { return JSON.parse(payload) as T; }
  catch (err) { throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) returned malformed SSE JSON`, err); }
}
export async function readInputFile(filePath: string, spec: ModelSpec): Promise<Buffer> {
  try { return await readFile(filePath); }
  catch (err) { throw modelError('provider_error', spec, false, `Failed to read input file "${filePath}" for ${spec.short_name}: ${err instanceof Error ? err.message : String(err)}`, err); }
}
export function sliceBatches<T>(items: readonly T[], batchSize: number | undefined): readonly (readonly T[])[] {
  if (items.length === 0) return [];
  const size = batchSize && batchSize > 0 ? batchSize : items.length;
  if (items.length <= size) return [items];
  const out: (readonly T[])[] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
export function assertMaxInputChars(texts: readonly (string | undefined)[], spec: ModelSpec): void {
  const cap = readModelCapQuirk(spec, 'max_input_chars');
  if (cap === undefined) return;
  for (const text of texts) {
    if (text !== undefined && text.length > cap) throw modelError('provider_error', spec, false, `Input exceeds ${spec.short_name} max_input_chars quirk (${text.length} > ${cap} chars)`);
  }
}
export function assertMaxImageBytes(byteLength: number, spec: ModelSpec): void {
  const cap = readModelCapQuirk(spec, 'max_image_bytes');
  if (cap !== undefined && byteLength > cap) throw modelError('provider_error', spec, false, `Image exceeds ${spec.short_name} max_image_bytes quirk (${byteLength} > ${cap} bytes)`);
}

export function computeCallSpend(spec: ModelSpec, bucket: string, m: SpendMetrics = {}): ModelSpendReport {
  const billed = isBilledProvider(spec.provider);
  const inTok = m.inputTokens ?? (billed && m.fallbackInputChars ? Math.max(1, Math.ceil(m.fallbackInputChars / 2)) : undefined);
  const outTok = m.outputTokens ?? (billed && m.fallbackOutputChars ? Math.max(1, Math.ceil(m.fallbackOutputChars / 2)) : undefined);
  const meta = {
    ...(inTok !== undefined ? { input_tokens: inTok } : {}), ...(outTok !== undefined ? { output_tokens: outTok } : {}),
    ...(m.audioSeconds !== undefined ? { audio_seconds: m.audioSeconds } : {}), ...(m.imageCount !== undefined ? { image_count: m.imageCount } : {}),
  };
  if (!billed) return { bucket, cost_microusd: 0, ...meta };
  const inRate = readModelPriceQuirk(spec, 'pricing_microusd_per_1m_in') ?? 0;
  const outRate = readModelPriceQuirk(spec, 'pricing_microusd_per_1m_out') ?? 0;
  const raw = ((inTok ?? 0) * inRate + (outTok ?? 0) * outRate) / 1_000_000 +
    (m.audioSeconds ?? 0) * (readModelPriceQuirk(spec, 'pricing_microusd_per_audio_second') ?? 0) +
    (m.imageCount ?? 0) * (readModelPriceQuirk(spec, 'pricing_microusd_per_image') ?? 0) +
    (readModelPriceQuirk(spec, 'pricing_microusd_per_call') ?? 0);
  return { bucket, cost_microusd: Math.max(1, Math.ceil(raw)), ...meta };
}

// Stream stall timer applies to actual streamed responses on any job, resetting on every chunk.
async function readSseEvents(
  res: Response, onEvent: (payload: string) => void,
  ctx: { readonly stallMs: number; readonly job: ModelJob; readonly spec: ModelSpec; readonly signal?: AbortSignal; readonly onProgress?: () => void },
): Promise<void> {
  const reader = res.body!.getReader(), dec = new TextDecoder();
  let buf = '';
  const readChunk = (): Promise<Awaited<ReturnType<typeof reader.read>>> => new Promise((resolve, reject) => {
    if (ctx.signal?.aborted) { reject(cancelledError(ctx.spec, ctx.signal.reason)); return; }
    let settled = false;
    const fail = (err: ModelCallError): void => {
      if (settled) return;
      settled = true; clearTimeout(timer); ctx.signal?.removeEventListener('abort', onAbort);
      void reader.cancel(err).catch(() => undefined); reject(err);
    };
    const onAbort = (): void => fail(cancelledError(ctx.spec, ctx.signal?.reason));
    const timer = setTimeout(() => fail(modelError('stalled', ctx.spec, true, `Model stream stalled waiting for "${ctx.job}" output from ${ctx.spec.provider} (${ctx.spec.short_name}) after ${ctx.stallMs}ms of silence`)), ctx.stallMs);
    unrefTimer(timer);
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (chunk) => { if (!settled) { settled = true; clearTimeout(timer); ctx.signal?.removeEventListener('abort', onAbort); resolve(chunk); } },
      (err) => { if (!settled) { settled = true; clearTimeout(timer); ctx.signal?.removeEventListener('abort', onAbort); reject(wrapAdapterError(err, ctx.spec, ctx.signal)); } },
    );
  });
  try {
    while (true) {
      const { done, value } = await readChunk();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      ctx.onProgress?.();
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
  } finally { reader.releaseLock(); }
}

async function readChatResponse(
  res: Response, job: ModelJob, spec: ModelSpec, stallMs: number, options?: ModelCallOptions,
): Promise<{ readonly text: string; readonly usage?: TokenUsage }> {
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream') || !res.body) {
    const data = await parseJsonResponse<{ choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } }>(res, spec, options?.signal);
    options?.onProgress?.();
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) chat completion missing message text`);
    return { text, ...(data.usage ? { usage: { inputTokens: data.usage.prompt_tokens ?? 0, outputTokens: data.usage.completion_tokens ?? 0 } } : {}) };
  }
  let text = '', usage: TokenUsage | undefined;
  await readSseEvents(res, (payload) => {
    const chunk = parseSseJson<{ choices?: Array<{ delta?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } }>(payload, spec);
    if (typeof chunk.choices?.[0]?.delta?.content === 'string') text += chunk.choices[0].delta.content;
    if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0 };
  }, { stallMs, job, spec, signal: options?.signal, onProgress: options?.onProgress });
  return { text, ...(usage ? { usage } : {}) };
}

async function postJson(
  t: HttpTransport, path: string, body: Record<string, unknown>, job: ModelJob, spec: ModelSpec,
  streamStallMs: number | null, signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted) throw cancelledError(spec, signal.reason);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : {}) };
  const ac = new AbortController();
  let stalled = false, timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => ac.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (streamStallMs !== null) { timer = setTimeout(() => { stalled = true; ac.abort(new Error('stream stall waiting for headers')); }, streamStallMs); unrefTimer(timer); }
  let res: Response;
  try { res = await t.fetchImpl(`${t.baseUrl.replace(/\/+$/, '')}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal }); }
  catch (err) {
    if (signal?.aborted) throw cancelledError(spec, signal.reason);
    if (stalled) throw modelError('stalled', spec, true, `Model stream stalled waiting for "${job}" headers from ${spec.provider} (${spec.short_name}) after ${streamStallMs}ms`);
    throw classifyTransportError(err, spec, signal);
  } finally { if (timer !== undefined) clearTimeout(timer); }
  if (!res.ok) { signal?.removeEventListener('abort', onAbort); throw classifyHttpError(res.status, spec, (await res.text().catch(() => '')).trim() || undefined); }
  return res;
}

// Strict sort parser: every verdict must name an item_id and window_index from the request, once each, with a valid level.
export function parseSortOutput(rawText: string, input: SortJobInput, spec: ModelSpec): SortJobOutput {
  let parsed: unknown;
  try { parsed = JSON.parse(rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()); }
  catch (err) { throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) returned non-JSON sort output`, err); }
  const list = Array.isArray((parsed as { verdicts?: unknown })?.verdicts) ? (parsed as { verdicts: unknown[] }).verdicts : Array.isArray(parsed) ? parsed : null;
  if (!list) throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) sort output missing verdicts array`);
  const expected = new Set(input.items.map((i) => `${i.item_id}\0${i.window_index}`));
  if (list.length !== expected.size) throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) sort verdict count ${list.length} !== ${expected.size}`);
  const seen = new Set<string>(), verdicts: SortVerdict[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) sort verdict must be an object`);
    const rec = entry as Record<string, unknown>;
    if (typeof rec.item_id !== 'string' || !rec.item_id || typeof rec.window_index !== 'number' || !Number.isInteger(rec.window_index)) {
      throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) sort verdict missing item_id or integer window_index`);
    }
    const key = `${rec.item_id}\0${rec.window_index}`;
    if (!expected.has(key) || seen.has(key)) throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) sort verdict invalid or duplicate (${rec.item_id}, ${rec.window_index})`);
    seen.add(key);
    let level: SortVerdictLevel;
    if (rec.level === LEVEL_PRIVATE || rec.level === 'Private') level = LEVEL_PRIVATE;
    else if (rec.level === LEVEL_SECURE || rec.level === 'Secure') level = LEVEL_SECURE;
    else throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) sort verdict invalid level ${JSON.stringify(rec.level)} for "${rec.item_id}"`);
    if (typeof rec.reason !== 'string') throw modelError('bad_output', spec, false, `${spec.provider} (${spec.short_name}) sort verdict missing reason for "${rec.item_id}"`);
    verdicts.push({ item_id: rec.item_id, window_index: rec.window_index, level, reason: rec.reason });
  }
  return { verdicts };
}

function extractCitations(text: string, input: AnswerJobInput): AnswerJobCitation[] {
  const valid = new Set(input.evidence.map((e) => e.item_id)), out: AnswerJobCitation[] = [], re = /\[cite:([^:\]]+):(\d+)-(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) if (valid.has(m[1]!)) out.push({ item_id: m[1]!, start_char: Number(m[2]), end_char: Number(m[3]) });
  return out;
}

function buildWavChunk(fmtBytes: Buffer, pcmData: Buffer): Buffer {
  const headerLen = U32 + U32 + U32 + U32 + U32 + fmtBytes.length + U32 + U32, out = Buffer.allocUnsafe(headerLen + pcmData.length);
  let pos = 0;
  out.write('RIFF', pos, 'ascii'); pos += U32; out.writeUInt32LE(headerLen - U32 - U32 + pcmData.length, pos); pos += U32;
  out.write('WAVE', pos, 'ascii'); pos += U32; out.write('fmt ', pos, 'ascii'); pos += U32;
  out.writeUInt32LE(fmtBytes.length, pos); pos += U32; fmtBytes.copy(out, pos); pos += fmtBytes.length;
  out.write('data', pos, 'ascii'); pos += U32; out.writeUInt32LE(pcmData.length, pos); pos += U32; pcmData.copy(out, pos);
  return out;
}

// Production audio chunking bound by AUDIO_CHUNK_MAX_SECONDS and any lower model quirks.
export function splitAudioForTranscribe(audioBytes: Buffer, spec: ModelSpec, limits: Limits): readonly AudioChunk[] {
  const { maxSeconds, maxBytes } = getTranscribeChunkLimits(spec, limits);
  const riffPrefix = U32 + U32 + U32;
  if (audioBytes.length >= riffPrefix && audioBytes.toString('ascii', 0, U32) === 'RIFF' && audioBytes.toString('ascii', U32 + U32, riffPrefix) === 'WAVE') {
    let pos = riffPrefix, fmtBytes: Buffer | null = null, byteRate = 0, blockAlign = 0, dataOffset = -1, dataLen = 0;
    while (pos + U32 + U32 <= audioBytes.length) {
      const id = audioBytes.toString('ascii', pos, pos + U32); pos += U32;
      const size = audioBytes.readUInt32LE(pos); pos += U32;
      if (pos + size > audioBytes.length) break;
      if (id === 'fmt ' && size >= U16 + U16 + U32 + U32 + U16) {
        fmtBytes = audioBytes.subarray(pos, pos + size);
        byteRate = audioBytes.readUInt32LE(pos + U16 + U16 + U32);
        blockAlign = audioBytes.readUInt16LE(pos + U16 + U16 + U32 + U32);
      } else if (id === 'data') { dataOffset = pos; dataLen = size; }
      pos += size + (size % U16);
    }
    if (fmtBytes && byteRate > 0 && blockAlign > 0 && dataOffset >= 0 && dataLen > 0) {
      const wavOverhead = riffPrefix + U32 + U32 + fmtBytes.length + U32 + U32;
      const byBytes = maxBytes !== null ? maxBytes - wavOverhead : Number.POSITIVE_INFINITY;
      const cap = Math.floor(Math.min(Math.floor(maxSeconds * byteRate), byBytes) / blockAlign) * blockAlign;
      if (cap < blockAlign) throw modelError('provider_error', spec, false, `Transcribe chunk cap too small for ${spec.short_name} WAV format`);
      if (dataLen <= cap && (maxBytes === null || audioBytes.byteLength <= maxBytes)) return [{ bytes: audioBytes, offsetSec: 0, durationSec: dataLen / byteRate }];
      const chunks: AudioChunk[] = [];
      for (let off = 0; off < dataLen; off += cap) {
        const slice = audioBytes.subarray(dataOffset + off, Math.min(dataOffset + dataLen, dataOffset + off + cap));
        chunks.push({ bytes: buildWavChunk(fmtBytes, slice), offsetSec: off / byteRate, durationSec: slice.length / byteRate });
      }
      return chunks;
    }
  }
  if (maxBytes !== null && audioBytes.byteLength > maxBytes) throw modelError('provider_error', spec, false, `Audio exceeds ${spec.short_name} max_audio_bytes quirk (${audioBytes.byteLength} > ${maxBytes} bytes)`);
  return [{ bytes: audioBytes, offsetSec: 0 }];
}
export async function probeOpenAIModels(baseUrl: string, apiKey: string | undefined, fetchImpl: typeof fetch, spec: ModelSpec, signal?: AbortSignal): Promise<ModelAvailability> {
  if (signal?.aborted) throw cancelledError(spec, signal.reason);
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/models`, { method: 'GET', headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal });
    return res.ok ? { available: true } : { available: false, reason: `Server returned HTTP ${res.status}` };
  } catch (err) {
    if (signal?.aborted) throw cancelledError(spec, signal.reason);
    return { available: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function runOpenAICompatJob<J extends ModelJob>(
  job: J, spec: ModelSpec, input: ModelJobInputMap[J], t: HttpTransport, options?: ModelCallOptions,
): Promise<ModelRunResult<J>> {
  if (options?.signal?.aborted) throw cancelledError(spec, options.signal.reason);
  const started = Date.now(), limits = t.limits ?? DEFAULT_LIMITS;
  const extras: Record<string, unknown> = {
    ...(t.extraBody ? t.extraBody(spec) : {}),
    ...(spec.quirks?.chat_template_kwargs && typeof spec.quirks.chat_template_kwargs === 'object' ? { chat_template_kwargs: spec.quirks.chat_template_kwargs } : {}),
    ...(typeof spec.quirks?.reasoning_effort === 'string' ? { reasoning_effort: spec.quirks.reasoning_effort } : {}),
  };
  const wrap = (output: unknown, spend: ModelSpendReport): ModelRunResult<J> => ({
    job, output: output as ModelJobOutputMap[J], model_short_name: spec.short_name, provider: t.providerId, latency_ms: Date.now() - started, spend,
  });
  const runChat = async (payload: Record<string, unknown>) => {
    const res = await postJson(t, '/chat/completions', { model: spec.provider_model_id, stream: true, stream_options: { include_usage: true }, ...payload, ...extras }, job, spec, limits.MODEL_STREAM_STALL_MS, options?.signal);
    return readChatResponse(res, job, spec, limits.MODEL_STREAM_STALL_MS, options);
  };

  try {
    if (job === 'sort') {
      const req = input as SortJobInput;
      const sys = `${req.policy_prompt}\nReturn JSON {"verdicts":[{"item_id":string,"window_index":number,"level":0|10,"reason":string}]}.`, usr = JSON.stringify(req.items);
      const { text, usage } = await runChat({ temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }] });
      return wrap(parseSortOutput(text, req, spec), computeCallSpend(spec, t.spendBucket, { ...usage, fallbackInputChars: sys.length + usr.length, fallbackOutputChars: text.length }));
    }
    if (job === 'answer') {
      const req = input as AnswerJobInput;
      const ev = req.evidence.map((e) => `[cite:${e.item_id}:${e.start_char}-${e.end_char}] ${e.title ?? ''} ${e.sender_line ?? ''}\n${e.text}`).join('\n---\n');
      const usr = `Question: ${req.question}\n\nEvidence:\n${ev}`;
      const { text, usage } = await runChat({ ...(req.max_output_tokens !== undefined ? { max_tokens: req.max_output_tokens } : {}), messages: [{ role: 'system', content: req.system_prompt }, { role: 'user', content: usr }] });
      return wrap({ text, citations: extractCitations(text, req) }, computeCallSpend(spec, t.spendBucket, { ...usage, fallbackInputChars: req.system_prompt.length + usr.length, fallbackOutputChars: text.length }));
    }
    if (job === 'see') {
      const req = input as SeeJobInput;
      assertMaxInputChars([req.prompt], spec);
      const bytes = req.image_bytes ? Buffer.from(req.image_bytes) : req.image_path ? await readInputFile(req.image_path, spec) : null;
      if (!bytes) throw modelError('provider_error', spec, false, 'See job requires image_bytes or image_path');
      assertMaxImageBytes(bytes.byteLength, spec);
      const { text, usage } = await runChat({ messages: [{ role: 'user', content: [{ type: 'text', text: req.prompt }, { type: 'image_url', image_url: { url: `data:${req.mime_type};base64,${bytes.toString('base64')}` } }] }] });
      return wrap({ text, extracted_text: text, description: text }, computeCallSpend(spec, t.spendBucket, { ...usage, imageCount: 1, fallbackInputChars: req.prompt.length, fallbackOutputChars: text.length }));
    }
    if (job === 'rerank') {
      const req = input as RerankJobInput;
      assertMaxInputChars(req.documents.map((d) => d.text), spec);
      const qBatch = readModelCapQuirk(spec, 'max_batch_items');
      const batches = sliceBatches(req.documents, qBatch !== undefined ? Math.min(qBatch, limits.RERANK_MAX_CANDIDATES) : limits.RERANK_MAX_CANDIDATES);
      const scores: RerankScore[] = [];
      let totalChars = req.query.length;
      for (const batch of batches) {
        if (options?.signal?.aborted) throw cancelledError(spec, options.signal.reason);
        for (const d of batch) totalChars += d.text.length;
        const res = await postJson(t, '/rerank', { model: spec.provider_model_id, query: req.query, documents: batch.map((d) => d.text), ...(req.top_n !== undefined ? { top_n: req.top_n } : {}) }, job, spec, null, options?.signal);
        const data = await parseJsonResponse<{ results?: Array<{ index?: number; relevance_score?: number }> }>(res, spec, options?.signal);
        if (!Array.isArray(data.results)) throw modelError('bad_output', spec, false, 'Rerank response missing results array');
        for (const r of data.results) if (typeof r.index === 'number' && batch[r.index]) scores.push({ id: batch[r.index]!.id, score: r.relevance_score ?? 0 });
        options?.onProgress?.();
      }
      const merged = batches.length > 1 ? scores.sort((a, b) => b.score - a.score) : scores;
      return wrap({ results: req.top_n !== undefined ? merged.slice(0, req.top_n) : merged }, computeCallSpend(spec, t.spendBucket, { fallbackInputChars: totalChars }));
    }
    if (job === 'transcribe') {
      const req = input as TranscribeJobInput;
      const chunks = splitAudioForTranscribe(await readInputFile(req.audio_path, spec), spec, limits);
      const texts: string[] = [], segments: TranscribeSegment[] = [];
      let language: string | undefined, totalSec = 0, hasDuration = false;
      for (const chunk of chunks) {
        if (options?.signal?.aborted) throw cancelledError(spec, options.signal.reason);
        const form = new FormData();
        form.append('model', spec.provider_model_id);
        form.append('file', new Blob([new Uint8Array(chunk.bytes)], { type: req.mime_type ?? 'audio/wav' }), basename(req.audio_path));
        if (req.language_hint) form.append('language', req.language_hint);
        let res: Response;
        try { res = await t.fetchImpl(`${t.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, { method: 'POST', headers: t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : {}, body: form, signal: options?.signal }); }
        catch (err) { throw classifyTransportError(err, spec, options?.signal); }
        if (!res.ok) throw classifyHttpError(res.status, spec, (await res.text().catch(() => '')).trim() || undefined);
        if ((res.headers.get('content-type') ?? '').includes('text/event-stream') && res.body) {
          let part = '';
          await readSseEvents(res, (p) => { const ev = parseSseJson<{ delta?: string; text?: string }>(p, spec); if (typeof ev.delta === 'string') part += ev.delta; else if (typeof ev.text === 'string') part = ev.text; }, { stallMs: limits.MODEL_STREAM_STALL_MS, job, spec, signal: options?.signal, onProgress: options?.onProgress });
          if (part) texts.push(part);
          if (chunk.durationSec !== undefined) { totalSec += chunk.durationSec; hasDuration = true; }
          continue;
        }
        const d = await parseJsonResponse<{ text?: string; language?: string; duration?: number; segments?: Array<{ start?: number; end?: number; text?: string }> }>(res, spec, options?.signal);
        if (d.text) texts.push(d.text); if (!language && d.language) language = d.language;
        const dur = typeof d.duration === 'number' ? d.duration : chunk.durationSec;
        if (dur !== undefined) { totalSec += dur; hasDuration = true; }
        if (Array.isArray(d.segments)) for (const s of d.segments) segments.push({ start_sec: (s.start ?? 0) + chunk.offsetSec, end_sec: (s.end ?? 0) + chunk.offsetSec, text: s.text ?? '' });
        options?.onProgress?.();
      }
      const joined = texts.join(' ');
      const out: TranscribeJobOutput = { text: joined, ...(language ? { language } : {}), ...(hasDuration ? { duration_seconds: totalSec } : {}), ...(segments.length > 0 ? { segments } : {}) };
      return wrap(out, computeCallSpend(spec, t.spendBucket, { ...(hasDuration ? { audioSeconds: totalSec } : {}), fallbackInputChars: joined.length || 1 }));
    }
    const req = input as EmbedJobInput;
    assertMaxInputChars(req.items.map((i) => i.text), spec);
    const vectors: EmbedOutputItem[] = [];
    let totalChars = 0;
    for (const batch of sliceBatches(req.items, readModelCapQuirk(spec, 'max_batch_items'))) {
      if (options?.signal?.aborted) throw cancelledError(spec, options.signal.reason);
      for (const i of batch) totalChars += (i.text ?? '').length;
      const res = await postJson(t, '/embeddings', { model: spec.provider_model_id, input: batch.map((i) => i.text ?? '') }, job, spec, null, options?.signal);
      const data = await parseJsonResponse<{ data?: Array<{ embedding?: number[] }> }>(res, spec, options?.signal);
      if (!Array.isArray(data.data) || data.data.length !== batch.length) throw modelError('bad_output', spec, false, 'Embedding response length mismatch');
      for (let i = 0; i < batch.length; i += 1) { const v = new Float32Array(data.data[i]?.embedding ?? []); vectors.push({ id: batch[i]!.id, vector: v, dim: v.length }); }
      options?.onProgress?.();
    }
    return wrap({ vectors }, computeCallSpend(spec, t.spendBucket, { fallbackInputChars: totalChars || 1 }));
  } catch (err) { throw wrapAdapterError(err, spec, options?.signal); }
}
