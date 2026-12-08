// Audio preparation, chunking, and transcription extractor (Plan 4.2, R23, P14).
// Decodes non-WAV audio inside the no-network sandbox via ffmpeg, slices PCM WAV on
// frame boundaries when chunk bounds apply, and transcribes through L0's ModelRouter.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { ExtractRequest, ExtractResult, ExtractSection, Extractor, Limits, ModelRouter } from '@olympus/memory-core';
import { resolveNoNetworkSandbox, runSandboxedChild, validateExtractInput } from './runner.ts';
import type { SandboxProbe, SandboxResolution } from './runner.ts';

export const AUDIO_MIME_TYPES = [
  'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/opus', 'audio/mpeg', 'audio/mp3',
  'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/flac', 'audio/x-flac', 'audio/amr',
] as const;

const AUDIO_EXTENSIONS = new Set(['.wav', '.wave', '.ogg', '.oga', '.opus', '.mp3', '.m4a', '.aac', '.webm', '.flac', '.amr']);

// RIFF/WAVE linear PCM binary header layout (RFC 2361 / Microsoft WAVE spec).
const WAV_SPEC = { riffHdr: 12, chunkHdr: 8, fourCC: 4, fmtMin: 16, header: 44, riffBase: 36 } as const; // number-ok: RIFF/WAVE binary spec

export interface WavInfo {
  readonly audioFormat: number;
  readonly channels: number;
  readonly sampleRate: number;
  readonly bitsPerSample: number;
  readonly blockAlign: number;
  readonly byteRate: number;
  readonly dataOffset: number;
  readonly dataSize: number;
  readonly durationSeconds: number;
}

export interface AudioChunkPlan {
  readonly index: number;
  readonly startByte: number;
  readonly endByte: number;
  readonly startSec: number;
  readonly endSec: number;
}

export interface AudioExtractorOptions {
  readonly models: Pick<ModelRouter, 'run'>;
  readonly name?: string;
  readonly limits?: Partial<Pick<Limits, 'EXTRACT_MAX_FILE_BYTES' | 'EXTRACT_CHILD_STALL_MS'>>;
  /** Optional per-chunk byte cap (defaults to EXTRACT_MAX_FILE_BYTES; see L0 limit request). */
  readonly chunkMaxBytes?: number;
  /** Optional per-chunk duration cap in seconds (see L0 limit request for AUDIO_CHUNK_MAX_SECONDS). */
  readonly chunkMaxSeconds?: number;
  readonly languageHint?: string;
  readonly priority?: 'interactive' | 'background';
  readonly ffmpegCommand?: string;
  readonly alwaysNormalize?: boolean;
  readonly sandbox?: SandboxProbe;
}

const ascii4 = (buf: Uint8Array, off: number): string =>
  Buffer.from(buf.buffer, buf.byteOffset + off, WAV_SPEC.fourCC).toString('ascii');

/** Parses a RIFF/WAVE linear PCM header, handling arbitrary metadata chunks before `data`. */
export function parseWavHeader(buf: Uint8Array): WavInfo | null {
  if (buf.byteLength < WAV_SPEC.riffHdr || ascii4(buf, 0) !== 'RIFF' || ascii4(buf, WAV_SPEC.chunkHdr) !== 'WAVE') return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let audioFormat = 0, channels = 0, sampleRate = 0, byteRate = 0, blockAlign = 0, bitsPerSample = 0;
  let hasFmt = false, dataOffset = -1, dataSize = 0;

  for (let pos = WAV_SPEC.riffHdr; pos + WAV_SPEC.chunkHdr <= buf.byteLength;) {
    const tag = ascii4(buf, pos);
    const size = view.getUint32(pos + WAV_SPEC.fourCC, true);
    const body = pos + WAV_SPEC.chunkHdr;
    if (tag === 'fmt ' && size >= WAV_SPEC.fmtMin && body + WAV_SPEC.fmtMin <= buf.byteLength) {
      audioFormat = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + WAV_SPEC.fourCC, true);
      byteRate = view.getUint32(body + WAV_SPEC.chunkHdr, true);
      blockAlign = view.getUint16(body + WAV_SPEC.riffHdr, true);
      bitsPerSample = view.getUint16(body + WAV_SPEC.riffHdr + 2, true);
      hasFmt = true;
    } else if (tag === 'data') {
      dataOffset = body;
      dataSize = Math.min(size, Math.max(0, buf.byteLength - body));
      break;
    }
    const step = WAV_SPEC.chunkHdr + size + (size & 1);
    if (step <= 0 || pos + step <= pos) break;
    pos += step;
  }
  if (!hasFmt || dataOffset < 0 || audioFormat !== 1) return null;
  if (channels < 1 || sampleRate < 1 || blockAlign < 1 || byteRate < 1) return null;
  return { audioFormat, channels, sampleRate, bitsPerSample, blockAlign, byteRate, dataOffset, dataSize, durationSeconds: dataSize / byteRate };
}

