// Pure request/response codecs, strict sort parser, and prepared media validators.
// Zero network calls, zero timers, zero provider names.

import { readFile } from 'node:fs/promises';
import { ModelCallError, readJudgeReply } from '@olympus/memory-core';
import type * as MC from '@olympus/memory-core';
import { safeInstanceOf } from './err-msg.ts';
import type { EndingKey } from './providers/endings.ts';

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

const tag = (s: MC.ModelSpec): string => `${s.provider}/${s.short_name}`;
const fmtIndices = (ids?: readonly number[]): string => {
  const ok = ids?.filter((x) => Number.isInteger(x) && x >= 0);
  if (!ok || ok.length === 0) return '';
  return ok.length === 1 ? ` (index ${ok[0]})` : ` (indices ${ok.join(', ')})`;
};

export interface ModelErrorNumbers {
  readonly status?: number;
  readonly waitMs?: number;
  readonly indices?: readonly number[];
  readonly actual?: number;
  readonly limit?: number;
  readonly billingUrl?: string;
}

const DETAIL_MSG = Object.freeze({
  input_max_chars: (s: MC.ModelSpec, n: ModelErrorNumbers) =>
    `Input exceeds ${s.short_name} max_input_chars (${n.actual ?? 0} > ${n.limit ?? 0})`,
  image_max_bytes: (s: MC.ModelSpec, n: ModelErrorNumbers) =>
    `Image exceeds ${s.short_name} max_image_bytes (${n.actual ?? 0} > ${n.limit ?? 0})`,
  audio_max_seconds_limit: (s: MC.ModelSpec) =>
    `Refusing WAV (${s.short_name}): duration exceeds AUDIO_CHUNK_MAX_SECONDS`,
  audio_max_seconds_quirk: (s: MC.ModelSpec, n: ModelErrorNumbers) =>
    `Refusing WAV (${s.short_name}): duration exceeds max_audio_seconds (${n.limit ?? 0}s)`,
  audio_format: (s: MC.ModelSpec) =>
    `Refusing WAV (${s.short_name}): expected 16 kHz mono 16-bit PCM WAV (44-byte header, no metadata)`,
  embed_task_missing: (s: MC.ModelSpec, n: ModelErrorNumbers) =>
    `Refusing embed (${s.short_name}): missing required task${fmtIndices(n.indices)}`,
  trust_anonymized: (s: MC.ModelSpec) => `${tag(s)}: listed as anonymized; nothing was sent`,
  attestation_failed: (s: MC.ModelSpec) => `${tag(s)}: attestation check failed; nothing was sent`,
  runner_library_missing: (s: MC.ModelSpec) =>
    `Embed helper fatal: native library missing (${s.short_name})`,
  runner_library_checksum: (s: MC.ModelSpec) =>
    `Embed helper fatal: native library SHA-256 mismatch (${s.short_name})`,
  runner_library_load: (s: MC.ModelSpec) =>
    `Embed helper fatal: failed to load native library (${s.short_name})`,
  embed_dimension_mismatch: (s: MC.ModelSpec, n: ModelErrorNumbers) =>
    `Local embed (${s.short_name}): embedding dimension ${n.actual ?? 0}, expected ${n.limit ?? 0}`,
  provider_credits_exhausted: (s: MC.ModelSpec, n: ModelErrorNumbers) =>
    `${tag(s)}: out of credits (HTTP ${n.status ?? 402}). ${
      n.billingUrl
        ? `Top up your account at ${n.billingUrl} and try again.`
        : 'Check your provider account balance and billing limits before trying again.'
    }`,
});

export type ModelErrorDetail = keyof typeof DETAIL_MSG;

export class CodecFailure extends Error {
  readonly failureKind: 'input_refused' | 'decode_failed';
  readonly detail?: ModelErrorDetail;
  readonly nums?: ModelErrorNumbers;
  constructor(
    failureKind: 'input_refused' | 'decode_failed',
    detail?: ModelErrorDetail,
    nums?: ModelErrorNumbers,
  ) {
    super(detail ?? failureKind);
    this.failureKind = failureKind;
    this.detail = detail;
    this.nums = nums;
  }
}

