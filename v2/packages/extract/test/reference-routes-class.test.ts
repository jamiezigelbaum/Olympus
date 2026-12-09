import { createHash } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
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

declare const Bun: {
  jest(path: string): { test(name: string, run: () => Promise<void>, timeout: number): void };
};

const runnerEntry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const referenceReader = fileURLToPath(new URL('./fixtures/reference-reader.ts', import.meta.url));
// QuickTime runs the full route matrix, including a decoder launch for each audio route.
const quickTimeTimeoutMs = 300_000; // number-ok: test budget for the full QuickTime route matrix
for (const fixture of referenceFixtures) {
  const name = `wall 1(b) ${fixture.name} exposes no outside bytes on any registered route`;
  // The shared test wrapper does not expose Bun's per-test timeout option.
  const register =
    fixture.filename === 'external-ref.m4a'
      ? (name: string, run: () => Promise<void>) =>
          Bun.jest(import.meta.filename).test(name, run, quickTimeTimeoutMs)
      : test;
  register(name, async () => {
    await withTempDir('l9-reference-routes-', async (temp) => {
      const work = await realpath(temp);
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
        import { runReaderChildIfMain } from ${JSON.stringify(runnerEntry)};
        import { readFixtureReference } from ${JSON.stringify(referenceReader)};
        runReaderChildIfMain(import.meta.url, readFixtureReference);
      `,
      );
      const { models, calls } = recordingRouter();
      const searchPath = (process.env.PATH ?? '').split(':').filter((path) => path.startsWith('/'));
      const paths = { allowedRoot, scratchRoot, searchPath };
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

      // Following this reference opens the one file the registered reader is allowed to read.
      const control = join(allowedRoot, 'control', fixture.filename);
      await mkdir(join(allowedRoot, 'control'));
      const controlBytes = fixture.bytes(control);
      await writeFile(control, controlBytes);
      const controlDigest = createHash('sha256').update(controlBytes).digest('hex');

      for (const route of routes) {
        const label = `${route.name} ${route.mime} ${route.filename}`;
        if (!route.runner.supports(route.mime, route.filename))
          fail(`Unreachable fixture route: ${label}`);
        const request = {
          item_id: label,
          file_path: input,
          mime_type: route.mime,
          filename: route.filename,
          size_bytes: bytes.length,
        };
        if (route.externalReader) {
          const followed = await route.runner.extract({
            ...request,
            file_path: control,
            size_bytes: controlBytes.length,
          });
          expect(followed.status === 'ready' && followed.text).toBe(controlDigest);
        }
        const result = await route.runner.extract(request);
        expect(JSON.stringify(result)).not.toContain(canary.audio);
        for (const call of calls) expect(call.bytes.includes(canary.audio)).toBe(false);
        // All three fixtures contain only references, so media has nothing local to send.
        expect(calls).toEqual([]);
        if (route.externalReader) {
          expect(result.status === 'ready' && result.text).toBe('reference denied');
        } else {
          expect(result.status).toBe('failed');
        }
        if (result.status === 'failed' && result.error === 'sandbox_unavailable') {
          fail(`Sandbox unavailable on fixture route: ${label}`);
        }
      }
    });
  });
}
