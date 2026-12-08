// Pure request/response codecs, strict sort parser, and prepared media validators.
// Zero network calls, zero timers, zero provider names.

import { readFile } from 'node:fs/promises';
import {
  LEVEL_PRIVATE, LEVEL_SECURE, ModelCallError,
  type AnswerJobCitation, type AnswerJobInput, type EmbedJobInput, type Limits,
  type ModelCallErrorKind, type ModelJob, type ModelJobInputMap, type ModelJobOutputMap,
  type ModelSpec, type ModelSpendReport, type RerankJobInput, type RerankScore,
  type SeeJobInput, type SortJobInput, type SortJobOutput, type SortVerdict,
  type SortVerdictLevel, type TranscribeJobInput, type TranscribeJobOutput,
  type TranscribeSegment,
} from '@olympus/memory-core';

export const FIXED_SEE_INSTRUCTION =
  'Transcribe all visible text and briefly describe what the image shows.';
export const FIXED_AUDIO_FILENAME = 'audio.wav';
export const FIXED_AUDIO_MIME = 'audio/wav';

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const ALLOWED_WAV_MIMES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav']);
const U16 = Uint16Array.BYTES_PER_ELEMENT;
const U32 = Uint32Array.BYTES_PER_ELEMENT;
const WAV_SAMPLE_RATE = 16_000; // number-ok: prepared WAV format (16 kHz)
const WAV_BITS_PER_SAMPLE = 16; // number-ok: prepared WAV format (16-bit PCM)
const WAV_FMT_BYTES = 16; // number-ok: standard RIFF PCM fmt chunk size

export interface TokenUsage { readonly inputTokens: number; readonly outputTokens: number }
export interface PreparedMedia {
  readonly audioBytes?: Buffer;
  readonly audioDurationSeconds?: number;
  readonly imageBytes?: Buffer;
  readonly imageMimeType?: string;
}
export type StepPayload =
  | { readonly kind: 'json'; readonly body: Record<string, unknown> }
  | { readonly kind: 'media-audio'; readonly wavBytes: Buffer; readonly modelId: string };