export const isCodecFailure = (err: unknown): err is CodecFailure =>
  safeInstanceOf(err, CodecFailure);
function refuse(detail?: ModelErrorDetail, nums?: ModelErrorNumbers): never {
  throw new CodecFailure('input_refused', detail, nums);
}
function decodeFail(): never {
  throw new CodecFailure('decode_failed');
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
}

export interface HttpJobStep {
  readonly path: string;
  readonly payload: StepPayload;
  readonly fallbackInputChars: number;
  readonly maxOutputTokens?: number;
  readonly audioSeconds?: number;
  readonly imageCount?: number;
  readonly undecidedIndices?: readonly number[];
  parseJson(data: unknown): unknown;
  parseSseEvent?(data: unknown, acc: StreamAccumulator): void;
  finalizeSse?(acc: StreamAccumulator): unknown;
}

export interface HttpJobPlan<J extends MC.ModelJob> {
  readonly steps: readonly HttpJobStep[];
  assemble(values: readonly unknown[]): MC.ModelJobOutputMap[J];
}

function formatEndingMessage(
  ending: EndingKey,
  spec: MC.ModelSpec,
  detail?: ModelErrorDetail,
  nums?: ModelErrorNumbers,
): string {
  const n = nums ?? {};
  if (detail) return DETAIL_MSG[detail](spec, n);
  if (ending === 'admit: ledger unavailable') {
    return `Spend could not be recorded (${tag(spec)}); nothing was sent`;
  }
  if (ending === 'headers: first byte stalls') {
    return `Stalled waiting for first byte (${tag(spec)})${n.waitMs !== undefined ? ` after ${n.waitMs}ms` : ''}`;
  }
  if (ending === 'body: stalls between bytes') {
    return `Stalled between bytes (${tag(spec)})${n.waitMs !== undefined ? ` after ${n.waitMs}ms` : ''}`;
  }
  if (ending === 'body: undecodable success') {
    return `${tag(spec)}: undecodable response${fmtIndices(n.indices)}`;
  }
  if (ending === 'any: caller cancels') return `Cancelled (${tag(spec)})`;
  if (n.status !== undefined) return `${tag(spec)}: HTTP ${n.status}`;
  if (n.waitMs !== undefined) return `${tag(spec)}: ${ending} (${n.waitMs}ms)`;
  return `${tag(spec)}: ${ending}`;
}

function createModelCallError(
  kind: MC.ModelCallErrorKind,
  spec: MC.ModelSpec,
  retryable: boolean,
  ending: EndingKey,
  detail?: ModelErrorDetail,
  nums?: ModelErrorNumbers,
  spend?: MC.ModelSpendReport,
): ModelCallError {
  return new ModelCallError(formatEndingMessage(ending, spec, detail, nums), {
    kind,
    provider: spec.provider,
    model_short_name: spec.short_name,
    retryable,
    spend,
  });
}

export const modelError = (
  kind: MC.ModelCallErrorKind,
  spec: MC.ModelSpec,
  retryable: boolean,
  ending: EndingKey,
  detail?: ModelErrorDetail,
  nums?: ModelErrorNumbers,
  spend?: MC.ModelSpendReport,
): ModelCallError => createModelCallError(kind, spec, retryable, ending, detail, nums, spend);

export const cancelledError = (spec: MC.ModelSpec, spend?: MC.ModelSpendReport): ModelCallError =>
  createModelCallError(
    'cancelled',
    spec,
    false,
    'any: caller cancels',
    undefined,
    undefined,
    spend,
  );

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
    if (t !== undefined && t.length > cap)
      refuse('input_max_chars', { actual: t.length, limit: cap });
  }
}

function assertMaxImageBytes(byteLength: number, spec: MC.ModelSpec): void {
  const cap = readPositiveIntQuirk(spec, 'max_image_bytes');
  if (cap !== undefined && byteLength > cap) {
    refuse('image_max_bytes', { actual: byteLength, limit: cap });
  }
}

