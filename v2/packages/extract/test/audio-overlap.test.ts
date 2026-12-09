import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createExtractRunner } from '@olympus/extract';
import type { AudioProgress } from '@olympus/extract';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { ModelJob, ModelRunResult } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { makeWav } from './fixtures/media-boundary.ts';

test('Audio cuts within silence that began before the current chunk', async () => {
  await withTempDir('l9-audio-overlap-', async (dir) => {
    const path = join(dir, 'voice.wav');
    const sampleRate = 8000; // number-ok: made-up archive WAV sample rate
    const headerBytes = 44; // number-ok: made-up archive WAV header length
    const voice = makeWav(3 * sampleRate, 440); // number-ok: synthetic duration and tone
    const silence = { start: 0.8, end: 1.3 };
    voice.fill(
      128,
      headerBytes + silence.start * sampleRate, // number-ok: 8-bit PCM silence
      headerBytes + silence.end * sampleRate,
    );
    await writeFile(path, voice);
    const progress: AudioProgress[] = [];
    const scratchRoot = join(dir, 'extract-scratch');
    await mkdir(scratchRoot, { recursive: true });
    const searchPath = (process.env.PATH ?? '').split(':').filter((p) => p.startsWith('/'));
    const extractor = createExtractRunner({
      scratchRoot,
      searchPath,
      limits: { ...DEFAULT_LIMITS, AUDIO_CHUNK_MAX_SECONDS: 1 },
      models: {
        async run<J extends ModelJob>(job: J): Promise<ModelRunResult<J>> {
          return {
            job,
            output: { text: 'Synthetic voice.' } as ModelRunResult<J>['output'],
            model_short_name: 'fixture-model',
            provider: 'fixture-router',
            latency_ms: 0,
            spend: { bucket: job, cost_microusd: 0 },
          };
        },
      },
      onProgress: (chunk) => progress.push(chunk),
    });
    const result = await extractor.extract({
      item_id: 'l9-overlap',
      file_path: path,
      mime_type: 'audio/wav',
      size_bytes: voice.length,
    });
    expect(result.status).toBe('ready');
    const secondChunk = progress[1];
    expect(secondChunk).toBeDefined();
    expect(secondChunk!.endSec).toBeGreaterThan(silence.start);
    expect(secondChunk!.endSec).toBeLessThanOrEqual(silence.end + 1 / sampleRate);
  });
});
