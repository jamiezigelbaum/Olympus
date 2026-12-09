import { spawnSync } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { ExtractResult } from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';

const counter = fileURLToPath(new URL('./fixtures/pcm-read-counter.ts', import.meta.url));
const pcmBytesPerSecond = 16000 * 2; // number-ok: 16 kHz mono signed 16-bit PCM
const wavHeaderBytes = 44; // number-ok: canonical PCM WAV header

test('extract chunks a long recording with at most one chunk of PCM per read', async () => {
  await withTempDir('l9-pcm-read-', async (temp) => {
    const work = await realpath(temp);
    const allowedRoot = join(work, 'inputs');
    const scratchRoot = join(work, 'scratch');
    await Promise.all([mkdir(allowedRoot), mkdir(scratchRoot)]);
    const sourcePath = join(allowedRoot, 'synthetic.wav');
    const chunkSeconds = DEFAULT_LIMITS.AUDIO_CHUNK_MAX_SECONDS;
    const tailSeconds = 10; // number-ok: ensure decoded samples span the chunk boundary
    const duration = chunkSeconds + tailSeconds;
    const generated = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=440:sample_rate=8000:duration=${duration}`,
        '-c:a',
        'pcm_u8',
        sourcePath,
      ],
      { encoding: 'utf8' },
    );
    if (generated.error) throw generated.error;
    if (generated.status !== 0) fail(generated.stderr);

    const child = spawnSync(process.execPath, [counter, allowedRoot, scratchRoot, sourcePath], {
      encoding: 'utf8',
    });
    if (child.error) throw child.error;
    if (child.status !== 0) fail(child.stderr);
    const { result, chunkSizes, largestRead } = JSON.parse(child.stdout) as {
      result: ExtractResult;
      chunkSizes: number[];
      largestRead: number;
    };
    if (result.status !== 'ready') fail(`Audio did not reach the model: ${JSON.stringify(result)}`);
    expect(result.partial).toBe(false);
    const byteCeiling = chunkSeconds * pcmBytesPerSecond;
    const chunkPayloads = chunkSizes.map((size) => size - wavHeaderBytes);
    expect(chunkPayloads.length).toBeGreaterThan(1);
    for (const size of chunkPayloads) {
      expect(size).toBeGreaterThan(0);
      expect(size).toBeLessThanOrEqual(byteCeiling);
    }
    expect(chunkPayloads.reduce((sum, size) => sum + size, 0)).toBe(duration * pcmBytesPerSecond);
    expect(largestRead).toBeGreaterThan(0);
    expect(largestRead).toBeLessThanOrEqual(byteCeiling);
  });
});
