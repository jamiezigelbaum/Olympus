// Wall 1 belt (playlists, concat lists, outside references), Wall 2 JPEG re-encode,
// and Wall 3 tested export list constant.

import { spawnSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as extract from '@olympus/extract';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { mediaExtractor, readMedia, recordingRouter } from './fixtures/decoded-media.ts';
import { canary, taggedPng } from './fixtures/media-boundary.ts';

const EXPECTED_EXPORTS = ['createExtractRunner', 'runReaderChildIfMain'] as const;

test('wall 3 runtime value export list matches the tested constant exactly', () => {
  const names = Object.getOwnPropertyNames(extract).sort();
  expect(names).toEqual([...EXPECTED_EXPORTS].sort());
  for (const name of EXPECTED_EXPORTS) {
    expect(typeof extract[name]).toBe('function');
  }
  const extraSymbols = Object.getOwnPropertySymbols(extract).filter(
    (sym) => sym !== Symbol.toStringTag,
  );
  expect(extraSymbols).toEqual([]);
});

test('wall 1 refuses playlists and concat lists naming an outside canary across every media MIME type', async () => {
  await withTempDir('l9-wall1-lists-', async (work) => {
    const root = join(work, 'inputs');
    const outside = join(work, 'outside');
    await mkdir(root);
    await mkdir(outside);
    const secretMarker = 'synthetic-playlist-canary-bytes';
    const secretFile = join(outside, 'secret.txt');
    await writeFile(secretFile, secretMarker);

    const payloads = [
      {
        name: 'playlist.m3u8',
        content: `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:1.0,\nfile://${secretFile}\n#EXT-X-ENDLIST\n`,
      },
      {
        name: 'concat.txt',
        content: `ffconcat version 1.0\nfile '${secretFile}'\n`,
      },
    ];

    const { models, calls } = recordingRouter();
    const extractor = mediaExtractor(root, models, DEFAULT_LIMITS);
    expect(extractor.supportedMimeTypes.length).toBeGreaterThan(0);

    for (const [pIdx, payload] of payloads.entries()) {
      for (const [mIdx, mime] of extractor.supportedMimeTypes.entries()) {
        const filePath = join(root, `attack-${pIdx}-${mIdx}-${payload.name}`);
        await writeFile(filePath, payload.content);
        const result = await extractor.extract({
          item_id: `list-${pIdx}-${mIdx}`,
          file_path: filePath,
          filename: payload.name,
          mime_type: mime,
          size_bytes: Buffer.byteLength(payload.content),
        });
        expect(result.status).toBe('failed');
        const observed = JSON.stringify({ result, calls });
        expect(observed).not.toContain(secretMarker);
        expect(calls).toEqual([]);
      }
    }
  });
});

test('wall 2 freshly re-encodes tagged JPEG with EXIF/comment/trailing bytes into clean decoded pixels', async () => {
  await withTempDir('l9-wall2-jpeg-', async (dir) => {
    const seedPng = join(dir, 'seed.png');
    const jpgPath = join(dir, 'tagged.jpg');
    await writeFile(seedPng, taggedPng());
    const mk = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-nostdin',
        '-i',
        seedPng,
        '-metadata',
        `comment=${canary.comment}`,
        '-metadata',
        `artist=${canary.exif}`,
        jpgPath,
      ],
      { stdio: 'pipe' },
    );
    if (mk.status !== 0) fail(mk.stderr.toString());
    const trailing = 'synthetic-jpeg-trailing-marker';
    const raw = Buffer.concat([await readFile(jpgPath), Buffer.from(trailing)]);
    await writeFile(jpgPath, raw);

    const expectedPixels = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-nostdin',
      '-i',
      jpgPath,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    if (expectedPixels.status !== 0) fail(expectedPixels.stderr.toString());

    const { models, calls } = recordingRouter();
    const res = await readMedia(mediaExtractor(dir, models, DEFAULT_LIMITS), jpgPath, 'image/jpeg');
    expect(res.status).toBe('ready');
    expect(calls.map((c) => c.job)).toEqual(['see']);
    const sent = calls[0]!;
    expect(sent.bytes.includes(canary.comment)).toBe(false);
    expect(sent.bytes.includes(canary.exif)).toBe(false);
    expect(sent.bytes.includes(trailing)).toBe(false);
    const outPath = join(dir, 'sent-img');
    await writeFile(outPath, sent.bytes);
    const decoded = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-nostdin',
      '-i',
      outPath,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    expect(decoded.status).toBe(0);
    expect(decoded.stdout).toEqual(expectedPixels.stdout);
  });
});