export interface StreamAccumulator { text: string; usage?: TokenUsage }
export interface StepParseResult {
  readonly value: unknown;
  readonly usage?: TokenUsage;
  readonly outputChars?: number;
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
export interface HttpJobPlan<J extends ModelJob> {
  readonly steps: readonly HttpJobStep[];
  assemble(values: readonly unknown[]): ModelJobOutputMap[J];
}

type RawUsage = { prompt_tokens?: number; completion_tokens?: number };
type RawChat = {
  choices?: Array<{ message?: { content?: string }; delta?: { content?: string } }>;
  usage?: RawUsage;
};
type RawTranscribe = {
  text?: string;
  language?: string;
  duration?: number;
  segments?: Array<{ start?: number; end?: number; text?: string }>;
};

export function modelError(
  kind: ModelCallErrorKind,
  spec: ModelSpec,
  retryable: boolean,
  message: string,
  cause?: unknown,
  spend?: ModelSpendReport,
): ModelCallError {
  return new ModelCallError(message, {
    kind, provider: spec.provider, model_short_name: spec.short_name, retryable, cause, spend,
  });
}

export function cancelledError(
  spec: ModelSpec,
  cause?: unknown,
  spend?: ModelSpendReport,
): ModelCallError {
  const msg = `Cancelled (${spec.provider}/${spec.short_name})`;
  return modelError('cancelled', spec, false, msg, cause, spend);
}

export function readPositiveIntQuirk(spec: ModelSpec, key: string): number | undefined {
  const v = spec.quirks?.[key];
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}

export function readNonNegativeQuirk(spec: ModelSpec, key: string): number | undefined {
  const v = spec.quirks?.[key];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export function sliceBatches<T>(
  items: readonly T[],
  batchSize: number | undefined,
): readonly (readonly T[])[] {
  if (items.length === 0) return [];
  const size = batchSize && batchSize > 0 ? batchSize : items.length;
  if (items.length <= size) return [items];
  const out: (readonly T[])[] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function assertMaxInputChars(texts: readonly (string | undefined)[], spec: ModelSpec): void {
  const cap = readPositiveIntQuirk(spec, 'max_input_chars');
  if (cap === undefined) return;
  for (const t of texts) {
    if (t !== undefined && t.length > cap) {
      const msg = `Input exceeds ${spec.short_name} max_input_chars quirk (${t.length} > ${cap})`;
      throw modelError('provider_error', spec, false, msg);
    }
  }
}

export function assertMaxImageBytes(byteLength: number, spec: ModelSpec): void {
  const cap = readPositiveIntQuirk(spec, 'max_image_bytes');
  if (cap !== undefined && byteLength > cap) {
    const msg = `Image exceeds ${spec.short_name} max_image_bytes quirk (${byteLength} > ${cap})`;
    throw modelError('provider_error', spec, false, msg);
  }
}

export function validateImageMimeType(mimeType: string, spec: ModelSpec): string {
  const normalized = mimeType.trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(normalized)) {
    throw modelError('provider_error', spec, false, `Unsupported image mime_type "${mimeType}"`);
  }
  return normalized;
}

async function readLocalInputFile(filePath: string, spec: ModelSpec): Promise<Buffer> {
  try {
    return await readFile(filePath);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const msg = `Failed to read file for ${spec.short_name}: ${raw}`;
    throw modelError('provider_error', spec, false, msg, err);
  }
}

export async function prepareMedia<J extends ModelJob>(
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

/** Validates lane L9 prepared WAV: 16 kHz mono 16-bit LE PCM, metadata stripped, <= row 66. */
export function validatePreparedWav(
  bytes: Buffer,
  spec: ModelSpec,
  limits: Limits,
  mimeType?: string,
): { readonly durationSeconds: number } {
  function refuse(detail: string): never {
    throw modelError('provider_error', spec, false, `Refusing WAV (${spec.short_name}): ${detail}`);
  }
  if (mimeType !== undefined && !ALLOWED_WAV_MIMES.has(mimeType.trim().toLowerCase())) {
    refuse(`unsupported mime_type "${mimeType}"; expected audio/wav`);
  }
  const riffLen = U32 + U32 + U32;
  const isWave =
    bytes.byteLength >= riffLen &&
    bytes.toString('ascii', 0, U32) === 'RIFF' &&
    bytes.toString('ascii', U32 + U32, riffLen) === 'WAVE';
  if (!isWave) refuse('expected prepared RIFF/WAVE PCM WAV file');
  const maxBytes = readPositiveIntQuirk(spec, 'max_audio_bytes');
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
    refuse(`size ${bytes.byteLength} bytes exceeds max_audio_bytes quirk (${maxBytes})`);
  }

  let pos = riffLen;
  let fmtSeen = false;
  let dataLen = -1;
  let byteRate = 0;
  let blockAlign = 0;
  while (pos + U32 + U32 <= bytes.byteLength) {
    const id = bytes.toString('ascii', pos, pos + U32);
    pos += U32;
    const size = bytes.readUInt32LE(pos);
    pos += U32;
    if (pos + size > bytes.byteLength) refuse(`truncated "${id}" chunk`);
    if (id === 'fmt ') {
      if (fmtSeen || size !== WAV_FMT_BYTES) refuse('expected one 16-byte PCM fmt chunk');
      fmtSeen = true;
      byteRate = bytes.readUInt32LE(pos + U16 + U16 + U32);
      blockAlign = bytes.readUInt16LE(pos + U16 + U16 + U32 + U32);
      const valid =
        bytes.readUInt16LE(pos) === 1 &&
        bytes.readUInt16LE(pos + U16) === 1 &&
        bytes.readUInt32LE(pos + U16 + U16) === WAV_SAMPLE_RATE &&
        bytes.readUInt16LE(pos + U16 + U16 + U32 + U32 + U16) === WAV_BITS_PER_SAMPLE &&
        blockAlign === U16 &&
        byteRate === WAV_SAMPLE_RATE * U16;
      if (!valid) refuse('expected 16 kHz mono 16-bit signed LE PCM WAV');
    } else if (id === 'data') {
      if (dataLen >= 0) refuse('multiple data chunks are not allowed');
      dataLen = size;
    } else {
      refuse(`unstripped metadata chunk "${id}" is not allowed`);
    }
    pos += size + (size % U16);
  }
  if (!fmtSeen || dataLen <= 0 || dataLen % blockAlign !== 0) refuse('missing or bad PCM data');
  const durationSeconds = dataLen / byteRate;
  if (durationSeconds > limits.AUDIO_CHUNK_MAX_SECONDS) {
    refuse(`duration ${durationSeconds.toFixed(1)}s exceeds AUDIO_CHUNK_MAX_SECONDS`);
  }
  const maxSec = readPositiveIntQuirk(spec, 'max_audio_seconds');
  if (maxSec !== undefined && durationSeconds > maxSec) {
    refuse(`duration ${durationSeconds.toFixed(1)}s exceeds max_audio_seconds quirk (${maxSec}s)`);
  }
  return { durationSeconds };
}

/** Strict sort parser: every verdict must match an input (item_id, window_index) once each. */
export function parseSortOutput(
  rawText: string,
  input: SortJobInput,
  spec: ModelSpec,
): SortJobOutput {
  function bad(detail: string, cause?: unknown): never {
    throw modelError('bad_output', spec, false, `${spec.short_name}: ${detail}`, cause);
  }
  let parsed: unknown;
  try {
    const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    parsed = JSON.parse(cleaned);
  } catch (err) {
    bad('returned non-JSON sort output', err);
  }
  const obj = parsed as { verdicts?: unknown } | null;
  const list = Array.isArray(obj?.verdicts) ? obj.verdicts : Array.isArray(parsed) ? parsed : null;
  if (!list) bad('sort output missing verdicts array');
  const expected = new Set(input.items.map((i) => `${i.item_id}\0${i.window_index}`));
  if (list.length !== expected.size) bad(`sort verdict count ${list.length} !== ${expected.size}`);

  const seen = new Set<string>();
  const verdicts: SortVerdict[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      bad('sort verdict must be an object');
    }
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec.item_id !== 'string' ||
      !rec.item_id ||
      typeof rec.window_index !== 'number' ||
      !Number.isInteger(rec.window_index)
    ) {
      bad('sort verdict missing item_id or integer window_index');
    }
    const key = `${rec.item_id}\0${rec.window_index}`;
    if (!expected.has(key) || seen.has(key)) {
      bad(`sort verdict invalid or duplicate (${rec.item_id}, ${rec.window_index})`);
    }
    seen.add(key);
    let level: SortVerdictLevel;
    if (rec.level === LEVEL_PRIVATE || rec.level === 'Private') level = LEVEL_PRIVATE;
    else if (rec.level === LEVEL_SECURE || rec.level === 'Secure') level = LEVEL_SECURE;
    else bad(`invalid level ${JSON.stringify(rec.level)} for "${rec.item_id}"`);
    if (typeof rec.reason !== 'string') bad(`missing reason for "${rec.item_id}"`);
    verdicts.push({
      item_id: rec.item_id,
      window_index: rec.window_index,
      level,
      reason: rec.reason,
    });
  }
  return { verdicts };
}

