// Audio preparation, silence-aware chunking, and transcription extractor (Plan 4.2, R23, P14).
// All file parsing, 16 kHz mono re-encoding, silencedetect, and slicing run inside the no-network sandbox.

import { spawn } from 'node:child_process';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { ExtractRequest, ExtractResult, ExtractSection, Extractor, Limits, ModelRouter } from '@olympus/memory-core';
import { normalizeMime, readStdinJson, resolveNoNetworkSandbox, runSandboxedChild, validateExtractInput, writeStdoutLine } from './runner.ts';
import type { SandboxProbe, SandboxResolution } from './runner.ts';

export const AUDIO_MIME_TYPES = [
  'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/opus', 'audio/mpeg', 'audio/mp3',
  'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/flac', 'audio/x-flac', 'audio/amr',
] as const;

const AUDIO_EXTENSIONS = new Set(['.wav', '.wave', '.ogg', '.oga', '.opus', '.mp3', '.m4a', '.aac', '.webm', '.flac', '.amr']);
const WAV_SPEC = { riffHdr: 12, chunkHdr: 8, fourCC: 4, fmtMin: 16, header: 44, riffBase: 36 } as const; // number-ok: RIFF/WAVE binary spec
const PREP_FLAG = '--olympus-audio-prep', AUDIO_IPC = '\u001eOLYMPUS_AUDIO:', SILENCE_FILTER = 'silencedetect=noise=-35dB:d=0.3';
const AUDIO_SELF = resolve(fileURLToPath(import.meta.url));

export interface WavInfo {
  readonly audioFormat: number; readonly channels: number; readonly sampleRate: number; readonly bitsPerSample: number;
  readonly blockAlign: number; readonly byteRate: number; readonly dataOffset: number; readonly dataSize: number;
  readonly declaredDataSize: number; readonly truncated: boolean; readonly durationSeconds: number;
}
export interface SilenceInterval { readonly startSec: number; readonly endSec: number; }
export interface AudioChunkPlan { readonly index: number; readonly startByte: number; readonly endByte: number; readonly startSec: number; readonly endSec: number; readonly cutAtSilence: boolean; }
export interface AudioProgress { readonly item_id: string; readonly completedChunks: number; readonly totalChunks: number; readonly startSec: number; readonly endSec: number; readonly cutAtSilence: boolean; }
export interface AudioExtractorOptions {
  readonly models: Pick<ModelRouter, 'run'>; readonly name?: string;
  readonly limits?: Partial<Pick<Limits, 'EXTRACT_MAX_FILE_BYTES' | 'EXTRACT_CHILD_STALL_MS' | 'AUDIO_CHUNK_MAX_SECONDS'>>;
  readonly languageHint?: string; readonly priority?: 'interactive' | 'background';
  readonly ffmpegCommand?: string; readonly sandbox?: SandboxProbe; readonly onProgress?: (progress: AudioProgress) => void;
}
interface PreparedChunk { readonly path: string; readonly startSec: number; readonly endSec: number; readonly cutAtSilence: boolean; }
type PrepResult =
  | { readonly status: 'ok'; readonly chunks: readonly PreparedChunk[]; readonly partial: boolean; readonly partialReason?: string }
  | { readonly status: 'empty'; readonly reason: string } | { readonly status: 'failed'; readonly error: string };

const ascii4 = (buf: Uint8Array, off: number): string => Buffer.from(buf.buffer, buf.byteOffset + off, WAV_SPEC.fourCC).toString('ascii');

