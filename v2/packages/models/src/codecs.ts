// Pure request/response codecs, strict sort parser, and prepared media validators.
// Zero network calls, zero timers, zero provider names.

import { readFile } from 'node:fs/promises';
import { LEVEL_PRIVATE, LEVEL_SECURE, ModelCallError } from '@olympus/memory-core';
import type * as MC from '@olympus/memory-core';

export const FIXED_SEE_INSTRUCTION =
  'Transcribe all visible text and briefly describe what the image shows.';
export const FIXED_AUDIO_FILENAME = 'audio.wav';
export const FIXED_AUDIO_MIME = 'audio/wav';

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const WAV_MIMES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav']);
const U16 = Uint16Array.BYTES_PER_ELEMENT;
const U32 = Uint32Array.BYTES_PER_ELEMENT;
const WAV_HDR = 44; // number-ok: fixed 44-byte RIFF PCM WAV header
const WAV_RATE = 16_000; // number-ok: prepared WAV format (16 kHz)
const WAV_BITS = 16; // number-ok: prepared WAV format (16-bit PCM)
const WAV_FMT = 16; // number-ok: standard RIFF PCM fmt chunk size

export class CodecFailure extends Error {
  readonly failureKind: 'input_refused' | 'decode_failed';
  constructor(failureKind: 'input_refused' | 'decode_failed', message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.failureKind = failureKind;
  }
}