/** Builds a standalone 44-byte-header PCM WAV buffer from format metadata and raw PCM bytes. */
export function buildWavBuffer(info: WavInfo, pcm: Uint8Array): Uint8Array {
  const out = Buffer.alloc(WAV_SPEC.header + pcm.byteLength);
  const v = new DataView(out.buffer, out.byteOffset, WAV_SPEC.header);
  let p = 0;
  const wStr = (s: string): void => { out.write(s, p, 'ascii'); p += s.length; };
  const w32 = (n: number): void => { v.setUint32(p, n, true); p += WAV_SPEC.fourCC; };
  const w16 = (n: number): void => { v.setUint16(p, n, true); p += 2; };
  wStr('RIFF'); w32(WAV_SPEC.riffBase + pcm.byteLength); wStr('WAVEfmt '); w32(WAV_SPEC.fmtMin);
  w16(1); w16(info.channels); w32(info.sampleRate); w32(info.byteRate); w16(info.blockAlign); w16(info.bitsPerSample);
  wStr('data'); w32(pcm.byteLength);
  out.set(pcm, WAV_SPEC.header);
  return out;
}

/** Computes frame-aligned PCM chunk byte ranges respecting byte and optional duration caps. */
export function planWavChunks(info: WavInfo, maxChunkBytes: number, maxChunkSeconds?: number): readonly AudioChunkPlan[] {
  let maxData = Math.max(info.blockAlign, maxChunkBytes - WAV_SPEC.header);
  if (maxChunkSeconds !== undefined && maxChunkSeconds > 0) {
    maxData = Math.min(maxData, Math.max(info.blockAlign, Math.floor(maxChunkSeconds * info.byteRate)));
  }
  const step = Math.max(info.blockAlign, Math.floor(maxData / info.blockAlign) * info.blockAlign);
  if (info.dataSize <= step) return [{ index: 0, startByte: 0, endByte: info.dataSize, startSec: 0, endSec: info.durationSeconds }];
  const plans: AudioChunkPlan[] = [];
  for (let start = 0, index = 0; start < info.dataSize; start += step, index += 1) {
    const end = Math.min(info.dataSize, start + step);
    plans.push({ index, startByte: start, endByte: end, startSec: start / info.byteRate, endSec: end / info.byteRate });
  }
  return plans;
}

const normalizeMime = (mime: string): string => (mime.split(';')[0] ?? '').trim().toLowerCase();
const isRetryableModelError = (err: unknown, aborted: boolean): boolean =>
  aborted || (err && typeof err === 'object' && 'retryable' in err ? Boolean((err as { retryable?: unknown }).retryable) : true);