/** Parses a RIFF/WAVE linear PCM header and reports whether data is shorter than declared. */
export function parseWavHeader(buf: Uint8Array): WavInfo | null {
  if (buf.byteLength < WAV_SPEC.riffHdr || ascii4(buf, 0) !== 'RIFF' || ascii4(buf, WAV_SPEC.chunkHdr) !== 'WAVE') return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let audioFormat = 0, channels = 0, sampleRate = 0, byteRate = 0, blockAlign = 0, bitsPerSample = 0;
  let hasFmt = false, dataOffset = -1, dataSize = 0, declaredDataSize = 0;
  for (let pos = WAV_SPEC.riffHdr; pos + WAV_SPEC.chunkHdr <= buf.byteLength;) {
    const tag = ascii4(buf, pos), size = view.getUint32(pos + WAV_SPEC.fourCC, true), body = pos + WAV_SPEC.chunkHdr;
    if (tag === 'fmt ' && size >= WAV_SPEC.fmtMin && body + WAV_SPEC.fmtMin <= buf.byteLength) {
      audioFormat = view.getUint16(body, true); channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + WAV_SPEC.fourCC, true); byteRate = view.getUint32(body + WAV_SPEC.chunkHdr, true);
      blockAlign = view.getUint16(body + WAV_SPEC.riffHdr, true); bitsPerSample = view.getUint16(body + WAV_SPEC.riffHdr + 2, true);
      hasFmt = true;
    } else if (tag === 'data') { dataOffset = body; declaredDataSize = size; dataSize = Math.min(size, Math.max(0, buf.byteLength - body)); break; }
    const step = WAV_SPEC.chunkHdr + size + (size & 1);
    if (step <= 0 || pos + step <= pos) break;
    pos += step;
  }
  if (!hasFmt || dataOffset < 0 || audioFormat !== 1 || channels < 1 || sampleRate < 1 || blockAlign < 1 || byteRate < 1) return null;
  return { audioFormat, channels, sampleRate, bitsPerSample, blockAlign, byteRate, dataOffset, dataSize, declaredDataSize, truncated: dataSize < declaredDataSize, durationSeconds: dataSize / byteRate };
}

/** Builds a standalone 44-byte-header PCM WAV buffer from format metadata and raw PCM bytes. */
export function buildWavBuffer(info: WavInfo, pcm: Uint8Array): Uint8Array {
  const out = Buffer.alloc(WAV_SPEC.header + pcm.byteLength), v = new DataView(out.buffer, out.byteOffset, WAV_SPEC.header);
  let p = 0;
  const wStr = (s: string): void => { out.write(s, p, 'ascii'); p += s.length; };
  const w32 = (n: number): void => { v.setUint32(p, n, true); p += WAV_SPEC.fourCC; };
  const w16 = (n: number): void => { v.setUint16(p, n, true); p += 2; };
  wStr('RIFF'); w32(WAV_SPEC.riffBase + pcm.byteLength); wStr('WAVEfmt '); w32(WAV_SPEC.fmtMin);
  w16(1); w16(info.channels); w32(info.sampleRate); w32(info.byteRate); w16(info.blockAlign); w16(info.bitsPerSample);
  wStr('data'); w32(pcm.byteLength); out.set(pcm, WAV_SPEC.header);
  return out;
}

/** Extracts silence intervals reported by ffmpeg's silencedetect filter. */
export function parseSilenceDetectOutput(stderr: string, durationSeconds: number): readonly SilenceInterval[] {
  const intervals: SilenceInterval[] = [];
  let pendingStart: number | null = null;
  for (const line of stderr.split('\n')) {
    const sm = /silence_start:\s*([0-9.+-]+)/.exec(line);
    if (sm) { const s = Number(sm[1]); if (Number.isFinite(s)) pendingStart = Math.max(0, s); continue; }
    const em = /silence_end:\s*([0-9.+-]+)/.exec(line);
    if (em) {
      const e = Number(em[1]), start = pendingStart ?? Math.max(0, e);
      if (Number.isFinite(e) && e >= start) intervals.push({ startSec: start, endSec: Math.min(durationSeconds, e) });
      pendingStart = null;
    }
  }
  if (pendingStart !== null && durationSeconds >= pendingStart) intervals.push({ startSec: pendingStart, endSec: durationSeconds });
  return intervals;
}

