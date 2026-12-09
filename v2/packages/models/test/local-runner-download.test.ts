import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { DEFAULT_LIMITS, isModelCallError, type ModelSpec } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  downloadPinnedArtifact,
  downloadPinnedRuntimeArtifact,
  extractPinnedRuntimeArtifact,
  loadModelsRegistry,
  LocalRunnerSupervisor,
  type DownloadProgressEvent,
} from '@olympus/models';
import {
  extractEmbedHelperConfig,
  parseEmbedHelperConfig,
} from '../src/local-runner/embed-config.ts';
import { prepareEmbedItem } from '../src/local-runner/embed-helper.ts';
import { extractZipEntry } from '../src/local-runner/zip.ts';
import { startFakeModelServer } from './helpers.ts';
import { makeLocalSpec } from './local-runner-test-spec.ts';

describe('Local runner downloader', () => {
  test('downloads, verifies SHA-256, atomically renames, emits progress, resumes via Range, and skips verified cache', async () => {
    const payload = Buffer.from('synthetic-gguf-weights-payload-0123456789abcdef', 'utf8');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const spec = makeLocalSpec({ short_name: 'local-dl-test' });
    let hits = 0;
    const server = await startFakeModelServer((req, res) => {
      hits += 1;
      const range = req.headers.range;
      if (typeof range === 'string' && range.startsWith('bytes=')) {
        const start = Number(range.slice('bytes='.length).split('-')[0]);
        const slice = payload.subarray(start);
        res.writeHead(206, { 'Content-Length': String(slice.length) });
        res.end(slice);
        return;
      }
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.end(payload);
    });
    try {
      await withTempDir('olympus-dl-', async (dir) => {
        const events: DownloadProgressEvent[] = [];
        const artifact = {
          name: 'weights.bin',
          url: `${server.baseUrl}/weights.bin`,
          bytes: payload.length,
          sha256,
        };

        const outPath = await downloadPinnedArtifact(artifact, {
          spec,
          destDir: dir,
          limits: DEFAULT_LIMITS,
          onProgress: (e) => events.push(e),
        });
        expect(outPath).toBe(join(dir, 'weights.bin'));
        expect(existsSync(`${outPath}.part`)).toBe(false);
        expect((await readFile(outPath)).equals(payload)).toBe(true);
        expect(events.map((e) => e.status)).toContain('downloading');
        expect(events.map((e) => e.status)).toContain('verifying');
        expect(events[events.length - 1]?.status).toBe('verified');
        expect(hits).toBe(1);

        // Verified cache hit makes zero HTTP requests.
        await downloadPinnedArtifact(artifact, { spec, destDir: dir, limits: DEFAULT_LIMITS });
        expect(hits).toBe(1);

        // Resume from partial .part file via Range header.
        const resumeDir = join(dir, 'resume');
        await mkdir(resumeDir, { recursive: true });
        await writeFile(join(dir, 'seed.part'), payload.subarray(0, 12));
        await rename(join(dir, 'seed.part'), join(resumeDir, 'weights.bin.part'));
        const resumed = await downloadPinnedArtifact(artifact, {
          spec,
          destDir: resumeDir,
          limits: DEFAULT_LIMITS,
        });
        expect((await readFile(resumed)).equals(payload)).toBe(true);
        expect(server.requests[server.requests.length - 1]?.headers.range).toBe('bytes=12-');

        // Rejects SHA-256 mismatch and leaves no final file or .part.
        const badDir = join(dir, 'bad');
        await expect(
          downloadPinnedArtifact(
            { ...artifact, sha256: '0'.repeat(64) },
            { spec, destDir: badDir, limits: DEFAULT_LIMITS },
          ),
        ).rejects.toThrow(/SHA-256 mismatch/);
        expect(existsSync(join(badDir, 'weights.bin'))).toBe(false);
        expect(existsSync(join(badDir, 'weights.bin.part'))).toBe(false);
      });
    } finally {
      await server.close();
    }
  });
});

