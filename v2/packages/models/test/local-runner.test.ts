// Local runner tests: checksummed downloader, supervisor auto-download before launch, image_bytes stdio, cancel/kill-restart on abort, RAM check, idle shutdown.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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

function makeLocalSpec(overrides: Partial<ModelSpec> = {}): ModelSpec {
  return {
    short_name: 'local-embed-test',
    provider: 'local',
    provider_model_id: 'embeddinggemma-2-litert-24d962e',
    trust_kind: 'local',
    trust_label: TRUST_LABELS.local,
    context_window: 2048,
    capabilities: { image_embed: true },
    min_ram_gb: 2,
    quirks: { runner: 'embed-stdio' },
    ...overrides,
  };
}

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
        const artifact = { name: 'weights.bin', url: `${server.baseUrl}/weights.bin`, bytes: payload.length, sha256 };

        const outPath = await downloadPinnedArtifact(artifact, { spec, destDir: dir, onProgress: (e) => events.push(e) });
        expect(outPath).toBe(join(dir, 'weights.bin'));
        expect(existsSync(`${outPath}.part`)).toBe(false);
        expect((await readFile(outPath)).equals(payload)).toBe(true);
        expect(events.map((e) => e.status)).toContain('downloading');
        expect(events.map((e) => e.status)).toContain('verifying');
        expect(events[events.length - 1]?.status).toBe('verified');
        expect(hits).toBe(1);

        // Verified cache hit makes zero HTTP requests.
        await downloadPinnedArtifact(artifact, { spec, destDir: dir });
        expect(hits).toBe(1);

        // Resume from partial .part file via Range header.
        const resumeDir = join(dir, 'resume');
        await mkdir(resumeDir, { recursive: true });
        await writeFile(join(dir, 'seed.part'), payload.subarray(0, 12));
        await rename(join(dir, 'seed.part'), join(resumeDir, 'weights.bin.part'));
        const resumed = await downloadPinnedArtifact(artifact, { spec, destDir: resumeDir });
        expect((await readFile(resumed)).equals(payload)).toBe(true);
        expect(server.requests[server.requests.length - 1]?.headers.range).toBe('bytes=12-');

        // Rejects SHA-256 mismatch and leaves no final file or .part.
        const badDir = join(dir, 'bad');
        await expect(downloadPinnedArtifact({ ...artifact, sha256: '0'.repeat(64) }, { spec, destDir: badDir })).rejects.toThrow(/SHA-256 mismatch/);
        expect(existsSync(join(badDir, 'weights.bin'))).toBe(false);
        expect(existsSync(join(badDir, 'weights.bin.part'))).toBe(false);
      });
    } finally {
      await server.close();
    }
  });
});