export const isCodecFailure = (err: unknown): err is CodecFailure => err instanceof CodecFailure;
function refuse(msg: string, cause?: unknown): never {
  throw new CodecFailure('input_refused', msg, cause);
}
function decodeFail(msg: string, cause?: unknown): never {
  throw new CodecFailure('decode_failed', msg, cause);
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface PreparedMedia {
  readonly audioBytes?: Buffer;
  readonly audioDurationSeconds?: number;
  readonly imageBytes?: Buffer;
  readonly imageMimeType?: string;
}

export type StepPayload =
  | { readonly kind: 'json'; readonly body: Record<string, unknown> }
  | { readonly kind: 'media-audio'; readonly wavBytes: Buffer; readonly modelId: string };

export interface StreamAccumulator {
  text: string;
  usage?: TokenUsage;
}

export interface StepParseResult {
  readonly value: unknown;
  readonly usage?: TokenUsage;
  readonly audioSeconds?: number;
}

export interface HttpJobStep {
  readonly path: string;
  readonly payload: StepPayload;
  readonly fallbackInputChars: number;
  readonly maxOutputTokens?: number;
  readonly audioSeconds?: number;
  readonly imageCount?: number;
  parseJson(data: unknown): StepParseResult;
  parseSseEvent?(data: unknown, acc: StreamAccumulator): void;
  finalizeSse?(acc: StreamAccumulator): StepParseResult;
}

export interface HttpJobPlan<J extends MC.ModelJob> {
  readonly steps: readonly HttpJobStep[];
  assemble(values: readonly unknown[]): MC.ModelJobOutputMap[J];
}

interface RawUsage {
  readonly prompt_tokens?: number;
  readonly input_tokens?: number;
  readonly completion_tokens?: number;
  readonly output_tokens?: number;
}

export const modelError = (
  kind: MC.ModelCallErrorKind,
  spec: MC.ModelSpec,
  retryable: boolean,
  message: string,
  cause?: unknown,
  spend?: MC.ModelSpendReport,
): ModelCallError =>
  new ModelCallError(message, {
    kind,
    provider: spec.provider,
    model_short_name: spec.short_name,
    retryable,
    cause,
    spend,
  });

export const cancelledError = (
  spec: MC.ModelSpec,
  cause?: unknown,
  spend?: MC.ModelSpendReport,
): ModelCallError =>
  new ModelCallError(`Cancelled (${spec.provider}/${spec.short_name})`, {
    kind: 'cancelled',
    provider: spec.provider,
    model_short_name: spec.short_name,
    retryable: false,
    cause,
    spend,
  });

export const readPositiveIntQuirk = (spec: MC.ModelSpec, key: string): number | undefined => {
  const v = spec.quirks?.[key];
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
};

export const readNonNegativeQuirk = (spec: MC.ModelSpec, key: string): number | undefined => {
  const v = spec.quirks?.[key];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
};

export function sliceBatches<T>(
  items: readonly T[],
  batchSize?: number,
): readonly (readonly T[])[] {
  if (items.length === 0) return [];
  const size = batchSize && batchSize > 0 ? batchSize : items.length;
  if (items.length <= size) return [items];
  const out: (readonly T[])[] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function assertMaxInputChars(
  texts: readonly (string | undefined)[],
  spec: MC.ModelSpec,
): void {
  const cap = readPositiveIntQuirk(spec, 'max_input_chars');
  if (cap === undefined) return;
  for (const t of texts) {
    if (t !== undefined && t.length > cap) {
      refuse(`Input exceeds ${spec.short_name} max_input_chars quirk (${t.length} > ${cap})`);
    }
  }
}

function assertMaxImageBytes(byteLength: number, spec: MC.ModelSpec): void {
  const cap = readPositiveIntQuirk(spec, 'max_image_bytes');
  if (cap !== undefined && byteLength > cap) {
    refuse(`Image exceeds ${spec.short_name} max_image_bytes quirk (${byteLength} > ${cap})`);
  }
}

async function readInput(filePath: string, spec: MC.ModelSpec): Promise<Buffer> {
  try {
    return await readFile(filePath);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    refuse(`Failed to read file for ${spec.short_name}: ${raw}`, err);
  }
}

export async function prepareMedia<J extends MC.ModelJob>(
  job: J,
  spec: MC.ModelSpec,
  input: MC.ModelJobInputMap[J],
  limits: MC.Limits,
): Promise<PreparedMedia> {
  if (job === 'transcribe') {
    const req = input as MC.TranscribeJobInput;
    const audioBytes = await readInput(req.audio_path, spec);
    const { durationSeconds } = validatePreparedWav(audioBytes, spec, limits, req.mime_type);
    return { audioBytes, audioDurationSeconds: durationSeconds };
  }
  if (job === 'see') {
    const req = input as MC.SeeJobInput;
    const imageMimeType = req.mime_type.trim().toLowerCase();
    if (!IMAGE_MIMES.has(imageMimeType)) refuse(`Unsupported image mime_type "${req.mime_type}"`);
    const imageBytes = req.image_bytes
      ? Buffer.from(req.image_bytes)
      : req.image_path
        ? await readInput(req.image_path, spec)
        : null;
    if (!imageBytes) refuse('See job requires image_bytes or image_path');
    assertMaxImageBytes(imageBytes.byteLength, spec);
    return { imageBytes, imageMimeType };
  }
  return {};
}

const WAV_TEMPLATE = (() => {
  const h = Buffer.alloc(WAV_HDR);
  h.write('RIFF', 0, 'ascii');
  h.write('WAVEfmt ', U32 * 2, 'ascii');
  const fmtPos = U32 * 2 + U32 * 2;
  h.writeUInt32LE(WAV_FMT, fmtPos);
  h.writeUInt16LE(1, fmtPos + U32);
  h.writeUInt16LE(1, fmtPos + U32 + U16);
  h.writeUInt32LE(WAV_RATE, fmtPos + U32 * 2);
  h.writeUInt32LE(WAV_RATE * U16, fmtPos + U32 * 2 + U32);
  const alignPos = WAV_HDR - U32 * 2 - U16 * 2;
  h.writeUInt16LE(U16, alignPos);
  h.writeUInt16LE(WAV_BITS, alignPos + U16);
  h.write('data', WAV_HDR - U32 * 2, 'ascii');
  return h;
})();

/** Validates lane L9 prepared WAV via exact 44-byte header comparison (Third step ruling 7). */
export function validatePreparedWav(
  bytes: Buffer,
  spec: MC.ModelSpec,
  limits: MC.Limits,
  mimeType?: string,
): { readonly durationSeconds: number } {
  function deny(d: string): never {
    refuse(`Refusing WAV (${spec.short_name}): ${d}`);
  }
  if (mimeType !== undefined && !WAV_MIMES.has(mimeType.trim().toLowerCase())) {
    deny(`unsupported mime_type "${mimeType}"; expected audio/wav`);
  }
  const maxBytes = readPositiveIntQuirk(spec, 'max_audio_bytes');
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
    deny(`size ${bytes.byteLength} bytes exceeds max_audio_bytes quirk (${maxBytes})`);
  }
  const dataLen = bytes.byteLength - WAV_HDR;
  const expected = Buffer.from(WAV_TEMPLATE);
  expected.writeUInt32LE(Math.max(0, bytes.byteLength - U32 * 2), U32);
  expected.writeUInt32LE(Math.max(0, dataLen), WAV_HDR - U32);
  if (dataLen <= 0 || dataLen % U16 !== 0 || !bytes.subarray(0, WAV_HDR).equals(expected)) {
    deny(
      'expected prepared 16 kHz mono 16-bit signed LE PCM WAV (exact 44-byte header, no metadata or trailing bytes)',
    );
  }
  const sec = dataLen / (WAV_RATE * U16);
  if (sec > limits.AUDIO_CHUNK_MAX_SECONDS)
    deny(`duration ${sec.toFixed(1)}s exceeds AUDIO_CHUNK_MAX_SECONDS`);
  const maxSec = readPositiveIntQuirk(spec, 'max_audio_seconds');
  if (maxSec !== undefined && sec > maxSec)
    deny(`duration ${sec.toFixed(1)}s exceeds max_audio_seconds quirk (${maxSec}s)`);
  return { durationSeconds: sec };
}

/** Strict sort parser: every verdict must match an input (item_id, window_index) once each. */
export function parseSortOutput(
  rawText: string,
  input: MC.SortJobInput,
  spec: MC.ModelSpec,
): MC.SortJobOutput {
  function bad(d: string, cause?: unknown): never {
    decodeFail(`${spec.short_name}: ${d}`, cause);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '')
        .trim(),
    );
  } catch (err) {
    bad('returned non-JSON sort output', err);
  }
  const rawList = (parsed as { verdicts?: unknown } | null)?.verdicts;
  const list = Array.isArray(rawList) ? rawList : Array.isArray(parsed) ? parsed : null;
  if (!list) bad('sort output missing verdicts array');
  const expected = new Set(input.items.map((i) => `${i.item_id}\0${i.window_index}`));
  if (list.length !== expected.size) bad(`sort verdict count ${list.length} !== ${expected.size}`);

  const seen = new Set<string>();
  const verdicts: MC.SortVerdict[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      bad('sort verdict must be an object');
    const r = entry as Record<string, unknown>;
    const okId = typeof r.item_id === 'string' && r.item_id.length > 0;
    const okWin = typeof r.window_index === 'number' && Number.isInteger(r.window_index);
    if (!okId || !okWin) bad('sort verdict missing item_id or integer window_index');
    const id = r.item_id as string;
    const win = r.window_index as number;
    const key = `${id}\0${win}`;
    if (!expected.has(key) || seen.has(key))
      bad(`sort verdict invalid or duplicate (${id}, ${win})`);
    seen.add(key);
    const level: MC.SortVerdictLevel =
      r.level === LEVEL_PRIVATE || r.level === 'Private'
        ? LEVEL_PRIVATE
        : r.level === LEVEL_SECURE || r.level === 'Secure'
          ? LEVEL_SECURE
          : bad(`invalid level ${JSON.stringify(r.level)} for "${id}"`);
    if (typeof r.reason !== 'string') bad(`missing reason for "${id}"`);
    verdicts.push({ item_id: id, window_index: win, level, reason: r.reason });
  }
  return { verdicts };
}

