import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { Extractor } from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { createExtractRunner } from '../src/runner.ts';
import { mediaExtractor, recordingRouter } from './fixtures/decoded-media.ts';
import { canary, taggedWav } from './fixtures/media-boundary.ts';

const probeReader = {
  name: 'file-wall-probe',
  supportedMimeTypes: ['application/json'],
  modulePath: fileURLToPath(new URL('./fixtures/file-wall-reader.ts', import.meta.url)),
};

function extract(extractor: Extractor, path: string, mime: string, size: number) {
  return extractor.extract({
    item_id: 'file-wall-class',
    file_path: path,
    filename: basename(path),
    mime_type: mime,
    size_bytes: size,
  });
}

async function plantCanaries(work: string, home: string, systemTemp: string) {
  const root = join(work, 'inputs');
  const data = join(work, 'fixture-data');
  for (const path of [root, data]) await mkdir(path);
  const paths = {
    home: join(home, 'note.txt'),
    data: join(data, 'note.txt'),
    sibling: join(root, 'neighbor.txt'),
    systemTemp: join(systemTemp, 'note.txt'),
  };
  const markers = Object.keys(paths).map((label) => `synthetic-file-wall-${label}`);
  await Promise.all(Object.values(paths).map((path, i) => writeFile(path, markers[i]!)));
  return { root, paths, markers };
}

test('wall 1 denies every outside file open while the reader can open its one input', async () => {
  await withTempDir('l9-file-wall-', async (work) => {
    await withTempDir('l9-outside-scratch-', async (systemTemp) => {
      // The repo's test preload sets HOME to a disposable directory.
      const home = await mkdtemp(join(homedir(), 'l9-file-wall-'));
      try {
        const { root, paths } = await plantCanaries(work, home, systemTemp);
        const runner = createExtractRunner({
          allowedRoot: root,
          readers: [probeReader],
          limits: DEFAULT_LIMITS,
        });
        const path = join(root, 'permissions.json');
        const request = JSON.stringify(paths);
        await writeFile(path, request);

        const result = await extract(runner, path, 'application/json', Buffer.byteLength(request));
        if (result.status !== 'ready')
          fail(`Permission probe did not run: ${JSON.stringify(result)}`);
        expect(JSON.parse(result.text)).toEqual({ inputWritable: false, readable: [] });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  });
});

test('wall 1 every registered reader refuses links to files outside the allowed root', async () => {
  await withTempDir('l9-file-wall-links-', async (work) => {
    await withTempDir('l9-link-target-', async (systemTemp) => {
      const home = join(work, 'fixture-home');
      await mkdir(home);
      const { root, paths, markers } = await plantCanaries(work, home, systemTemp);
      const { models, calls } = recordingRouter();
      const runner = createExtractRunner({
        allowedRoot: root,
        readers: [probeReader],
        limits: DEFAULT_LIMITS,
      });
      const audio = mediaExtractor(root, models);
      const audioBytes = taggedWav(1);
      const audioPath = join(systemTemp, 'annotated.wav');
      await writeFile(audioPath, audioBytes);
      const fixtures = new Map([
        ['application/json', { path: paths.systemTemp, ext: 'json' }],
        ...audio.supportedMimeTypes
          .filter((mime) => mime.startsWith('audio/'))
          .map((mime) => [mime, { path: audioPath, ext: 'wav' }] as const),
      ]);

      for (const reader of new Set([runner, audio])) {
        for (const [i, mime] of reader.supportedMimeTypes.entries()) {
          const fixture = fixtures.get(mime);
          // The media factory may expose vision MIME types after the rebuild.
          const target = fixture ?? { path: paths.systemTemp, ext: 'bin' };
          const link = join(root, `linked-${reader.name}-${i}.${target.ext}`);
          await symlink(target.path, link);
          const result = await extract(reader, link, mime, (await stat(target.path)).size);
          expect(result.status).not.toBe('ready');
          const observable = JSON.stringify({ result, calls });
          for (const marker of [...markers, canary.audio]) expect(observable).not.toContain(marker);
          expect(calls).toEqual([]);
        }
      }
    });
  });
});