/** Plans frame-aligned chunks capped only by AUDIO_CHUNK_MAX_SECONDS, cutting at the latest silence in window. */
export function planAudioChunks(info: WavInfo, maxChunkSeconds: number, silences: readonly SilenceInterval[] = []): readonly AudioChunkPlan[] {
  const maxStep = Math.max(info.blockAlign, Math.floor(Math.floor(maxChunkSeconds * info.byteRate) / info.blockAlign) * info.blockAlign);
  if (info.dataSize <= maxStep) return [{ index: 0, startByte: 0, endByte: info.dataSize, startSec: 0, endSec: info.durationSeconds, cutAtSilence: false }];
  const sorted = [...silences].sort((a, b) => a.startSec - b.startSec), plans: AudioChunkPlan[] = [];
  for (let startByte = 0, index = 0; startByte < info.dataSize; index += 1) {
    if (info.dataSize - startByte <= maxStep) { plans.push({ index, startByte, endByte: info.dataSize, startSec: startByte / info.byteRate, endSec: info.durationSeconds, cutAtSilence: false }); break; }
    const startSec = startByte / info.byteRate, limitByte = startByte + maxStep, limitSec = limitByte / info.byteRate;
    let cutByte = limitByte, cutAtSilence = false;
    for (let j = sorted.length - 1; j >= 0; j -= 1) {
      const s = sorted[j]!;
      if (s.startSec > startSec && s.startSec < limitSec) {
        const aligned = Math.floor(Math.floor(((s.startSec + Math.min(s.endSec, limitSec)) / 2) * info.byteRate) / info.blockAlign) * info.blockAlign;
        if (aligned > startByte && aligned <= limitByte) { cutByte = aligned; cutAtSilence = true; break; }
      }
    }
    plans.push({ index, startByte, endByte: cutByte, startSec, endSec: cutByte / info.byteRate, cutAtSilence });
    startByte = cutByte;
  }
  return plans;
}

const isRetryableModelError = (err: unknown, aborted: boolean): boolean =>
  aborted || (err && typeof err === 'object' && 'retryable' in err ? Boolean((err as { retryable?: unknown }).retryable) : true);