function extractCitations(text: string, input: MC.AnswerJobInput): MC.AnswerJobCitation[] {
  const valid = new Set(input.evidence.map((e) => e.item_id));
  const out: MC.AnswerJobCitation[] = [];
  for (const m of text.matchAll(/\[cite:([^:\]]+):(\d+)-(\d+)\]/g)) {
    if (valid.has(m[1]!))
      out.push({ item_id: m[1]!, start_char: Number(m[2]), end_char: Number(m[3]) });
  }
  return out;
}

export function buildEmbedBatches(
  input: MC.EmbedJobInput,
  spec: MC.ModelSpec,
): readonly (readonly MC.EmbedJobInput['items'][number][])[] {
  assertMaxInputChars(
    input.items.map((i) => i.text),
    spec,
  );
  for (const item of input.items) {
    if (item.image_bytes) assertMaxImageBytes(item.image_bytes.byteLength, spec);
  }
  return sliceBatches(input.items, readPositiveIntQuirk(spec, 'max_batch_items'));
}

function parseUsage(u?: RawUsage | null): TokenUsage | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const rawIn = u.prompt_tokens ?? u.input_tokens;
  const rawOut = u.completion_tokens ?? u.output_tokens;
  const hasIn = typeof rawIn === 'number' && Number.isFinite(rawIn);
  const hasOut = typeof rawOut === 'number' && Number.isFinite(rawOut);
  return hasIn || hasOut
    ? { inputTokens: hasIn ? rawIn : 0, outputTokens: hasOut ? rawOut : 0 }
    : undefined;
}

