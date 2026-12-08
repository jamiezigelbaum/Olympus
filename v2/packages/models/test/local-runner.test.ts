// Local runner tests: checksummed downloader (SHA-256, atomic rename, Range resume, progress) + supervisor (RAM check, embed-stdio, idle shutdown, M2 hook).

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS, isModelCallError, type ModelSpec } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  downloadPinnedArtifact,
  LocalRunnerSupervisor,
  TRUST_LABELS,
  type DownloadProgressEvent,
} from '../src/index.ts';
import { startFakeModelServer, writeFakeEmbedHelperScript } from './helpers.ts';

describe('Local runner downloader', () => {
  test('downloads, verifies SHA-256, atomically renames, emits progress, and skips verified cache', async () => {
    const payload = Buffer.from('synthetic-gguf-weights-payload-0123456789abcdef', 'utf8');
    const sha256 = createHash('sha256').update(payload).digest('hex');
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
          modelShortName: 'local-test',
          destDir: dir,
          onProgress: (e) => events.push(e),
        });
        expect(outPath).toBe(join(dir, 'weights.bin'));
        expect(existsSync(`${outPath}.part`)).toBe(false);
        expect((await readFile(outPath)).equals(payload)).toBe(true);
        expect(events.map((e) => e.status)).toContain('downloading');
        expect(events.map((e) => e.status)).toContain('verifying');
        expect(events[events.length - 1]?.status).toBe('verified');
        expect(hits).toBe(1);

        // Second call verifies local file and makes zero HTTP calls.
        await downloadPinnedArtifact(artifact, { modelShortName: 'local-test', destDir: dir });
        expect(hits).toBe(1);

        // Resume from partial .part file via Range header.
        const resumeDir = join(dir, 'resume');
        await writeFile(join(dir, 'seed.part'), payload.subarray(0, 12));
        const { mkdir, rename } = await import('node:fs/promises');
        await mkdir(resumeDir, { recursive: true });
        await rename(join(dir, 'seed.part'), join(resumeDir, 'weights.bin.part'));
        const resumed = await downloadPinnedArtifact(artifact, { modelShortName: 'local-test', destDir: resumeDir });
        expect((await readFile(resumed)).equals(payload)).toBe(true);
        expect(server.requests[server.requests.length - 1]?.headers.range).toBe('bytes=12-');

        // Rejects checksum mismatch and leaves no final file or .part.
        const badDir = join(dir, 'bad');
        await expect(
          downloadPinnedArtifact(
            { ...artifact, sha256: '0'.repeat(64) },
            { modelShortName: 'local-test', destDir: badDir },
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

describe('LocalRunnerSupervisor', () => {
  test('checks free RAM before starting, runs embed-stdio on first use, and shuts down when idle', async () => {
    await withTempDir('olympus-sup-', async (dir) => {
      const helperScript = await writeFakeEmbedHelperScript(dir);
      const spec: ModelSpec = {
        short_name: 'local-embed-test',
        provider: 'local',
        provider_model_id: 'embeddinggemma-2-litert-24d962e',
        trust_kind: 'local',
        trust_label: TRUST_LABELS.local,
        context_window: 2048,
        capabilities: { image_embed: true },
        min_ram_gb: 4,
        quirks: { runner: 'embed-stdio' },
      };

      // Low RAM refusal before starting.
      const lowRamSup = new LocalRunnerSupervisor({
        embedHelperCommand: [process.execPath, helperScript],
        getFreeRamBytes: () => 1 * 1024 * 1024 * 1024,
      });
      expect(lowRamSup.checkAvailability(spec).available).toBe(false);
      let caught: unknown;
      try {
        await lowRamSup.withRunner(spec, undefined, async () => 'ok');
      } catch (err) {
        caught = err;
      }
      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) expect(caught.kind).toBe('unavailable');
      expect(lowRamSup.isRunning(spec.short_name)).toBe(false);

      // Sufficient RAM: starts lazily on first use, embeds via real stdio child, stops after idle timeout.
      const sup = new LocalRunnerSupervisor({
        limits: { ...DEFAULT_LIMITS, LOCAL_MODEL_IDLE_SHUTDOWN_MS: 60 },
        embedHelperCommand: [process.execPath, helperScript],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      expect(sup.isRunning(spec.short_name)).toBe(false);
      const out = await sup.withRunner(spec, undefined, async (handle) => {
        if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
        return handle.embed({ items: [{ id: 'e1', text: 'hello world', task: 'document' }] });
      });
      expect(sup.isRunning(spec.short_name)).toBe(true);
      expect(out.vectors).toHaveLength(1);
      expect(out.vectors[0]?.dim).toBe(4);
      expect(out.vectors[0]?.vector[0]).toBeCloseTo(0.5);

      // Wait past idle shutdown window and confirm runner stopped automatically.
      await new Promise((r) => setTimeout(r, 120));
      expect(sup.isRunning(spec.short_name)).toBe(false);

      // Clean extension point for Milestone 2 runners (whisper, reranker, litert-chat).
      sup.registerRunner('whisper', async () => ({ kind: 'whisper', stop: async () => undefined }));
      const whisperSpec: ModelSpec = { ...spec, short_name: 'local-whisper', quirks: { runner: 'whisper' } };
      expect(sup.checkAvailability(whisperSpec).available).toBe(true);

      // Liveness progress: child stdout progress lines report via onProgress, and dead runners restart on next use.
      const progressHelper = await writeFakeEmbedHelperScript(dir, { emitProgress: true });
      const liveSup = new LocalRunnerSupervisor({
        embedHelperCommand: [process.execPath, progressHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      let progressEvents = 0;
      await liveSup.withRunner(spec, undefined, async (handle) => {
        if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
        expect(handle.isAlive()).toBe(true);
        await handle.embed({ items: [{ id: 'p1', text: 'hello' }] }, undefined, () => { progressEvents += 1; });
      });
      // One child liveness progress line + one vector completion progress tick.
      expect(progressEvents).toBeGreaterThanOrEqual(2);
      await liveSup.stopAll();
      await sup.stopAll();
    });
  });
});