export function createAudioExtractor(options: AudioExtractorOptions): Extractor {
  const maxFileBytes = options.limits?.EXTRACT_MAX_FILE_BYTES ?? DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES;
  const stallMs = options.limits?.EXTRACT_CHILD_STALL_MS ?? DEFAULT_LIMITS.EXTRACT_CHILD_STALL_MS;
  const maxChunkSeconds = options.limits?.AUDIO_CHUNK_MAX_SECONDS ?? DEFAULT_LIMITS.AUDIO_CHUNK_MAX_SECONDS;
  const ffmpegCmd = options.ffmpegCommand ?? 'ffmpeg', probe = options.sandbox ?? resolveNoNetworkSandbox;
  let cachedSandbox: SandboxResolution | null = null;
  const getSandbox = (): SandboxResolution => (cachedSandbox ??= probe(process.platform));
  const supports = (mimeType: string, filename?: string): boolean => {
    const norm = normalizeMime(mimeType);
    return norm.startsWith('audio/') || ((!norm || norm === 'application/octet-stream') && Boolean(filename && AUDIO_EXTENSIONS.has(extname(filename).toLowerCase())));
  };

  return {
    name: options.name ?? 'audio-extractor', supportedMimeTypes: AUDIO_MIME_TYPES, supports,
    async extract(req: ExtractRequest): Promise<ExtractResult> {
      if (req.signal?.aborted) return { status: 'failed', error: 'Audio extraction aborted before start', retryable: true };
      if (!supports(req.mime_type, req.filename)) return { status: 'skipped', reason: `Unsupported audio MIME type "${req.mime_type}"` };
      if (maxChunkSeconds <= 0) return { status: 'failed', error: 'AUDIO_CHUNK_MAX_SECONDS must be positive', retryable: false };
      const checked = await validateExtractInput(req, maxFileBytes);
      if (!checked.ok) return checked.result;
      if (checked.sizeBytes === 0) return { status: 'skipped', reason: 'Audio file is empty' };
      const sandbox = getSandbox();
      if (!sandbox.ok) return { status: 'failed', error: sandbox.reason, retryable: false };

      let tempDir: string | null = null;
      try {
        tempDir = await mkdtemp(join(tmpdir(), 'olympus-audio-'));
        const prepBox: { value: PrepResult | null } = { value: null };
        const childRes = await runSandboxedChild({
          sandbox, command: process.execPath, args: [AUDIO_SELF, PREP_FLAG], stallMs, label: 'audio preparation', signal: req.signal,
          stdinText: `${JSON.stringify({ inputPath: req.file_path, outDir: tempDir, maxChunkSeconds, ffmpegCmd })}\n`,
          onStdoutLine: (line) => {
            if (!line.startsWith(AUDIO_IPC)) return;
            try { const m = JSON.parse(line.slice(AUDIO_IPC.length)) as { type?: string; result?: PrepResult }; if (m.type === 'prep' && m.result) prepBox.value = m.result; } catch { /* ignore */ }
          },
        });
        if (childRes.aborted) return { status: 'failed', error: 'Audio preparation aborted', retryable: true };
        if (childRes.stalled) return { status: 'failed', error: `Audio preparation stalled after ${stallMs}ms of silence`, retryable: true };
        const prepared = prepBox.value;
        if (!childRes.ok || !prepared) return { status: 'failed', error: `Audio preparation failed: ${childRes.error || childRes.stderrTail || `exit ${String(childRes.exitCode)}`}`, retryable: childRes.signal !== null };
        if (prepared.status === 'empty') return { status: 'skipped', reason: prepared.reason };
        if (prepared.status === 'failed') return { status: 'failed', error: prepared.error, retryable: false };

        const parts: string[] = [], sections: ExtractSection[] = [];
        let cursor = 0, modelUsed: string | null = null;
        for (let i = 0; i < prepared.chunks.length; i += 1) {
          const chunk = prepared.chunks[i]!;
          try {
            if (req.signal?.aborted) throw new Error('Audio transcription aborted');
            const runRes = await options.models.run('transcribe', { audio_path: chunk.path, mime_type: 'audio/wav', language_hint: options.languageHint }, { signal: req.signal, priority: options.priority });
            modelUsed = runRes.model_short_name;
            const text = runRes.output.text.trim();
            if (text.length > 0) {
              if (parts.length > 0) cursor += 1;
              const startChar = cursor; cursor += text.length; parts.push(text);
              sections.push({ heading: prepared.chunks.length > 1 ? `Audio chunk ${i + 1}/${prepared.chunks.length}` : null, text, start_char: startChar, end_char: cursor });
            }
            options.onProgress?.({ item_id: req.item_id, completedChunks: i + 1, totalChunks: prepared.chunks.length, startSec: chunk.startSec, endSec: chunk.endSec, cutAtSilence: chunk.cutAtSilence });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parts.length > 0) {
              const reason = `Transcribed ${i} of ${prepared.chunks.length} audio chunks; chunk ${i + 1} failed: ${msg}`;
              return { status: 'ready', text: parts.join('\n'), partial: true, partial_reason: prepared.partialReason ? `${prepared.partialReason}; ${reason}` : reason, sections, model_used: modelUsed };
            }
            return { status: 'failed', error: `Audio transcription failed: ${msg}`, retryable: isRetryableModelError(err, Boolean(req.signal?.aborted)) };
          }
        }
        return { status: 'ready', text: parts.join('\n'), partial: prepared.partial, ...(prepared.partialReason ? { partial_reason: prepared.partialReason } : {}), sections, model_used: modelUsed };
      } catch (err) {
        return { status: 'failed', error: `Audio extraction failed: ${err instanceof Error ? err.message : String(err)}`, retryable: false };
      } finally { if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {}); }
    },
  };
}

