import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import {
  mediaExtractor,
  readMedia,
  recordingRouter,
  untaggedPng,
} from './fixtures/decoded-media.ts';
import { canary, taggedPng, taggedWav } from './fixtures/media-boundary.ts';

const trailing = 'synthetic-media-trailing-marker';
const coverMarker = 'synthetic-audio-cover-title';
const secondTrack = 'synthetic-audio-second-track';
const sampleRate = '16000';
const pixelOutput = ['-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'];
const sampleOutput = ['-map', '0:a:0', '-ac', '1', '-ar', sampleRate, '-f', 's16le', 'pipe:1'];

function ffmpeg(...args: string[]): Buffer {
  const result = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', ...args]);
  if (result.error) throw result.error;
  if (result.status !== 0) fail(result.stderr.toString());
  return result.stdout;
}

function checkModelBytes(bytes: Buffer, markers: readonly string[]) {
  for (const marker of markers) expect(bytes.includes(marker)).toBe(false);
}

test('wall 2 delivers the same decoded pixels without image metadata or trailing bytes', async () => {
  await withTempDir('l9-wall-pixels-', async (dir) => {
    const sourcePath = join(dir, 'tagged.png');
    const source = Buffer.concat([taggedPng(), Buffer.from(trailing)]);
    await writeFile(sourcePath, source);
    const expected = ffmpeg('-i', sourcePath, ...pixelOutput);
    const { models, calls } = recordingRouter();

    const result = await readMedia(mediaExtractor(dir, models), sourcePath, 'image/png');
    expect(result.status).toBe('ready');
    expect(calls.map(({ job }) => job)).toEqual(['see']);
    const sent = calls[0]!;
    checkModelBytes(sent.bytes, [
      canary.exif,
      canary.gps,
      canary.xmp,
      canary.comment,
      canary.author,
      trailing,
    ]);
    const sentPath = join(dir, 'received-image');
    await writeFile(sentPath, sent.bytes);
    expect(ffmpeg('-i', sentPath, ...pixelOutput)).toEqual(expected);
  });
});

test('wall 2 re-encodes identical pixels even when the source encoders use different settings', async () => {
  await withTempDir('l9-wall-reencode-', async (dir) => {
    const seed = join(dir, 'seed.png');
    await writeFile(seed, taggedPng());
    const pixels = ffmpeg('-i', seed, ...pixelOutput);
    const { models, calls } = recordingRouter();
    const extractor = mediaExtractor(dir, models);
    const originals = [untaggedPng(0), untaggedPng(9)];

    for (const [i, bytes] of originals.entries()) {
      const source = join(dir, `encoded-${i}.png`);
      await writeFile(source, bytes);
      expect((await readMedia(extractor, source, 'image/png')).status).toBe('ready');
    }
    expect(originals[0]!.equals(originals[1]!)).toBe(false);
    expect(calls.map(({ job }) => job)).toEqual(['see', 'see']);
    for (const [i, call] of calls.entries()) {
      const path = join(dir, `received-image-${i}`);
      await writeFile(path, call.bytes);
      expect(ffmpeg('-i', path, ...pixelOutput)).toEqual(pixels);
    }

    // Both outputs matching distinct input encodings indicates byte passthrough.
    expect(calls.every(({ bytes }, i) => bytes.equals(originals[i]!))).toBe(false);
  });
});

test('wall 2 delivers only the primary decoded samples from tagged audio with extra tracks and artwork', async () => {
  await withTempDir('l9-wall-samples-', async (dir) => {
    const primary = join(dir, 'primary.wav');
    const cover = join(dir, 'cover.png');
    const source = join(dir, 'recording.m4a');
    await writeFile(primary, taggedWav(1));
    await writeFile(cover, Buffer.concat([taggedPng(), Buffer.from(coverMarker)]));
    ffmpeg(
      '-i',
      primary,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=8000:cl=mono:d=1',
      '-i',
      cover,
      '-map',
      '0:a',
      '-map',
      '1:a',
      '-map',
      '2:v',
      '-c:a',
      'aac',
      '-c:v',
      'copy',
      '-disposition:v',
      'attached_pic',
      '-metadata',
      `comment=${canary.audio}`,
      '-metadata:s:a:1',
      `handler_name=${secondTrack}`,
      source,
    );
    const sourceBytes = await readFile(source);
    // Appended bytes belong to the source file and must not reach the model.
    await writeFile(source, Buffer.concat([sourceBytes, Buffer.from(trailing)]));
    const expected = ffmpeg('-i', source, ...sampleOutput);
    expect(expected.length).toBeGreaterThan(0);
    const { models, calls } = recordingRouter();
    const result = await readMedia(mediaExtractor(dir, models), source, 'audio/mp4');
    if (result.status !== 'ready') fail(`Audio did not reach the model: ${JSON.stringify(result)}`);
    expect(calls.map(({ job }) => job)).toEqual(['transcribe']);
    const sent = calls[0]!;
    checkModelBytes(sent.bytes, [canary.audio, coverMarker, secondTrack, trailing]);
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + expected.length, 4);
    header.write('WAVEfmt ', 8, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(Number(sampleRate), 24);
    header.writeUInt32LE(Number(sampleRate) * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(expected.length, 40);
    expect(sent.bytes).toEqual(Buffer.concat([header, expected]));
  });
});

test('wall 2 applies the file-size limit only to the source, before audio expands', async () => {
  await withTempDir('l9-wall-source-cap-', async (dir) => {
    const source = join(dir, 'source.wav');
    const bytes = taggedWav(1);
    await writeFile(source, bytes);
    const { models, calls } = recordingRouter();
    const limits = { ...DEFAULT_LIMITS, EXTRACT_MAX_FILE_BYTES: bytes.length };
    const result = await readMedia(mediaExtractor(dir, models, limits), source, 'audio/wav');
    if (result.status !== 'ready') fail(`Audio did not reach the model: ${JSON.stringify(result)}`);
    expect(calls.map(({ job }) => job)).toEqual(['transcribe']);
    expect(calls[0]!.bytes.length).toBeGreaterThan(bytes.length);
  });
});
