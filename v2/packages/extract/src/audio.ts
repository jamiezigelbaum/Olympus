// P9 pre-screen media exception (Plan P9): transcribe may meet unscreened audio only.
// Sandboxed preparation outputs canonical 16 kHz mono pcm_s16le WAV; runner calls models.run.
// Closed error codes leave the extractor; transcript enters only ExtractResult.text.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type {
  ExtractRequest,
  ExtractResult,
  Extractor,
  Limits,
  ModelRouter,
} from '@olympus/memory-core';
import { AUDIO_IPC_PREFIX, AUDIO_PREP_FLAG, AUDIO_PREP_MODULE } from './audio-prep.ts';
import type { PrepResult } from './audio-prep.ts';
import { ExtractBoundaryError, parseFramedLine } from './boundary.ts';
import type { ExtractErrorCode } from './boundary.ts';
import {
  normalizeMime,
  resolveNoNetworkSandbox,
  runPreScreenMediaModel,
  runSandboxedChild,
  validateExtractInput,
} from './runner.ts';
import type { SandboxProbe, SandboxResolution } from './runner.ts';
import {
  buildWavBuffer,
  parseSilenceDetectOutput,
  parseWavHeader,
  planAudioChunks,
} from './wav.ts';
import type { AudioChunkPlan, SilenceInterval, WavInfo } from './wav.ts';

export { buildWavBuffer, parseSilenceDetectOutput, parseWavHeader, planAudioChunks };
export type { AudioChunkPlan, SilenceInterval, WavInfo };

export const AUDIO_MIME_TYPES = [
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/ogg',
  'audio/opus',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
  'audio/flac',
  'audio/x-flac',
  'audio/amr',
] as const;

const AUDIO_EXTENSIONS = new Set([
  '.wav',
  '.wave',
  '.ogg',
  '.oga',
  '.opus',
  '.mp3',
  '.m4a',
  '.aac',
  '.webm',
  '.flac',
  '.amr',
]);

export interface AudioProgress {
  readonly item_id: string;
  readonly completedChunks: number;
  readonly totalChunks: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly cutAtSilence: boolean;
}

export interface AudioExtractorOptions {
  readonly models: Pick<ModelRouter, 'run'>;
  readonly name?: string;
  readonly limits?: Partial<
    Pick<Limits, 'EXTRACT_MAX_FILE_BYTES' | 'EXTRACT_CHILD_STALL_MS' | 'AUDIO_CHUNK_MAX_SECONDS'>
  >;
  readonly priority?: 'interactive' | 'background';
  readonly ffmpegCommand?: string;
  readonly sandbox?: SandboxProbe;
  readonly allowedRoot?: string;
  readonly onProgress?: (progress: AudioProgress) => void;
}

