import { mkdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import * as extract from '@olympus/extract';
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
import { pngChunk } from './media-boundary.ts';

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

export function mediaExtractor(
  allowedRoot: string,
  models: Pick<ModelRouter, 'run'>,
  limits: Limits = DEFAULT_LIMITS,
): Extractor {
  const scratchRoot = join(allowedRoot, '.extract-scratch');
  mkdirSync(scratchRoot, { recursive: true });
  const searchPath = (process.env.PATH ?? '').split(':').filter((p) => p.startsWith('/'));
  return extract.createExtractRunner({
    name: 'registered-media',
    allowedRoot,
    scratchRoot,
    searchPath,
    limits,
    models,
  });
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