function runFfmpegInSandbox(ffmpegCmd: string, inputPath: string, outPath: string, tick: () => void): Promise<{ ok: boolean; silenceStderr: string; error: string }> {
  return new Promise((res) => {
    const proc = spawn(ffmpegCmd, ['-y', '-nostdin', '-hide_banner', '-i', inputPath, '-af', SILENCE_FILTER, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-progress', 'pipe:1', outPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let silenceStderr = '', errBuf = '', lastErr = '';
    const ingest = (l: string): void => { if (l.includes('silence_start:') || l.includes('silence_end:')) silenceStderr += `${l}\n`; if (l.trim()) lastErr = l.trim(); };
    proc.stdout.on('data', () => tick());
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (c: string) => { tick(); errBuf += c; for (let nl = errBuf.indexOf('\n'); nl >= 0; nl = errBuf.indexOf('\n')) { ingest(errBuf.slice(0, nl)); errBuf = errBuf.slice(nl + 1); } });
    proc.on('error', (err) => res({ ok: false, silenceStderr, error: err.message }));
    proc.on('close', (code) => { if (errBuf) ingest(errBuf); res({ ok: code === 0, silenceStderr, error: code === 0 ? '' : lastErr || `exit ${String(code)}` }); });
  });
}

async function runAudioPrepChild(): Promise<void> {
  const tick = (): void => { process.stdout.write(`${AUDIO_IPC}{"type":"progress"}\n`); };
  const send = (result: PrepResult): Promise<void> => writeStdoutLine(`${AUDIO_IPC}${JSON.stringify({ type: 'prep', result })}`);
  tick();
  const { inputPath, outDir, maxChunkSeconds, ffmpegCmd } = await readStdinJson<{ inputPath: string; outDir: string; maxChunkSeconds: number; ffmpegCmd: string }>();
  let partial = false, partialReason: string | undefined, inputWav: WavInfo | null = null;
  const fh = await open(inputPath, 'r');
  try {
    const head = Buffer.alloc(WAV_SPEC.riffHdr), { bytesRead } = await fh.read(head, 0, WAV_SPEC.riffHdr, 0);
    if (bytesRead >= WAV_SPEC.riffHdr && ascii4(head, 0) === 'RIFF' && ascii4(head, WAV_SPEC.chunkHdr) === 'WAVE') inputWav = parseWavHeader(new Uint8Array(await readFile(inputPath)));
  } finally { await fh.close(); }
  if (inputWav?.dataSize === 0) return send(inputWav.truncated ? { status: 'failed', error: `WAV data truncated (0 of ${inputWav.declaredDataSize} declared bytes present)` } : { status: 'empty', reason: 'Audio contains no sample data' });
  if (inputWav?.truncated) { partial = true; partialReason = `WAV data truncated (${inputWav.dataSize} of ${inputWav.declaredDataSize} declared bytes present)`; }
  const normalizedPath = join(outDir, 'normalized.wav'), conv = await runFfmpegInSandbox(ffmpegCmd, inputPath, normalizedPath, tick);
  if (!conv.ok) return send({ status: 'failed', error: `Audio preparation failed: ${conv.error}` });
  const normBytes = new Uint8Array(await readFile(normalizedPath)), normInfo = parseWavHeader(normBytes);
  if (!normInfo) return send({ status: 'failed', error: 'Prepared audio is not a valid PCM WAV file' });
  if (normInfo.dataSize === 0) return send({ status: 'empty', reason: 'Audio contains no sample data' });
  const plans = planAudioChunks(normInfo, maxChunkSeconds, parseSilenceDetectOutput(conv.silenceStderr, normInfo.durationSeconds));
  const chunks: PreparedChunk[] = plans.length === 1
    ? [{ path: normalizedPath, startSec: plans[0]!.startSec, endSec: plans[0]!.endSec, cutAtSilence: false }]
    : [];
  if (plans.length > 1) {
    for (const plan of plans) {
      const chunkPath = join(outDir, `chunk-${plan.index}.wav`);
      await writeFile(chunkPath, buildWavBuffer(normInfo, normBytes.subarray(normInfo.dataOffset + plan.startByte, normInfo.dataOffset + plan.endByte)));
      chunks.push({ path: chunkPath, startSec: plan.startSec, endSec: plan.endSec, cutAtSilence: plan.cutAtSilence });
      tick();
    }
  }
  return send({ status: 'ok', chunks, partial, ...(partialReason ? { partialReason } : {}) });
}

if (process.argv[1] && resolve(process.argv[1]) === AUDIO_SELF && process.argv.includes(PREP_FLAG)) {
  runAudioPrepChild().catch((err) => { process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); });
}