async function readInput(filePath: string): Promise<Buffer> {
  try {
    return await readFile(filePath);
  } catch {
    refuse();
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
    const audioBytes = await readInput(req.audio_path);
    const { durationSeconds } = validatePreparedWav(audioBytes, spec, limits, req.mime_type);
    return { audioBytes, audioDurationSeconds: durationSeconds };
  }
  if (job === 'see') {
    const req = input as MC.SeeJobInput;
    const imageMimeType = req.mime_type.trim().toLowerCase();
    if (!IMAGE_MIMES.has(imageMimeType)) refuse();
    const imageBytes = req.image_bytes
      ? Buffer.from(req.image_bytes)
      : req.image_path
        ? await readInput(req.image_path)
        : null;
    if (!imageBytes) refuse();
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
  if (mimeType !== undefined && !WAV_MIMES.has(mimeType.trim().toLowerCase()))
    refuse('audio_format');
  const maxBytes = readPositiveIntQuirk(spec, 'max_audio_bytes');
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) refuse('audio_format');
  const dataLen = bytes.byteLength - WAV_HDR;
  const expected = Buffer.from(WAV_TEMPLATE);
  expected.writeUInt32LE(Math.max(0, bytes.byteLength - U32 * 2), U32);
  expected.writeUInt32LE(Math.max(0, dataLen), WAV_HDR - U32);
  if (dataLen <= 0 || dataLen % U16 !== 0 || !bytes.subarray(0, WAV_HDR).equals(expected)) {
    refuse('audio_format');
  }
  const sec = dataLen / (WAV_RATE * U16);
  if (sec > limits.AUDIO_CHUNK_MAX_SECONDS) refuse('audio_max_seconds_limit');
  const maxSec = readPositiveIntQuirk(spec, 'max_audio_seconds');
  if (maxSec !== undefined && sec > maxSec) refuse('audio_max_seconds_quirk', { limit: maxSec });
  return { durationSeconds: sec };
}

/** Reads a text sort reply strictly through L0's `readJudgeReply` contract. */
export function parseSortOutput(rawText: string, input: MC.SortJobInput): MC.SortJobOutput {
  const expected = new Set<number>();
  for (let i = 1; i <= input.items.length; i++) expected.add(i);
  const verdicts: MC.SortVerdict[] = [];
  for (const [index, v] of readJudgeReply(rawText, expected)) {
    const item = input.items[index - 1];
    if (!item) continue;
    verdicts.push({
      item_id: item.item_id,
      window_index: item.window_index,
      level: v.level,
      reason: v.category,
    });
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
  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    if (item.task !== 'query' && item.task !== 'document') {
      refuse('embed_task_missing', { indices: [i] });
    }
    if (item.image_bytes) assertMaxImageBytes(item.image_bytes.byteLength, spec);
  }
  return sliceBatches(input.items, readPositiveIntQuirk(spec, 'max_batch_items'));
}

export function extractUsageFromPayload(data: unknown): TokenUsage | undefined {
  const u = (data as { usage?: Record<string, unknown> | null } | null)?.usage;
  if (!u || typeof u !== 'object') return undefined;
  const rawIn = u.prompt_tokens ?? u.input_tokens;
  const rawOut = u.completion_tokens ?? u.output_tokens;
  const hasIn = typeof rawIn === 'number' && Number.isFinite(rawIn);
  const hasOut = typeof rawOut === 'number' && Number.isFinite(rawOut);
  return hasIn || hasOut
    ? { inputTokens: hasIn ? rawIn : 0, outputTokens: hasOut ? rawOut : 0 }
    : undefined;
}

function chatStep(
  spec: MC.ModelSpec,
  payload: Record<string, unknown>,
  extras: Record<string, unknown>,
  fallbackInputChars: number,
  parseText: (text: string) => unknown,
  imageCount?: number,
  maxOutputTokens?: number,
  undecidedIndices?: readonly number[],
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
    ...(undecidedIndices !== undefined ? { undecidedIndices } : {}),
    parseJson(data) {
      const r = data as { choices?: Array<{ message?: { content?: string } }> } | null;
      const text = r?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') decodeFail();
      return parseText(text);
    },
    parseSseEvent(data, acc) {
      const c = data as { choices?: Array<{ delta?: { content?: string } }> } | null;
      const delta = c?.choices?.[0]?.delta?.content;
      if (typeof delta === 'string') acc.text += delta;
    },
    finalizeSse: (acc) => parseText(acc.text),
  };
}