export const extractUsageFromPayload = (data: unknown): TokenUsage | undefined =>
  data && typeof data === 'object'
    ? parseUsage((data as { usage?: RawUsage | null }).usage)
    : undefined;

function chatStep(
  spec: MC.ModelSpec,
  payload: Record<string, unknown>,
  extras: Record<string, unknown>,
  fallbackInputChars: number,
  parseText: (text: string) => unknown,
  imageCount?: number,
  maxOutputTokens?: number,
): HttpJobStep {
  const body = {
    model: spec.provider_model_id,
    stream: true,
    stream_options: { include_usage: true },
    ...payload,
    ...extras,
  };
  return {
    path: '/chat/completions',
    payload: { kind: 'json', body },
    fallbackInputChars,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(imageCount !== undefined ? { imageCount } : {}),
    parseJson(data) {
      const r = data as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: RawUsage;
      } | null;
      const text = r?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') decodeFail(`${spec.short_name} missing chat text`);
      const usage = parseUsage(r?.usage);
      return { value: parseText(text), ...(usage ? { usage } : {}) };
    },
    parseSseEvent(data, acc) {
      const c = data as {
        choices?: Array<{ delta?: { content?: string } }>;
        usage?: RawUsage;
      } | null;
      const delta = c?.choices?.[0]?.delta?.content;
      if (typeof delta === 'string') acc.text += delta;
      const usage = parseUsage(c?.usage);
      if (usage) acc.usage = usage;
    },
    finalizeSse: (acc) => ({
      value: parseText(acc.text),
      ...(acc.usage ? { usage: acc.usage } : {}),
    }),
  };
}

export function consumeSseLine(
  raw: string,
  step: HttpJobStep,
  _spec: MC.ModelSpec,
  acc: StreamAccumulator,
): void {
  const line = raw.trim();
  if (!line.startsWith('data:')) return;
  const payload = line.slice(line.indexOf(':') + 1).trim();
  if (!payload || payload === '[DONE]') return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    decodeFail('Malformed SSE JSON', err);
  }
  step.parseSseEvent!(parsed, acc);
}