function buildTestZip(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly data: Buffer;
    readonly deflate?: boolean;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(entry.data.byteLength, 22);
    local.writeUInt16LE(nameBuf.byteLength, 26);
    localParts.push(local, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(payload.byteLength, 20);
    cd.writeUInt32LE(entry.data.byteLength, 24);
    cd.writeUInt16LE(nameBuf.byteLength, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.byteLength + nameBuf.byteLength + payload.byteLength;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('Shipped embed helper and runtime wheel downloads', () => {
  test('must-hold: a same-size cached native library must match its pinned checksum', async () => {
    const library = Buffer.from('synthetic native library');
    const corrupted = Buffer.from(library);
    corrupted[0] = corrupted[0]! ^ 1;
    const archiveEntry = 'litert_lm/fixture.so';
    const wheel = buildTestZip([{ name: archiveEntry, data: library }]);
    const server = await startFakeModelServer((_request, response) => {
      response.end(wheel);
    });
    try {
      await withTempDir('olympus-runtime-checksum-', async (dir) => {
        const platform = `${process.platform}-${process.arch}`;
        const spec = makeLocalSpec({
          quirks: {
            runtime_downloads: {
              [platform]: {
                name: 'fixture.whl',
                url: `${server.baseUrl}/fixture.whl`,
                bytes: wheel.byteLength,
                sha256: createHash('sha256').update(wheel).digest('hex'),
                archive_entry: archiveEntry,
                extracted_name: 'fixture.so',
                extracted_sha256: createHash('sha256').update(library).digest('hex'),
              },
            },
          },
        });
        const artifact = extractPinnedRuntimeArtifact(spec, platform);
        if (!artifact) throw new Error('Expected the pinned runtime artifact');
        const options = { spec, destDir: dir, limits: DEFAULT_LIMITS };
        const path = await downloadPinnedRuntimeArtifact(artifact, options);
        expect(await readFile(path)).toEqual(library);
        await writeFile(path, corrupted);

        const reload = await downloadPinnedRuntimeArtifact(artifact, options).then(
          (path) => ({ path }),
          (error: unknown) => ({ error }),
        );
        if ('error' in reload) {
          expect(String(reload.error)).toMatch(/checksum|sha-?256/i);
        } else {
          expect(await readFile(reload.path)).toEqual(library);
        }
      });
    } finally {
      await server.close();
    }
  });

  test('extracts stored and deflated ZIP entries and downloads pinned runtime wheels', async () => {
    const dylibBytes = Buffer.from('synthetic-litert-native-library-bytes-0123456789'.repeat(8));
    const storedBytes = Buffer.from('stored-metadata-entry');
    const wheel = buildTestZip([
      { name: 'litert_lm/META', data: storedBytes, deflate: false },
      { name: 'litert_lm/liblitert-lm.dylib', data: dylibBytes, deflate: true },
    ]);
    expect(Buffer.from(extractZipEntry(wheel, 'litert_lm/META')!).equals(storedBytes)).toBe(true);
    expect(
      Buffer.from(extractZipEntry(wheel, 'litert_lm/liblitert-lm.dylib')!).equals(dylibBytes),
    ).toBe(true);
    expect(extractZipEntry(wheel, 'litert_lm/missing.so')).toBeNull();

    const wheelSha = createHash('sha256').update(wheel).digest('hex');
    let hits = 0;
    const server = await startFakeModelServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'Content-Length': String(wheel.byteLength) });
      res.end(wheel);
    });
    try {
      await withTempDir('olympus-wheel-dl-', async (dir) => {
        const spec = makeLocalSpec({ short_name: 'wheel-test' });
        const runtimeArtifact = {
          name: 'litert_lm_api-test.whl',
          url: `${server.baseUrl}/litert_lm_api-test.whl`,
          bytes: wheel.byteLength,
          sha256: wheelSha,
          archiveEntry: 'litert_lm/liblitert-lm.dylib',
          extractedName: 'liblitert-lm.dylib',
          extractedSha256: createHash('sha256').update(dylibBytes).digest('hex'),
        };
        const libPath = await downloadPinnedRuntimeArtifact(runtimeArtifact, {
          spec,
          destDir: dir,
          limits: DEFAULT_LIMITS,
        });
        expect((await readFile(libPath)).equals(dylibBytes)).toBe(true);
        expect(existsSync(`${libPath}.part`)).toBe(false);
        expect(hits).toBe(1);

        // Second call uses verified cache and skips HTTP.
        const secondPath = await downloadPinnedRuntimeArtifact(runtimeArtifact, {
          spec,
          destDir: dir,
          limits: DEFAULT_LIMITS,
        });
        expect(secondPath).toBe(libPath);
        expect(hits).toBe(1);
      });
    } finally {
      await server.close();
    }
  });

  test('models.yaml embedding entry carries all M0 1a settings and pinned runtime downloads', async () => {
    const registry = await loadModelsRegistry();
    const spec = registry.jobs.embed[0]!;
    const raw = extractEmbedHelperConfig(spec);
    expect(raw).not.toBeNull();
    const parsed = parseEmbedHelperConfig(raw);
    expect(typeof parsed).toBe('object');
    if (typeof parsed === 'string') throw new Error(parsed);
    expect(parsed.dimension).toBe(768);
    expect(parsed.vision_tokens_per_image).toBe(140);
    expect(parsed.max_input_length).toBe(2048);
    expect(parsed.min_input_length).toBe(128);
    expect(parsed.max_image_bytes).toBe(16_777_216);
    expect(parsed.num_threads).toBe(2);
    expect(parsed.activation_data_type).toBe(0);
    expect(parsed.overflow_strategy).toBe(0);
    expect(parsed.normalize).toBe(true);
    expect(parsed.min_log_level).toBe(4);
    expect(parsed.query_prefix).toBe('task: search result | query: ');
    expect(parsed.document_prefix).toBe('title: none | text: ');
    expect(parsed.device_order).toEqual([
      { device: 'gpu', vision: true },
      { device: 'cpu', vision: true },
      { device: 'gpu', vision: false },
      { device: 'cpu', vision: false },
    ]);

    for (const platform of ['darwin-arm64', 'linux-x64', 'linux-arm64']) {
      const rt = extractPinnedRuntimeArtifact(spec, platform);
      expect(rt).not.toBeNull();
      expect(rt?.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(rt?.extractedSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(rt?.archiveEntry).toContain('liblitert-lm.');
    }
    expect(typeof parseEmbedHelperConfig({ dimension: 768 })).toBe('string');
  });

  test('prepareEmbedItem applies task prefixes and refuses invalid or conflicting fields', async () => {
    const registry = await loadModelsRegistry();
    const spec = registry.jobs.embed[0]!;
    const cfg = parseEmbedHelperConfig(extractEmbedHelperConfig(spec));
    if (typeof cfg === 'string') throw new Error(cfg);

    expect(prepareEmbedItem({ text: 'garden wall', task: 'query' }, true, cfg).text).toBe(
      'task: search result | query: garden wall',
    );
    expect(prepareEmbedItem({ text: 'garden wall', task: 'document' }, true, cfg).text).toBe(
      'title: none | text: garden wall',
    );
    expect(() =>
      prepareEmbedItem({ id: 'missing-task-item', text: 'garden wall' }, true, cfg),
    ).toThrow(/missing-task-item.*task/i);
    const b64 = Buffer.from([1, 2, 3]).toString('base64');
    const imgOnly = prepareEmbedItem({ text: '', image_bytes: b64, task: 'document' }, true, cfg);
    expect(imgOnly.text).toBe('title: none | text: ');
    expect(imgOnly.imageBuf?.byteLength).toBe(3);

    expect(() => prepareEmbedItem({ text: 'hi', task: 'bogus' }, true, cfg)).toThrow(
      /Unsupported embed task/,
    );
    expect(() =>
      prepareEmbedItem(
        { text: 'hi', image: '/tmp/a.jpg', image_bytes: b64, task: 'document' },
        true,
        cfg,
      ),
    ).toThrow(/both image_path and image_bytes/);
    expect(() =>
      prepareEmbedItem({ text: 'hi', image_bytes: '', task: 'document' }, true, cfg),
    ).toThrow(/empty/);
    expect(() => prepareEmbedItem({ text: 'hi', image: '', task: 'document' }, true, cfg)).toThrow(
      /non-empty/,
    );
    expect(() => prepareEmbedItem({ text: '', task: 'document' }, true, cfg)).toThrow(
      /non-empty text or an image/,
    );
    expect(() =>
      prepareEmbedItem({ text: 'hi', extra: true, task: 'document' }, true, cfg),
    ).toThrow(/Unsupported embed item field/);
  });

  test('refuses runtime archive missing extracted_sha256 and refuses tampered library before dlopen', async () => {
    const library = Buffer.from('fake-native-library-for-checksum-check');
    const tampered = Buffer.from(library);
    tampered[0] = tampered[0]! ^ 1;
    const wheel = buildTestZip([{ name: 'litert_lm/liblitert-lm.dylib', data: library }]);
    const server = await startFakeModelServer((_req, res) => {
      res.end(wheel);
    });
    try {
      await withTempDir('olympus-rt-guard-', async (dir) => {
        const spec = makeLocalSpec();
        await expect(
          downloadPinnedRuntimeArtifact(
            {
              name: 'no-ext-sha.whl',
              url: `${server.baseUrl}/no-ext-sha.whl`,
              bytes: wheel.byteLength,
              sha256: createHash('sha256').update(wheel).digest('hex'),
              archiveEntry: 'litert_lm/liblitert-lm.dylib',
            },
            { spec, destDir: dir, limits: DEFAULT_LIMITS },
          ),
        ).rejects.toThrow(/extracted_sha256/);

        await expect(
          downloadPinnedRuntimeArtifact(
            {
              name: 'bad-ext-sha.whl',
              url: `${server.baseUrl}/bad-ext-sha.whl`,
              bytes: wheel.byteLength,
              sha256: createHash('sha256').update(wheel).digest('hex'),
              archiveEntry: 'litert_lm/liblitert-lm.dylib',
              extractedName: 'liblitert-lm.dylib',
              extractedSha256: '0'.repeat(64),
            },
            { spec, destDir: dir, limits: DEFAULT_LIMITS },
          ),
        ).rejects.toThrow(/SHA-256 mismatch/);

        const registry = await loadModelsRegistry();
        const embedSpec = registry.jobs.embed[0]!;
        const modelPath = join(dir, 'weights.litertlm');
        const libPath = join(dir, 'tampered.dylib');
        await writeFile(modelPath, 'fake-weights');
        await writeFile(libPath, tampered);
        const sup = new LocalRunnerSupervisor({
          limits: DEFAULT_LIMITS,
          modelPathResolver: () => modelPath,
          libraryPathResolver: () => libPath,
          getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
        });
        try {
          let caught: unknown;
          try {
            await sup.withRunner(embedSpec, undefined, async () => 'never');
          } catch (err) {
            caught = err;
          }
          expect(isModelCallError(caught) && caught.kind === 'unavailable').toBe(true);
          expect((caught as Error).message).toMatch(/SHA-256 mismatch/i);
        } finally {
          await sup.stopAll();
        }

        // Library found beside the model file (no libraryPathResolver) must also match its pinned hash.
        const runtime = extractPinnedRuntimeArtifact(embedSpec);
        if (runtime?.extractedName) {
          const besideLibPath = join(dir, runtime.extractedName);
          await writeFile(besideLibPath, tampered);
          const besideSup = new LocalRunnerSupervisor({
            limits: DEFAULT_LIMITS,
            modelPathResolver: () => modelPath,
            getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
          });
          try {
            let caught: unknown;
            try {
              await besideSup.withRunner(embedSpec, undefined, async () => 'never');
            } catch (err) {
              caught = err;
            }
            expect(isModelCallError(caught) && caught.kind === 'unavailable').toBe(true);
            expect((caught as Error).message).toMatch(/SHA-256 mismatch/i);
          } finally {
            await besideSup.stopAll();
          }
        }
      });
    } finally {
      await server.close();
    }
  });

  test('shipped embed-helper reports clean unavailable fatals with no leaked child across missing assets', async () => {
    const registry = await loadModelsRegistry();
    const spec = registry.jobs.embed[0]!;

    // 1. Nothing configured at all -> starts shipped helper -> framed fatal -> unavailable.
    const bareSup = new LocalRunnerSupervisor({
      limits: DEFAULT_LIMITS,
      getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
    });
    try {
      let caught: unknown;
      try {
        await bareSup.withRunner(spec, undefined, async () => 'never');
      } catch (err) {
        caught = err;
      }
      expect(isModelCallError(caught) && caught.kind === 'unavailable').toBe(true);
      expect((caught as Error).message).toMatch(/fatal: .*librar/i);
    } finally {
      await bareSup.stopAll();
    }

    // 2. Unloadable corrupt library downloaded from pinned wheel alongside weights -> framed fatal.
    const fakeWeights = Buffer.from('fake-litert-model-bytes');
    const fakeLib = Buffer.from('not-a-valid-shared-library');
    const platformKey = `${process.platform}-${process.arch}`;
    const libName = process.platform === 'darwin' ? 'liblitert-lm.dylib' : 'liblitert-lm.so';
    const wheel = buildTestZip([{ name: `litert_lm/${libName}`, data: fakeLib, deflate: true }]);
    const server = await startFakeModelServer((req, res) => {
      const body = req.url?.endsWith('.whl') ? wheel : fakeWeights;
      res.writeHead(200, { 'Content-Length': String(body.byteLength) });
      res.end(body);
    });
    try {
      await withTempDir('olympus-shipped-corrupt-', async (dir) => {
        const modelsDir = join(dir, 'models');
        const testSpec: ModelSpec = {
          ...spec,
          quirks: {
            ...spec.quirks,
            download: {
              name: 'test.litertlm',
              url: `${server.baseUrl}/test.litertlm`,
              bytes: fakeWeights.byteLength,
              sha256: createHash('sha256').update(fakeWeights).digest('hex'),
            },
            runtime_downloads: {
              [platformKey]: {
                name: 'test-litert.whl',
                url: `${server.baseUrl}/test-litert.whl`,
                bytes: wheel.byteLength,
                sha256: createHash('sha256').update(wheel).digest('hex'),
                archive_entry: `litert_lm/${libName}`,
                extracted_name: libName,
                extracted_sha256: createHash('sha256').update(fakeLib).digest('hex'),
              },
            },
          },
        };
        const sup = new LocalRunnerSupervisor({
          limits: DEFAULT_LIMITS,
          modelsDir,
          getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
        });
        try {
          let caught: unknown;
          try {
            await sup.withRunner(testSpec, undefined, async () => 'never');
          } catch (err) {
            caught = err;
          }
          expect(isModelCallError(caught) && caught.kind === 'unavailable').toBe(true);
          expect((caught as Error).message).toMatch(/fatal: .*load.*librar/i);
          expect(existsSync(join(modelsDir, 'test.litertlm'))).toBe(true);
          expect(existsSync(join(modelsDir, 'test-litert.whl'))).toBe(true);
        } finally {
          await sup.stopAll();
        }
      });
    } finally {
      await server.close();
    }
  });
});
