import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { deflateSync } from 'node:zlib';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type {
  Extractor,
  Limits,
  ModelJob,
  ModelJobInputMap,
  ModelRouter,
  ModelRunResult,
  SeeJobInput,
  TranscribeJobInput,
} from '@olympus/memory-core';
import * as entrypoint from '@olympus/extract';
import type * as legacyAudio from '../../src/audio.ts';
import type * as legacyRunner from '../../src/runner.ts';

import { pngChunk } from './media-boundary.ts';

const extract = entrypoint as typeof entrypoint &
  Partial<Pick<typeof legacyAudio, 'AUDIO_MIME_TYPES' | 'createAudioExtractor'>> &
  Partial<Pick<typeof legacyRunner, 'runPreScreenMediaModel'>>;

export function recordingRouter() {
  const calls: { job: 'transcribe' | 'see'; bytes: Buffer; mime: string }[] = [];
  const models: Pick<ModelRouter, 'run'> = {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]) {
      if (job === 'transcribe') {
        const audio = input as TranscribeJobInput;
        calls.push({
          job,
          bytes: await readFile(audio.audio_path),
          mime: audio.mime_type ?? 'audio/wav',
        });
      } else if (job === 'see') {
        const image = input as SeeJobInput;
        calls.push({
          job,
          bytes: image.image_bytes
            ? Buffer.from(image.image_bytes)
            : await readFile(image.image_path!),
          mime: image.mime_type,
        });
      } else {
        throw new Error(`Unexpected extraction job: ${job}`);
      }
      return {
        job,
        output: { text: 'Decoded synthetic media.' } as ModelRunResult<J>['output'],
        model_short_name: 'fixture-model',
        provider: 'fixture-router',
        latency_ms: 0,
        spend: { bucket: job, cost_microusd: 0 },
      };
    },
  };
  return { calls, models };
}

// The current checkout has separate audio and vision entry points. Prefer the
// unified extractor when it supports the requested media.
export function mediaExtractor(
  allowedRoot: string,
  models: Pick<ModelRouter, 'run'>,
  limits: Limits = DEFAULT_LIMITS,
): Extractor {
  const options = { allowedRoot, limits, models };
  const runner = extract.createExtractRunner(options);
  return {
    name: 'registered-media',
    get supportedMimeTypes() {
      if (runner.supportedMimeTypes.length) return runner.supportedMimeTypes;
      return extract.AUDIO_MIME_TYPES ?? [];
    },
    supports(mime, filename) {
      return runner.supports(mime, filename) || this.supportedMimeTypes.includes(mime);
    },
    async extract(req) {
      if (runner.supports(req.mime_type, req.filename)) return runner.extract(req);
      if (
        req.mime_type.startsWith('audio/') &&
        typeof extract.createAudioExtractor === 'function'
      ) {
        return extract.createAudioExtractor(options).extract(req);
      }
      if (req.mime_type === 'image/png' && typeof extract.runPreScreenMediaModel === 'function') {
        const seen = await extract.runPreScreenMediaModel(models, {
          job: 'see',
          image_path: req.file_path,
          mime_type: req.mime_type,
          hasTextLayer: false,
          allowedRoot,
        });
        return { status: 'ready', partial: false, text: seen.text };
      }
      return runner.extract(req);
    },
  };
}

export async function readMedia(extractor: Extractor, path: string, mime: string) {
  return extractor.extract({
    item_id: 'decoded-media-class',
    file_path: path,
    filename: basename(path),
    mime_type: mime,
    size_bytes: (await stat(path)).size,
  });
}

// Two ordinary lossless encodings of the same single RGB pixel.
export function untaggedPng(level: number): Buffer {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const header = Buffer.from('00000001000000010802000000', 'hex');
  const scanline = Buffer.from('00527a9b', 'hex');
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanline, { level })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