/** Pure builder for OpenAI-compatible HTTP job plans shared across adapters. */
export function buildOpenAIJobPlan<J extends MC.ModelJob>(
  job: J,
  spec: MC.ModelSpec,
  input: MC.ModelJobInputMap[J],
  limits: MC.Limits,
  media: PreparedMedia,
  extraChatBody?: (spec: MC.ModelSpec) => Readonly<Record<string, unknown>>,
): HttpJobPlan<J> {
  const extras: Record<string, unknown> = extraChatBody ? { ...extraChatBody(spec) } : {};
  const q = spec.quirks;
  if (q?.chat_template_kwargs && typeof q.chat_template_kwargs === 'object')
    extras.chat_template_kwargs = q.chat_template_kwargs;
  if (typeof q?.reasoning_effort === 'string') extras.reasoning_effort = q.reasoning_effort;
  const single = (step: HttpJobStep): HttpJobPlan<J> => ({
    steps: [step],
    assemble: (v) => v[0] as MC.ModelJobOutputMap[J],
  });

  if (job === 'sort') {
    const req = input as MC.SortJobInput;
    const sys = `${req.policy_prompt}\nReturn JSON {"verdicts":[{"item_id":string,"window_index":number,"level":0|10,"reason":string}]}.`;
    const usr = JSON.stringify(req.items);
    assertMaxInputChars([sys, usr], spec);
    const body = {
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: usr },
      ],
    };
    return single(
      chatStep(spec, body, extras, sys.length + usr.length, (t) => parseSortOutput(t, req, spec)),
    );
  }

  if (job === 'answer') {
    const req = input as MC.AnswerJobInput;
    const ev = req.evidence
      .map(
        (e) =>
          `[cite:${e.item_id}:${e.start_char}-${e.end_char}] ${e.title ?? ''} ${e.sender_line ?? ''}\n${e.text}`,
      )
      .join('\n---\n');
    const usr = `Question: ${req.question}\n\nEvidence:\n${ev}`;
    assertMaxInputChars([req.system_prompt, usr], spec);
    const messages = [
      { role: 'system', content: req.system_prompt },
      { role: 'user', content: usr },
    ];
    const body = {
      ...(req.max_output_tokens !== undefined ? { max_tokens: req.max_output_tokens } : {}),
      messages,
    };
    return single(
      chatStep(
        spec,
        body,
        extras,
        req.system_prompt.length + usr.length,
        (text) => ({ text, citations: extractCitations(text, req) }),
        undefined,
        req.max_output_tokens,
      ),
    );
  }

  if (job === 'see') {
    if (!media.imageBytes || !media.imageMimeType) refuse('See job requires prepared image bytes');
    assertMaxInputChars([FIXED_SEE_INSTRUCTION], spec);
    const url = `data:${media.imageMimeType};base64,${media.imageBytes.toString('base64')}`;
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: FIXED_SEE_INSTRUCTION },
          { type: 'image_url', image_url: { url } },
        ],
      },
    ];
    return single(
      chatStep(
        spec,
        { messages },
        extras,
        FIXED_SEE_INSTRUCTION.length,
        (t) => ({ text: t, extracted_text: t, description: t }),
        1,
      ),
    );
  }

  if (job === 'rerank') {
    const req = input as MC.RerankJobInput;
    assertMaxInputChars(
      req.documents.map((d) => d.text),
      spec,
    );
    const qBatch = readPositiveIntQuirk(spec, 'max_batch_items');
    const cap =
      qBatch !== undefined
        ? Math.min(qBatch, limits.RERANK_MAX_CANDIDATES)
        : limits.RERANK_MAX_CANDIDATES;
    const batches = sliceBatches(req.documents, cap);
    const steps: HttpJobStep[] = batches.map((batch) => ({
      path: '/rerank',
      payload: {
        kind: 'json',
        body: {
          model: spec.provider_model_id,
          query: req.query,
          documents: batch.map((d) => d.text),
          ...(req.top_n !== undefined ? { top_n: req.top_n } : {}),
        },
      },
      fallbackInputChars: req.query.length + batch.reduce((s, d) => s + d.text.length, 0) || 1,
      parseJson(data) {
        const res = (
          data as { results?: Array<{ index?: number; relevance_score?: number }> } | null
        )?.results;
        if (!Array.isArray(res)) decodeFail('Rerank response missing results array');
        const scores: MC.RerankScore[] = [];
        for (const item of res) {
          if (typeof item.index === 'number' && batch[item.index])
            scores.push({ id: batch[item.index]!.id, score: item.relevance_score ?? 0 });
        }
        return { value: scores };
      },
    }));
    return {
      steps,
      assemble(vals) {
        const flat = (vals as readonly (readonly MC.RerankScore[])[]).flat();
        const sorted = batches.length > 1 ? [...flat].sort((a, b) => b.score - a.score) : flat;
        return {
          results: req.top_n !== undefined ? sorted.slice(0, req.top_n) : sorted,
        } as unknown as MC.ModelJobOutputMap[J];
      },
    };
  }

  if (job === 'transcribe') {
    if (!media.audioBytes || media.audioDurationSeconds === undefined)
      refuse('Transcribe job requires prepared WAV bytes');
    const dur = media.audioDurationSeconds;
    return single({
      path: '/audio/transcriptions',
      payload: { kind: 'media-audio', wavBytes: media.audioBytes, modelId: spec.provider_model_id },
      fallbackInputChars: Math.max(1, media.audioBytes.byteLength),
      audioSeconds: dur,
      parseJson(data) {
        const r = data as {
          text?: string;
          language?: string;
          duration?: number;
          segments?: Array<{ start?: number; end?: number; text?: string }>;
        } | null;
        if (typeof r?.text !== 'string') decodeFail('Transcribe response missing text');
        const sec =
          typeof r.duration === 'number' && Number.isFinite(r.duration) ? r.duration : dur;
        const segs: MC.TranscribeSegment[] | undefined = Array.isArray(r.segments)
          ? r.segments.map((s) => ({
              start_sec: s.start ?? 0,
              end_sec: s.end ?? 0,
              text: s.text ?? '',
            }))
          : undefined;
        const out: MC.TranscribeJobOutput = {
          text: r.text,
          ...(typeof r.language === 'string' ? { language: r.language } : {}),
          duration_seconds: sec,
          ...(segs && segs.length > 0 ? { segments: segs } : {}),
        };
        return { value: out, audioSeconds: sec };
      },
      parseSseEvent(data, acc) {
        const ev = data as { delta?: string; text?: string } | null;
        if (typeof ev?.delta === 'string') acc.text += ev.delta;
        else if (typeof ev?.text === 'string') acc.text = ev.text;
      },
      finalizeSse: (acc) => ({
        value: { text: acc.text, duration_seconds: dur } as MC.TranscribeJobOutput,
        audioSeconds: dur,
      }),
    });
  }

  refuse(`Job "${job}" is not supported over HTTP`);
}