export function createAudioExtractor(options: AudioExtractorOptions): Extractor {
  const maxFileBytes = options.limits?.EXTRACT_MAX_FILE_BYTES ?? DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES;
  const stallMs = options.limits?.EXTRACT_CHILD_STALL_MS ?? DEFAULT_LIMITS.EXTRACT_CHILD_STALL_MS;
  const maxChunkBytes = options.chunkMaxBytes ?? maxFileBytes;
  const ffmpegCmd = options.ffmpegCommand ?? 'ffmpeg';
  const probe = options.sandbox ?? resolveNoNetworkSandbox;
  let cachedSandbox: SandboxResolution | null = null;
  const getSandbox = (): SandboxResolution => (cachedSandbox ??= probe(process.platform));

  const supports = (mimeType: string, filename?: string): boolean => {
    const norm = normalizeMime(mimeType);
    if (norm.startsWith('audio/')) return true;
    return (!norm || norm === 'application/octet-stream') && Boolean(filename && AUDIO_EXTENSIONS.has(extname(filename).toLowerCase()));
  };

  return {
    name: options.name ?? 'audio-extractor',
    supportedMimeTypes: AUDIO_MIME_TYPES,
    supports,
    async extract(req: ExtractRequest): Promise<ExtractResult> {
      if (req.signal?.aborted) return { status: 'failed', error: 'Audio extraction aborted before start', retryable: true };
      if (!supports(req.mime_type, req.filename)) return { status: 'skipped', reason: `Unsupported audio MIME type "${req.mime_type}"` };
      const checked = await validateExtractInput(req, maxFileBytes);
      if (!checked.ok) return checked.result;
      if (checked.sizeBytes === 0) return { status: 'skipped', reason: 'Audio file is empty' };

      let tempDir: string | null = null;
      try {
        let wavBytes = new Uint8Array(await readFile(req.file_path));
        let wavInfo = parseWavHeader(wavBytes);
        let sourceWavPath = req.file_path;

        if (!wavInfo || options.alwaysNormalize) {
          const sandbox = getSandbox();
          if (!sandbox.ok) return { status: 'failed', error: sandbox.reason, retryable: false };
          tempDir = await mkdtemp(join(tmpdir(), 'olympus-audio-'));
          const preparedPath = join(tempDir, 'prepared.wav');
          const conv = await runSandboxedChild({
            sandbox, command: ffmpegCmd, stallMs, label: 'audio preparation (ffmpeg)', signal: req.signal,
            args: ['-y', '-nostdin', '-v', 'error', '-progress', 'pipe:1', '-i', req.file_path, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', preparedPath],
          });
          if (conv.aborted) return { status: 'failed', error: 'Audio preparation aborted', retryable: true };
          if (conv.stalled) return { status: 'failed', error: `Audio preparation stalled after ${stallMs}ms of silence`, retryable: true };
          if (!conv.ok) {
            return { status: 'failed', error: `Audio preparation failed: ${conv.error || conv.stderrTail || `exit ${String(conv.exitCode)}`}`, retryable: false };
          }
          wavBytes = new Uint8Array(await readFile(preparedPath));
          wavInfo = parseWavHeader(wavBytes);
          sourceWavPath = preparedPath;
        }

        if (!wavInfo) return { status: 'failed', error: 'Prepared audio is not a valid PCM WAV file', retryable: false };
        if (wavInfo.dataSize === 0) return { status: 'skipped', reason: 'Audio contains no sample data' };

        const plans = planWavChunks(wavInfo, maxChunkBytes, options.chunkMaxSeconds);
        const chunkPaths: string[] = [];
        if (plans.length === 1) {
          chunkPaths.push(sourceWavPath);
        } else {
          tempDir ??= await mkdtemp(join(tmpdir(), 'olympus-audio-'));
          for (const plan of plans) {
            const slice = wavBytes.subarray(wavInfo.dataOffset + plan.startByte, wavInfo.dataOffset + plan.endByte);
            const chunkPath = join(tempDir, `chunk-${plan.index}.wav`);
            await writeFile(chunkPath, buildWavBuffer(wavInfo, slice));
            chunkPaths.push(chunkPath);
          }
        }

        const parts: string[] = [];
        const sections: ExtractSection[] = [];
        let cursor = 0;
        let modelUsed: string | null = null;

        for (let i = 0; i < chunkPaths.length; i += 1) {
          try {
            if (req.signal?.aborted) throw new Error('Audio transcription aborted');
            const runRes = await options.models.run(
              'transcribe',
              { audio_path: chunkPaths[i]!, mime_type: 'audio/wav', language_hint: options.languageHint },
              { signal: req.signal, priority: options.priority },
            );
            modelUsed = runRes.model_short_name;
            const text = runRes.output.text.trim();
            if (text.length > 0) {
              if (parts.length > 0) cursor += 1;
              const startChar = cursor;
              cursor += text.length;
              parts.push(text);
              sections.push({ heading: chunkPaths.length > 1 ? `Audio chunk ${i + 1}/${chunkPaths.length}` : null, text, start_char: startChar, end_char: cursor });
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (parts.length > 0) {
              return {
                status: 'ready', text: parts.join('\n'), partial: true,
                partial_reason: `Transcribed ${i} of ${chunkPaths.length} audio chunks; chunk ${i + 1} failed: ${msg}`,
                sections, model_used: modelUsed,
              };
            }
            return { status: 'failed', error: `Audio transcription failed: ${msg}`, retryable: isRetryableModelError(err, Boolean(req.signal?.aborted)) };
          }
        }
        return { status: 'ready', text: parts.join('\n'), partial: false, sections, model_used: modelUsed };
      } catch (err) {
        return { status: 'failed', error: `Audio extraction failed: ${err instanceof Error ? err.message : String(err)}`, retryable: false };
      } finally {
        if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}
