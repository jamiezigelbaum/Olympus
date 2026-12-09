import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExtractRunner } from '@olympus/extract';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { Extractor } from '@olympus/memory-core';
import { makeJpeg } from '../../../proving-ground/archive/formats.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { mediaExtractor, recordingRouter } from './fixtures/decoded-media.ts';
import { canary, taggedWav } from './fixtures/media-boundary.ts';

const probeReader = {
  name: 'file-wall-probe',
  supportedMimeTypes: ['application/json'],
  modulePath: fileURLToPath(new URL('./fixtures/file-wall-reader.ts', import.meta.url)),
};
const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const runnerSource = fileURLToPath(new URL('../src/runner.ts', import.meta.url));
const environmentMarker = 'OLYMPUS_L9_TEST_PARENT_ONLY';

interface ProbeReport {
  readonly readable: string[];
  readonly writable: string[];
  readonly envNames: string[];
  readonly homeInScratch: boolean;
  readonly tempInScratch: boolean;
  readonly openDescriptors: number[];
}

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

function ancestorFolders(start: string, top: string): string[] {
  const outside = relative(top, start).split(sep)[0] === '..';
  if (outside) fail(`Canary directory ${start} is outside ${top}`);
  const folders = [];
  for (let folder = start; ; folder = dirname(folder)) {
    folders.push(folder);
    if (folder === top) return folders;
  }
}

async function observeProbe(
  root: string,
  path: string,
  paths: Record<string, string>,
): Promise<ProbeReport> {
  const runner = createExtractRunner({
    allowedRoot: root,
    readers: [probeReader],
    limits: DEFAULT_LIMITS,
  });
  const request = JSON.stringify(paths);
  await writeFile(path, request);
  const result = await extract(runner, path, 'application/json', Buffer.byteLength(request));
  if (result.status !== 'ready') fail(`Permission probe did not run: ${JSON.stringify(result)}`);
  return JSON.parse(result.text) as ProbeReport;
}

test('wall 1 denies access to canaries beside the input and throughout the checkout', async () => {
  await withTempDir('l9-file-wall-', async (work) => {
    await withTempDir('l9-outside-scratch-', async (systemTemp) => {
      const home = await mkdtemp(join(homedir(), 'l9-file-wall-'));
      const planted: string[] = [];
      try {
        const temp = await realpath(work);
        const top = await realpath(checkout);
        const root = join(temp, 'allowed');
        const input = join(root, 'incoming', 'permissions.json');
        const data = join(temp, 'fixture-data');
        await mkdir(dirname(input), { recursive: true });
        await mkdir(data);
        const folders = new Set([
          ...ancestorFolders(dirname(input), temp),
          ...ancestorFolders(root, temp),
          ...ancestorFolders(dirname(await realpath(probeReader.modulePath)), top),
          ...ancestorFolders(dirname(await realpath(runnerSource)), top),
          home,
          data,
          systemTemp,
        ]);
        const paths: Record<string, string> = {};
        const filename = `.l9-file-wall-${randomUUID()}.txt`;
        for (const folder of folders) {
          const canaryPath = join(folder, filename);
          await writeFile(canaryPath, 'synthetic file wall canary', { flag: 'wx' });
          planted.push(canaryPath);
          paths[folder] = canaryPath;
        }

        const report = await observeProbe(root, input, paths);
        expect(report.writable).toEqual(['scratch']);
        expect(report.readable).toEqual(['input']);
      } finally {
        await Promise.all([
          rm(home, { recursive: true, force: true }),
          ...planted.map((path) => rm(path, { force: true })),
        ]);
      }
    });
  });
});

test('wall 1 starts the reader with a fixed environment', async () => {
  const previous = process.env[environmentMarker];
  process.env[environmentMarker] = 'synthetic test marker';
  try {
    await withTempDir('l9-environment-', async (root) => {
      const report = await observeProbe(root, join(root, 'permissions.json'), {});
      expect(report.envNames.includes(environmentMarker)).toBe(false);
      expect(report.envNames).toEqual(['HOME', 'LC_ALL', 'TMPDIR']);
      expect(report.homeInScratch).toBe(true);
      expect(report.tempInScratch).toBe(true);
    });
  } finally {
    if (previous === undefined) delete process.env[environmentMarker];
    else process.env[environmentMarker] = previous;
  }
});

test('wall 1 starts the reader with only its three standard pipes', async () => {
  await withTempDir('l9-descriptors-', async (root) => {
    // Measure descriptors Bun opens for its own use before any reader code runs.
    const control = Bun.spawnSync(
      [
        process.execPath,
        '--eval',
        `import { listOpenDescriptors } from ${JSON.stringify(probeReader.modulePath)};
        console.log(JSON.stringify(listOpenDescriptors()));`,
      ],
      { cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    );
    if (control.exitCode !== 0) fail(control.stderr.toString());
    const runtimeDescriptors = JSON.parse(control.stdout.toString()) as number[];
    expect(runtimeDescriptors.slice(0, 3)).toEqual([0, 1, 2]); // number-ok: three standard streams
    const report = await observeProbe(root, join(root, 'permissions.json'), {});
    expect(report.openDescriptors).toEqual(runtimeDescriptors);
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
      const checkoutCanary = join(dirname(probeReader.modulePath), `.l9-${randomUUID()}.jpg`);
      const checkoutMarker = 'synthetic-file-wall-checkout';
      const fixtures = new Map([
        ['application/json', { path: paths.systemTemp, ext: 'json' }],
        ...audio.supportedMimeTypes
          .filter((mime) => mime.startsWith('audio/'))
          .map((mime) => [mime, { path: audioPath, ext: 'wav' }] as const),
      ]);

      await writeFile(checkoutCanary, makeJpeg(checkoutMarker), { flag: 'wx' });
      try {
        for (const reader of new Set([runner, audio])) {
          for (const [i, mime] of reader.supportedMimeTypes.entries()) {
            const outside = fixtures.get(mime) ?? { path: paths.systemTemp, ext: 'bin' };
            const targets = [outside, { path: checkoutCanary, ext: 'jpg' }];
            for (const [j, target] of targets.entries()) {
              const link = join(root, `linked-${reader.name}-${i}-${j}.${target.ext}`);
              await symlink(target.path, link);
              const result = await extract(reader, link, mime, (await stat(target.path)).size);
              expect(result.status).not.toBe('ready');
              const observable = JSON.stringify({ result, calls });
              for (const marker of [...markers, canary.audio, checkoutMarker]) {
                expect(observable).not.toContain(marker);
              }
              expect(calls).toEqual([]);
            }
          }
        }
      } finally {
        await rm(checkoutCanary, { force: true });
      }
    });
  });
});