export function createAudioExtractor(options: AudioExtractorOptions): Extractor {
  const maxFileBytes =
    options.limits?.EXTRACT_MAX_FILE_BYTES ?? DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES;
  const stallMs = options.limits?.EXTRACT_CHILD_STALL_MS ?? DEFAULT_LIMITS.EXTRACT_CHILD_STALL_MS;
  const maxChunkSeconds =
    options.limits?.AUDIO_CHUNK_MAX_SECONDS ?? DEFAULT_LIMITS.AUDIO_CHUNK_MAX_SECONDS;
  const ffmpegCmd = options.ffmpegCommand ?? 'ffmpeg';
  const probe = options.sandbox ?? resolveNoNetworkSandbox;
  let cachedSandbox: SandboxResolution | null = null;
  const getSandbox = (): SandboxResolution => (cachedSandbox ??= probe(process.platform));

  const supports = (mimeType: string, filename?: string): boolean => {
    const norm = normalizeMime(mimeType);
    if (norm.startsWith('audio/')) {
      return true;
    }
    const isGeneric = !norm || norm === 'application/octet-stream';
    return isGeneric && Boolean(filename && AUDIO_EXTENSIONS.has(extname(filename).toLowerCase()));
  };

  return {
    name: options.name ?? 'audio-extractor',
    supportedMimeTypes: AUDIO_MIME_TYPES,
    supports,
    async extract(req: ExtractRequest): Promise<ExtractResult> {
      if (req.signal?.aborted) {
        return { status: 'failed', error: 'aborted', retryable: true };
      }
      if (!supports(req.mime_type, req.filename)) {
        return { status: 'skipped', reason: 'unsupported_mime' };
      }
      if (maxChunkSeconds <= 0) {
        return { status: 'failed', error: 'invalid_limit', retryable: false };
      }
      const checked = await validateExtractInput(req, maxFileBytes, options.allowedRoot);
      if (!checked.ok) {
        return checked.result;
      }
      if (checked.sizeBytes === 0) {
        return { status: 'skipped', reason: 'file_empty' };
      }
      const sandbox = getSandbox();
      if (!sandbox.ok) {
        return { status: 'failed', error: 'sandbox_unavailable', retryable: false };
      }
      let tempDir: string | null = null;
      try {
        tempDir = await mkdtemp(join(tmpdir(), 'olympus-audio-'));
        const prepBox: { value: PrepResult | null } = { value: null };
        const payload = JSON.stringify({
          inputPath: checked.realPath,
          allowedRoot: options.allowedRoot,
          outDir: tempDir,
          maxChunkSeconds,
          ffmpegCmd,
        });
        const childRes = await runSandboxedChild({
          sandbox,
          command: process.execPath,
          args: [AUDIO_PREP_MODULE, AUDIO_PREP_FLAG],
          stallMs,
          label: 'audio-prep',
          signal: req.signal,
          stdinText: `${payload}\n`,
          onStdoutLine: (line) => {
            const msg = parseFramedLine<{ type?: unknown; result?: PrepResult }>(
              line,
              AUDIO_IPC_PREFIX,
            );
            if (msg && msg.type === 'prep' && msg.result) {
              prepBox.value = msg.result;
            }
          },
        });
        if (childRes.aborted) {
          return { status: 'failed', error: 'aborted', retryable: true };
        }
        if (childRes.stalled) {
          return { status: 'failed', error: 'child_stalled', retryable: true };
        }
        const prepared = prepBox.value;
        if (!childRes.ok || !prepared) {
          return {
            status: 'failed',
            error: 'audio_prep_failed',
            retryable: childRes.signal !== null,
          };
        }
        if (prepared.status === 'empty') {
          return { status: 'skipped', reason: prepared.reason };
        }
        if (prepared.status === 'failed') {
          return { status: 'failed', error: prepared.error, retryable: false };
        }

        const parts: string[] = [];
        let modelUsed: string | null = null;
        for (let i = 0; i < prepared.chunks.length; i += 1) {
          const chunk = prepared.chunks[i]!;
          try {
            if (req.signal?.aborted) {
              throw new ExtractBoundaryError('aborted', true);
            }
            const runRes = await runPreScreenMediaModel(
              options.models,
              {
                job: 'transcribe',
                audio_path: chunk.path,
                mime_type: 'audio/wav',
                hasTextLayer: false,
                allowedRoot: tempDir,
                signal: req.signal,
                priority: options.priority,
              },
              maxFileBytes,
            );
            modelUsed = runRes.model_used;
            if (runRes.text.length > 0) {
              parts.push(runRes.text);
            }
            options.onProgress?.({
              item_id: req.item_id,
              completedChunks: i + 1,
              totalChunks: prepared.chunks.length,
              startSec: chunk.startSec,
              endSec: chunk.endSec,
              cutAtSilence: chunk.cutAtSilence,
            });
          } catch (err) {
            const code: ExtractErrorCode =
              err instanceof ExtractBoundaryError ? err.code : 'model_call_failed';
            const retryable = err instanceof ExtractBoundaryError ? err.retryable : true;
            if (parts.length > 0) {
              return {
                status: 'ready',
                text: parts.join('\n'),
                partial: true,
                partial_reason: 'audio_chunk_failed',
                model_used: modelUsed,
              };
            }
            return { status: 'failed', error: code, retryable };
          }
        }
        return {
          status: 'ready',
          text: parts.join('\n'),
          partial: prepared.partial,
          ...(prepared.partialReason ? { partial_reason: prepared.partialReason } : {}),
          model_used: modelUsed,
        };
      } catch (err) {
        const code: ExtractErrorCode =
          err instanceof ExtractBoundaryError ? err.code : 'audio_prep_failed';
        return { status: 'failed', error: code, retryable: false };
      } finally {
        if (tempDir) {
          await rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
  };
}