export function extractCitations(text: string, input: AnswerJobInput): AnswerJobCitation[] {
  const valid = new Set(input.evidence.map((e) => e.item_id));
  const out: AnswerJobCitation[] = [];
  const re = /\[cite:([^:\]]+):(\d+)-(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (valid.has(m[1]!)) {
      out.push({ item_id: m[1]!, start_char: Number(m[2]), end_char: Number(m[3]) });
    }
  }
  return out;
}

export function buildEmbedBatches(
  input: EmbedJobInput,
  spec: ModelSpec,
): readonly (readonly EmbedJobInput['items'][number][])[] {
  assertMaxInputChars(input.items.map((i) => i.text), spec);
  for (const item of input.items) {
    if (item.image_bytes) assertMaxImageBytes(item.image_bytes.byteLength, spec);
  }
  return sliceBatches(input.items, readPositiveIntQuirk(spec, 'max_batch_items'));
}

function parseUsage(u?: RawUsage): TokenUsage | undefined {
  if (!u) return undefined;
  return { inputTokens: u.prompt_tokens ?? 0, outputTokens: u.completion_tokens ?? 0 };
}

function chatStep(
  spec: ModelSpec,
  payload: Record<string, unknown>,
  extras: Record<string, unknown>,
  fallbackInputChars: number,
  parseText: (text: string) => unknown,
  imageCount?: number,
  maxOutputTokens?: number,
): HttpJobStep {
  return {
    path: '/chat/completions',
    payload: {
      kind: 'json',
      body: {
        model: spec.provider_model_id,
        stream: true,
        stream_options: { include_usage: true },
        ...payload,
        ...extras,
      },
    },
    fallbackInputChars,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(imageCount !== undefined ? { imageCount } : {}),
    parseJson(data) {
      const r = data as RawChat | null;
      const text = r?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') {
        throw modelError('bad_output', spec, false, `${spec.short_name} missing chat text`);
      }
      const usage = parseUsage(r?.usage);
      return { value: parseText(text), ...(usage ? { usage } : {}), outputChars: text.length };
    },
    parseSseEvent(data, acc) {
      const c = data as RawChat | null;
      const delta = c?.choices?.[0]?.delta?.content;
      if (typeof delta === 'string') acc.text += delta;
      const usage = parseUsage(c?.usage);
      if (usage) acc.usage = usage;
    },
    finalizeSse(acc) {
      return {
        value: parseText(acc.text),
        ...(acc.usage ? { usage: acc.usage } : {}),
        outputChars: acc.text.length,
      };
    },
  };
}