export function decodeJsonBody(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    decodeFail();
  }
}

export function decodeSseLine(raw: string): unknown | undefined {
  const line = raw.trim();
  if (!line.startsWith('data:')) return undefined;
  const payload = line.slice(line.indexOf(':') + 1).trim();
  if (!payload || payload === '[DONE]') return undefined;
  try {
    return JSON.parse(payload);
  } catch {
    decodeFail();
  }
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
    const sys = req.policy_prompt;
    const usr = JSON.stringify(req.items.map((item, idx) => ({ i: idx + 1, ...item })));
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
      chatStep(
        spec,
        body,
        extras,
        sys.length + usr.length,
        (t) => parseSortOutput(t, req),
        undefined,
        undefined,
        req.items.map((_, i) => i),
      ),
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
    const body = {
      ...(req.max_output_tokens !== undefined ? { max_tokens: req.max_output_tokens } : {}),
      messages: [
        { role: 'system', content: req.system_prompt },
        { role: 'user', content: usr },
      ],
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
    if (!media.imageBytes || !media.imageMimeType) refuse();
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
    const maxDocChars = readPositiveIntQuirk(spec, 'max_doc_chars');
    const queryText = maxDocChars !== undefined ? req.query.slice(0, maxDocChars) : req.query;
    const preparedDocs =
      maxDocChars !== undefined
        ? req.documents.map((d) => ({
            id: d.id,
            text: d.text.length > maxDocChars ? d.text.slice(0, maxDocChars) : d.text,
          }))
        : req.documents;
    assertMaxInputChars(
      preparedDocs.map((d) => d.text),
      spec,
    );
    const qBatch = readPositiveIntQuirk(spec, 'max_batch_items');
    const cap = Math.min(qBatch ?? limits.RERANK_MAX_CANDIDATES, limits.RERANK_MAX_CANDIDATES);
    const batches = sliceBatches(preparedDocs, cap);
    const steps: HttpJobStep[] = batches.map((batch) => ({
      path: '/rerank',
      payload: {
        kind: 'json',
        body: {
          model: spec.provider_model_id,
          query: queryText,
          documents: batch.map((d) => d.text),
          ...(req.top_n !== undefined ? { top_n: req.top_n } : {}),
        },
      },
      fallbackInputChars: queryText.length + batch.reduce((s, d) => s + d.text.length, 0) || 1,
      parseJson(data) {
        const res = (
          data as { results?: Array<{ index?: number; relevance_score?: number }> } | null
        )?.results;
        if (!Array.isArray(res)) decodeFail();
        const scores: MC.RerankScore[] = [];
        for (const item of res) {
          if (typeof item.index === 'number' && batch[item.index])
            scores.push({ id: batch[item.index]!.id, score: item.relevance_score ?? 0 });
        }
        return scores;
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
    if (!media.audioBytes || media.audioDurationSeconds === undefined) refuse('audio_format');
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
          segments?: Array<{ start?: number; end?: number; text?: string }>;
        } | null;
        if (typeof r?.text !== 'string') decodeFail();
        const segs: MC.TranscribeSegment[] | undefined = Array.isArray(r.segments)
          ? r.segments.map((s) => ({
              start_sec: s.start ?? 0,
              end_sec: s.end ?? 0,
              text: s.text ?? '',
            }))
          : undefined;
        return {
          text: r.text,
          ...(typeof r.language === 'string' ? { language: r.language } : {}),
          duration_seconds: dur,
          ...(segs && segs.length > 0 ? { segments: segs } : {}),
        } satisfies MC.TranscribeJobOutput;
      },
      parseSseEvent(data, acc) {
        const ev = data as { delta?: string; text?: string } | null;
        if (typeof ev?.delta === 'string') acc.text += ev.delta;
        else if (typeof ev?.text === 'string') acc.text = ev.text;
      },
      finalizeSse: (acc): MC.TranscribeJobOutput => ({ text: acc.text, duration_seconds: dur }),
    });
  }

  refuse();
}