describe('LocalRunnerSupervisor', () => {
  test('fetches pinned artifact through checksummed downloader before launching runner', async () => {
    const payload = Buffer.from('pinned-embeddinggemma-model-bytes-v2', 'utf8');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const server = await startFakeModelServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.end(payload);
    });
    try {
      await withTempDir('olympus-sup-dl-', async (dir) => {
        const modelsDir = join(dir, 'models');
        const recordFile = join(dir, 'helper-events.jsonl');
        const helperScript = await writeFakeEmbedHelperScript(dir, { fileName: 'dl-helper.mjs', recordFile });
        const downloadEvents: DownloadProgressEvent[] = [];
        const spec = makeLocalSpec({
          quirks: {
            runner: 'embed-stdio',
            download: { name: 'embed.litertlm', url: `${server.baseUrl}/embed.litertlm`, bytes: payload.length, sha256 },
          },
        });
        const sup = new LocalRunnerSupervisor({
          modelsDir,
          embedHelperCommand: [process.execPath, helperScript],
          getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
          onDownloadProgress: (e) => downloadEvents.push(e),
        });
        try {
          const out = await sup.withRunner(spec, undefined, async (handle) => {
            if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
            return handle.embed({ items: [{ id: 'e1', text: 'hello' }] });
          });
          expect(out.vectors).toHaveLength(1);
          expect(downloadEvents[downloadEvents.length - 1]?.status).toBe('verified');
          const expectedModelPath = join(modelsDir, 'embed.litertlm');
          expect(existsSync(expectedModelPath)).toBe(true);
          const events = (await readFile(recordFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { event: string; argv?: string[] });
          expect(events[0]?.argv).toContain('--model');
          expect(events[0]?.argv).toContain(expectedModelPath);
        } finally {
          await sup.stopAll();
        }
      });
    } finally {
      await server.close();
    }
  });

  test('embed stdio carries image_bytes over stdio to the helper', async () => {
    await withTempDir('olympus-img-bytes-', async (dir) => {
      const recordFile = join(dir, 'img-events.jsonl');
      const helperScript = await writeFakeEmbedHelperScript(dir, { fileName: 'img-helper.mjs', recordFile });
      const spec = makeLocalSpec();
      const sup = new LocalRunnerSupervisor({
        embedHelperCommand: [process.execPath, helperScript],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const imgBytes = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0x03, 0xff, 0xd9]);
        await sup.withRunner(spec, undefined, async (handle) => {
          if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
          await handle.embed({ items: [{ id: 'p1', text: 'sunset', image_bytes: imgBytes }] });
        });
        const lines = (await readFile(recordFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { event: string; req?: { items?: Array<{ image_bytes?: string }> } });
        const msg = lines.find((e) => e.event === 'message');
        expect(msg?.req?.items?.[0]?.image_bytes).toBe(Buffer.from(imgBytes).toString('base64'));
      } finally {
        await sup.stopAll();
      }
    });
  });

  test('abort sends cancel message to cancel-capable helper and kills+restarts helper without cancel support', async () => {
    await withTempDir('olympus-cancel-runner-', async (dir) => {
      const spec = makeLocalSpec();

      // Case 1: Helper supports cancel -> receives { cancel: id } and stays alive for next call.
      const cancelLog = join(dir, 'cancel-events.jsonl');
      const cancelHelper = await writeFakeEmbedHelperScript(dir, { fileName: 'cancel-helper.mjs', supportsCancel: true, delayMs: 500, recordFile: cancelLog });
      const cancelSup = new LocalRunnerSupervisor({
        embedHelperCommand: [process.execPath, cancelHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const ac = new AbortController();
        let caught: unknown;
        try {
          await cancelSup.withRunner(spec, undefined, async (handle) => {
            if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
            setTimeout(() => ac.abort(new Error('preempt')), 50);
            return handle.embed({ items: [{ id: 'slow', text: 'work' }] }, ac.signal);
          });
        } catch (err) { caught = err; }
        expect(isModelCallError(caught) && caught.kind === 'cancelled').toBe(true);
        let sawCancel = false;
        for (let attempt = 0; attempt < 25; attempt += 1) {
          const text = await readFile(cancelLog, 'utf8').catch(() => '');
          const events = text.trim() ? text.trim().split('\n').map((l) => JSON.parse(l) as { event: string; id?: number }) : [];
          if (events.some((e) => e.event === 'cancelled' && e.id === 1)) { sawCancel = true; break; }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(sawCancel).toBe(true);
        expect(cancelSup.isRunning(spec)).toBe(true);
      } finally {
        await cancelSup.stopAll();
      }

      // Case 2: Helper lacks cancel support -> abort kills child process, and next call restarts a fresh process.
      const noCancelLog = join(dir, 'nocancel-events.jsonl');
      const noCancelHelper = await writeFakeEmbedHelperScript(dir, { fileName: 'nocancel-helper.mjs', supportsCancel: false, delayMs: 250, recordFile: noCancelLog });
      const killSup = new LocalRunnerSupervisor({
        embedHelperCommand: [process.execPath, noCancelHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const ac = new AbortController();
        let caught: unknown;
        try {
          await killSup.withRunner(spec, undefined, async (handle) => {
            if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
            setTimeout(() => ac.abort(new Error('preempt')), 50);
            return handle.embed({ items: [{ id: 'slow', text: 'work' }] }, ac.signal);
          });
        } catch (err) { caught = err; }
        expect(isModelCallError(caught) && caught.kind === 'cancelled').toBe(true);
        for (let attempt = 0; attempt < 25 && killSup.isRunning(spec); attempt += 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(killSup.isRunning(spec)).toBe(false);

        // Next call automatically restarts a fresh helper process (new PID) and succeeds.
        const out = await killSup.withRunner(spec, undefined, async (handle) => {
          if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
          return handle.embed({ items: [{ id: 'after', text: 'fresh' }] });
        });
        expect(out.vectors).toHaveLength(1);
        const starts = (await readFile(noCancelLog, 'utf8')).trim().split('\n')
          .map((l) => JSON.parse(l) as { event: string; pid?: number })
          .filter((e) => e.event === 'start');
        expect(starts.length).toBe(2);
        expect(starts[0]?.pid).not.toBe(starts[1]?.pid);
      } finally {
        await killSup.stopAll();
      }
    });
  });

  test('checks free RAM before starting, shuts down when idle, supports M2 hook, and forwards liveness progress', async () => {
    await withTempDir('olympus-sup-', async (dir) => {
      const helperScript = await writeFakeEmbedHelperScript(dir);
      const spec = makeLocalSpec({ min_ram_gb: 4 });

      const lowRamSup = new LocalRunnerSupervisor({
        embedHelperCommand: [process.execPath, helperScript],
        getFreeRamBytes: () => 1 * 1024 * 1024 * 1024,
      });
      expect(lowRamSup.checkAvailability(spec).available).toBe(false);
      let caught: unknown;
      try { await lowRamSup.withRunner(spec, undefined, async () => 'ok'); } catch (err) { caught = err; }
      expect(isModelCallError(caught) && caught.kind === 'unavailable').toBe(true);
      expect(lowRamSup.isRunning(spec)).toBe(false);

      const sup = new LocalRunnerSupervisor({
        limits: { ...DEFAULT_LIMITS, LOCAL_MODEL_IDLE_SHUTDOWN_MS: 60 },
        embedHelperCommand: [process.execPath, helperScript],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      expect(sup.isRunning(spec)).toBe(false);
      const out = await sup.withRunner(spec, undefined, async (handle) => {
        if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
        return handle.embed({ items: [{ id: 'e1', text: 'hello world', task: 'document' }] });
      });
      expect(sup.isRunning(spec)).toBe(true);
      expect(out.vectors[0]?.dim).toBe(4);
      await new Promise((r) => setTimeout(r, 120));
      expect(sup.isRunning(spec)).toBe(false);

      sup.registerRunner('whisper', async () => ({ kind: 'whisper', stop: async () => undefined }));
      expect(sup.checkAvailability(makeLocalSpec({ short_name: 'local-whisper', quirks: { runner: 'whisper' } })).available).toBe(true);

      const progressHelper = await writeFakeEmbedHelperScript(dir, { emitProgress: true });
      const liveSup = new LocalRunnerSupervisor({
        embedHelperCommand: [process.execPath, progressHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      let progressEvents = 0;
      await liveSup.withRunner(spec, undefined, async (handle) => {
        if (handle.kind !== 'embed-stdio' || !('embed' in handle)) throw new Error('expected embed-stdio');
        await handle.embed({ items: [{ id: 'p1', text: 'hello' }] }, undefined, () => { progressEvents += 1; });
      });
      expect(progressEvents).toBeGreaterThanOrEqual(2);
      await liveSup.stopAll();
      await sup.stopAll();
    });
  });
});
