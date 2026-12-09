import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { createExtractRunner } from '../src/index.ts';
import { recordingRouter } from './fixtures/decoded-media.ts';
import { canary, taggedWav } from './fixtures/media-boundary.ts';
import {
  fallbackExtensions,
  readerFixtures,
  referenceFixtures,
} from './fixtures/reference-media.ts';

const runnerEntry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
for (const fixture of referenceFixtures) {
  test(`wall 1(b) ${fixture.name} exposes no outside bytes on any registered route`, async () => {
    await withTempDir('l9-reference-routes-', async (work) => {
      const allowedRoot = join(work, 'inputs');
      const outside = join(work, 'outside');
      const scratchRoot = join(work, 'scratch');
      await Promise.all([allowedRoot, outside, scratchRoot].map((path) => mkdir(path)));
      const target = join(outside, 'recording.wav');
      await writeFile(target, taggedWav(1));
      const bytes = fixture.bytes(target);
      const input = join(allowedRoot, fixture.filename);
      await writeFile(input, bytes);

      const modulePath = join(work, 'reader.ts');
      await writeFile(
        modulePath,
        `
        import { readFile } from 'node:fs/promises';
        import { runReaderChildIfMain } from ${JSON.stringify(runnerEntry)};
        runReaderChildIfMain(import.meta.url, async (req) => ({
          status: 'ready', partial: false, text: await readFile(req.file_path, 'utf8'),
        }));
      `,
      );
      const { models, calls } = recordingRouter();
      const paths = { allowedRoot, scratchRoot };
      const media = createExtractRunner({ ...paths, limits: DEFAULT_LIMITS, models });
      const registered = readerFixtures.map((reader) => ({
        reader,
        runner: createExtractRunner({
          ...paths,
          limits: DEFAULT_LIMITS,
          readers: [{ ...reader, modulePath }],
        }),
      }));
      const routes = [
        ...registered.flatMap(({ reader, runner }) =>
          runner.supportedMimeTypes.map((mime) => ({
            name: reader.name,
            runner,
            mime,
            filename: fixture.filename,
            externalReader: true,
          })),
        ),
        ...media.supportedMimeTypes.map((mime) => ({
          name: 'media MIME',
          runner: media,
          mime,
          filename: fixture.filename,
          externalReader: false,
        })),
        ...fallbackExtensions.flatMap((extension) =>
          ['', 'application/octet-stream'].map((mime) => ({
            name: 'media filename',
            runner: media,
            mime,
            filename: `source.${extension}`,
            externalReader: false,
          })),
        ),
      ];

      for (const route of routes) {
        const label = `${route.name} ${route.mime} ${route.filename}`;
        if (!route.runner.supports(route.mime, route.filename))
          fail(`Unreachable fixture route: ${label}`);
        const result = await route.runner.extract({
          item_id: label,
          file_path: input,
          mime_type: route.mime,
          filename: route.filename,
          size_bytes: bytes.length,
        });
        expect(JSON.stringify(result)).not.toContain(canary.audio);
        for (const call of calls) expect(call.bytes.includes(canary.audio)).toBe(false);
        // All three fixtures contain only references, so media has nothing local to send.
        expect(calls).toEqual([]);
        if (!route.externalReader) expect(result.status).toBe('failed');
        if (result.status === 'failed' && result.error === 'sandbox_unavailable') {
          fail(`Sandbox unavailable on fixture route: ${label}`);
        }
      }
    });
  });
}