export function consumeSseLine(
  raw: string,
  step: HttpJobStep,
  spec: ModelSpec,
  acc: StreamAccumulator,
): void {
  const line = raw.trim();
  if (!line.startsWith('data:')) {
    return;
  }
  const payload = line.slice(line.indexOf(':') + 1).trim();
  if (!payload || payload === '[DONE]') {
    return;
  }
  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(payload);
  } catch (err) {
    throw modelError('bad_output', spec, false, 'Malformed SSE JSON', err);
  }
  step.parseSseEvent!(parsedPayload, acc);
}

/** Pure builder for OpenAI-compatible HTTP job plans shared across adapters. */
export function buildOpenAIJobPlan<J extends ModelJob>(
  job: J,
  spec: ModelSpec,
  input: ModelJobInputMap[J],
  limits: Limits,
  media: PreparedMedia,
  extraChatBody?: (spec: ModelSpec) => Readonly<Record<string, unknown>>,
): HttpJobPlan<J> {
  const extras: Record<string, unknown> = extraChatBody ? { ...extraChatBody(spec) } : {};
  if (spec.quirks?.chat_template_kwargs && typeof spec.quirks.chat_template_kwargs === 'object') {
    extras.chat_template_kwargs = spec.quirks.chat_template_kwargs;
  }
  if (typeof spec.quirks?.reasoning_effort === 'string') {
    extras.reasoning_effort = spec.quirks.reasoning_effort;
  }

  if (job === 'sort') {
    const req = input as SortJobInput;
    const sys =
      `${req.policy_prompt}\n` +
      'Return JSON {"verdicts":[{"item_id":string,"window_index":number,' +
      '"level":0|10,"reason":string}]}.';
    const usr = JSON.stringify(req.items);
    assertMaxInputChars([sys, usr], spec);
    const messages = [{ role: 'system', content: sys }, { role: 'user', content: usr }];
    const body = { temperature: 0, response_format: { type: 'json_object' }, messages };
    const step = chatStep(spec, body, extras, sys.length + usr.length, (t) =>
      parseSortOutput(t, req, spec),
    );
    return { steps: [step], assemble: (v) => v[0] as ModelJobOutputMap[J] };
  }

  if (job === 'answer') {
    const req = input as AnswerJobInput;
    const ev = req.evidence
      .map((e) => {
        const hdr = `[cite:${e.item_id}:${e.start_char}-${e.end_char}]`;
        return `${hdr} ${e.title ?? ''} ${e.sender_line ?? ''}\n${e.text}`;
      })
      .join('\n---\n');
    const usr = `Question: ${req.question}\n\nEvidence:\n${ev}`;
    assertMaxInputChars([req.system_prompt, usr], spec);
    const body = {
      ...(req.max_output_tokens !== undefined ? { max_tokens: req.max_output_tokens } : {}),
      messages: [{ role: 'system', content: req.system_prompt }, { role: 'user', content: usr }],
    };
    const step = chatStep(
      spec,
      body,
      extras,
      req.system_prompt.length + usr.length,
      (text) => ({
        text,
        citations: extractCitations(text, req),
      }),
      undefined,
      req.max_output_tokens,
    );
    return { steps: [step], assemble: (v) => v[0] as ModelJobOutputMap[J] };
  }

  if (job === 'see') {
    if (!media.imageBytes || !media.imageMimeType) {
      throw modelError('provider_error', spec, false, 'See job requires prepared image bytes');
    }
    assertMaxInputChars([FIXED_SEE_INSTRUCTION], spec);
    const url = `data:${media.imageMimeType};base64,${media.imageBytes.toString('base64')}`;
    const content = [
      { type: 'text', text: FIXED_SEE_INSTRUCTION },
      { type: 'image_url', image_url: { url } },
    ];
    const step = chatStep(
      spec,
      { messages: [{ role: 'user', content }] },
      extras,
      FIXED_SEE_INSTRUCTION.length,
      (text) => ({ text, extracted_text: text, description: text }),
      1,
    );
    return { steps: [step], assemble: (v) => v[0] as ModelJobOutputMap[J] };
  }

  if (job === 'rerank') {
    const req = input as RerankJobInput;
    assertMaxInputChars(req.documents.map((d) => d.text), spec);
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
        const r = data as { results?: Array<{ index?: number; relevance_score?: number }> } | null;
        if (!Array.isArray(r?.results)) {
          throw modelError('bad_output', spec, false, 'Rerank response missing results array');
        }
        const scores: RerankScore[] = [];
        for (const item of r.results) {
          if (typeof item.index === 'number' && batch[item.index]) {
            scores.push({ id: batch[item.index]!.id, score: item.relevance_score ?? 0 });
          }
        }
        return { value: scores };
      },
    }));
    return {
      steps,
      assemble(vals) {
        const flat = (vals as readonly (readonly RerankScore[])[]).flat();
        const sorted = batches.length > 1 ? [...flat].sort((a, b) => b.score - a.score) : flat;
        const results = req.top_n !== undefined ? sorted.slice(0, req.top_n) : sorted;
        return { results } as unknown as ModelJobOutputMap[J];
      },
    };
  }

  if (job === 'transcribe') {
    if (!media.audioBytes || media.audioDurationSeconds === undefined) {
      throw modelError('provider_error', spec, false, 'Transcribe job requires prepared WAV bytes');
    }
    const dur = media.audioDurationSeconds;
    const step: HttpJobStep = {
      path: '/audio/transcriptions',
      payload: { kind: 'media-audio', wavBytes: media.audioBytes, modelId: spec.provider_model_id },
      fallbackInputChars: Math.max(1, media.audioBytes.byteLength),
      audioSeconds: dur,
      parseJson(data) {
        const r = data as RawTranscribe | null;
        if (typeof r?.text !== 'string') {
          throw modelError('bad_output', spec, false, 'Transcribe response missing text');
        }
        const durationSeconds =
          typeof r.duration === 'number' && Number.isFinite(r.duration) ? r.duration : dur;
        const segments: TranscribeSegment[] | undefined = Array.isArray(r.segments)
          ? r.segments.map((s) => ({
              start_sec: s.start ?? 0,
              end_sec: s.end ?? 0,
              text: s.text ?? '',
            }))
          : undefined;
        const out: TranscribeJobOutput = {
          text: r.text,
          ...(typeof r.language === 'string' ? { language: r.language } : {}),
          duration_seconds: durationSeconds,
          ...(segments && segments.length > 0 ? { segments } : {}),
        };
        return { value: out, outputChars: r.text.length, audioSeconds: durationSeconds };
      },
      parseSseEvent(data, acc) {
        const ev = data as { delta?: string; text?: string } | null;
        if (typeof ev?.delta === 'string') acc.text += ev.delta;
        else if (typeof ev?.text === 'string') acc.text = ev.text;
      },
      finalizeSse(acc) {
        return {
          value: { text: acc.text, duration_seconds: dur } as TranscribeJobOutput,
          outputChars: acc.text.length,
          audioSeconds: dur,
        };
      },
    };
    return { steps: [step], assemble: (v) => v[0] as ModelJobOutputMap[J] };
  }

  throw modelError('provider_error', spec, false, `Job "${job}" is not supported over HTTP`);
}
