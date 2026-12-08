// Local runner tests: downloader, framed stdio helper, single-flight start, child tracking,
// cancel/restart, RAM check, idle shutdown, and llama-server health polling.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { DEFAULT_LIMITS, isModelCallError, type Limits, type ModelSpec } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  downloadPinnedArtifact,
  downloadPinnedRuntimeArtifact,
  extractPinnedRuntimeArtifact,
  loadModelsRegistry,
  LocalRunnerSupervisor,
  TRUST_LABELS,
  type DownloadProgressEvent,
} from '../src/index.ts';
import {
  extractEmbedHelperConfig,
  parseEmbedHelperConfig,
} from '../src/local-runner/embed-config.ts';
import { extractZipEntry } from '../src/local-runner/zip.ts';
import { startFakeModelServer } from './helpers.ts';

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

function pidsMatchingArg(marker: string): number[] {
  if (process.platform === 'linux') {
    const pids: number[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const args = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0');
        if (args.includes(marker)) pids.push(Number(entry));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ESRCH' && code !== 'EACCES') throw err;
      }
    }
    return pids;
  }
  const listing = execFileSync('ps', ['-axww', '-o', 'pid=', '-o', 'command='], {
    encoding: 'utf8',
  });
  return listing
    .split('\n')
    .filter((line) => line.includes(marker) && !line.includes('ps -axww'))
    .map((line) => Number(line.trimStart().split(/\s+/, 1)[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

interface FramedHelperOptions {
  readonly fileName?: string;
  readonly emitProgress?: boolean;
  readonly supportsCancel?: boolean;
  readonly delayMs?: number;
  readonly startupDelayMs?: number;
  readonly neverReady?: boolean;
  readonly noisy?: boolean;
  readonly recordFile?: string;
}

async function writeFramedEmbedHelper(
  dir: string,
  options: FramedHelperOptions = {},
): Promise<string> {
  const name = options.fileName ?? 'framed-embed-helper.mjs';
  const scriptPath = join(dir, name);
  const recordLine = options.recordFile
    ? `appendFileSync(${JSON.stringify(options.recordFile)}, JSON.stringify(ev) + '\\n');`
    : '';
  const script = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const record = (ev) => { ${recordLine} };
const line = (s) => process.stdout.write(s + '\\n');
const reply = (obj) => line('\\x1e' + JSON.stringify(obj));

record({ event: 'start', argv: process.argv.slice(2), pid: process.pid });

const sendReady = () => {
  if (${options.noisy ? 'true' : 'false'}) {
    line('native-gpu: probe complete');
    line(JSON.stringify({ fatal: 'unframed fatal must be ignored' }));
    line(JSON.stringify({ ready: true }));
    process.stdout.write('prefixed-log-without-newline\\x1e' + JSON.stringify({
      ready: true,
      device: 'cpu',
      vision: true,
      supports_cancel: ${options.supportsCancel ? 'true' : 'false'},
    }) + '\\n');
  } else {
    reply({
      ready: true,
      device: 'cpu',
      vision: true,
      supports_cancel: ${options.supportsCancel ? 'true' : 'false'},
    });
  }
};

if (${options.neverReady ? 'true' : 'false'}) {
  setInterval(() => {}, 10_000);
} else if (${options.startupDelayMs ?? 0} > 0) {
  setTimeout(sendReady, ${options.startupDelayMs ?? 0});
} else {
  sendReady();
}

const timers = new Map();
const rl = createInterface({ input: process.stdin });
rl.on('line', (raw) => {
  const req = JSON.parse(raw);
  record({ event: 'message', req });
  if (typeof req.cancel === 'number') {
    const t = timers.get(req.cancel);
    if (t) {
      clearTimeout(t);
      timers.delete(req.cancel);
    }
    record({ event: 'cancelled', id: req.cancel });
    return;
  }
  const finish = () => {
    timers.delete(req.id);
    if (${options.emitProgress ? 'true' : 'false'}) {
      reply({ id: req.id, progress: true });
    }
    const dim = 4;
    const arr = new Float32Array(req.items.length * dim);
    for (let i = 0; i < req.items.length; i += 1) {
      const base = i * dim;
      arr[base] = 0.5;
      arr[base + 1] = 0.25;
      arr[base + 2] = 0.125;
      arr[base + 3] = 0.75;
    }
    const b64 = Buffer.from(arr.buffer).toString('base64');
    if (${options.noisy ? 'true' : 'false'}) {
      line('stray diagnostic between replies');
      line(JSON.stringify({ id: req.id, error: 'unframed error must be ignored' }));
      line(JSON.stringify({ id: req.id, vectors: 'AAAAAA==', dimension: 1 }));
      line('\\x1e{malformed-json-ignored');
    }
    reply({ id: req.id, vectors: b64, dimension: dim });
  };
  const delay = ${options.delayMs ?? 0};
  if (delay > 0) {
    timers.set(req.id, setTimeout(finish, delay));
  } else {
    finish();
  }
});
`;
  await writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}

async function writeFakeLlamaServerBin(
  dir: string,
  options: { readonly fileName?: string; readonly exitCode?: number; readonly readyDelayMs?: number } = {},
): Promise<string> {
  const scriptPath = join(dir, `${options.fileName ?? 'fake-llama'}.mjs`);
  const binPath = join(dir, options.fileName ?? 'fake-llama');
  const script = `
import { createServer } from 'node:http';
const exitCode = ${options.exitCode === undefined ? 'null' : String(options.exitCode)};
if (exitCode !== null) {
  process.exit(exitCode);
}
const portIdx = process.argv.indexOf('--port');
const port = Number(process.argv[portIdx + 1]);
const delay = ${options.readyDelayMs ?? 0};
const start = () => {
  const srv = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  srv.listen(port, '127.0.0.1');
};
if (delay > 0) setTimeout(start, delay);
else start();
`;
  await writeFile(scriptPath, script, 'utf8');
  await writeFile(binPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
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
        const helperScript = await writeFramedEmbedHelper(dir, {
          fileName: 'dl-helper.mjs',
          recordFile,
        });
        const downloadEvents: DownloadProgressEvent[] = [];
        const spec = makeLocalSpec({
          quirks: {
            runner: 'embed-stdio',
            download: {
              name: 'embed.litertlm',
              url: `${server.baseUrl}/embed.litertlm`,
              bytes: payload.length,
              sha256,
            },
          },
        });
        const sup = new LocalRunnerSupervisor({
          limits: DEFAULT_LIMITS,
          modelsDir,
          embedHelperCommand: [process.execPath, helperScript],
          getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
          onDownloadProgress: (e) => downloadEvents.push(e),
        });
        try {
          const out = await sup.withRunner(spec, undefined, async (handle) => {
            if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
              throw new Error('expected embed-stdio');
            }
            return handle.embed({ items: [{ id: 'e1', text: 'hello' }] });
          });
          expect(out.vectors).toHaveLength(1);
          expect(downloadEvents[downloadEvents.length - 1]?.status).toBe('verified');
          const expectedModelPath = join(modelsDir, 'embed.litertlm');
          expect(existsSync(expectedModelPath)).toBe(true);
          const events = (await readFile(recordFile, 'utf8'))
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l) as { event: string; argv?: string[] });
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
      const helperScript = await writeFramedEmbedHelper(dir, {
        fileName: 'img-helper.mjs',
        recordFile,
      });
      const spec = makeLocalSpec();
      const sup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        embedHelperCommand: [process.execPath, helperScript],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const imgBytes = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0x03, 0xff, 0xd9]);
        await sup.withRunner(spec, undefined, async (handle) => {
          if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
            throw new Error('expected embed-stdio');
          }
          await handle.embed({ items: [{ id: 'p1', text: 'sunset', image_bytes: imgBytes }] });
        });
        const lines = (await readFile(recordFile, 'utf8'))
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { event: string; req?: { items?: Array<{ image_bytes?: string }> } });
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
      const cancelHelper = await writeFramedEmbedHelper(dir, {
        fileName: 'cancel-helper.mjs',
        supportsCancel: true,
        delayMs: 500,
        recordFile: cancelLog,
      });
      const cancelSup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        embedHelperCommand: [process.execPath, cancelHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const ac = new AbortController();
        let caught: unknown;
        try {
          await cancelSup.withRunner(spec, undefined, async (handle) => {
            if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
              throw new Error('expected embed-stdio');
            }
            setTimeout(() => ac.abort(new Error('preempt')), 50);
            return handle.embed({ items: [{ id: 'slow', text: 'work' }] }, ac.signal);
          });
        } catch (err) {
          caught = err;
        }
        expect(isModelCallError(caught) && caught.kind === 'cancelled').toBe(true);
        let sawCancel = false;
        for (let attempt = 0; attempt < 25; attempt += 1) {
          const text = await readFile(cancelLog, 'utf8').catch(() => '');
          const events = text.trim()
            ? text.trim().split('\n').map((l) => JSON.parse(l) as { event: string; id?: number })
            : [];
          if (events.some((e) => e.event === 'cancelled' && e.id === 1)) {
            sawCancel = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(sawCancel).toBe(true);
        expect(cancelSup.isRunning(spec)).toBe(true);
      } finally {
        await cancelSup.stopAll();
      }

      // Case 2: Helper lacks cancel support -> abort kills child, and next call restarts fresh.
      const noCancelLog = join(dir, 'nocancel-events.jsonl');
      const noCancelHelper = await writeFramedEmbedHelper(dir, {
        fileName: 'nocancel-helper.mjs',
        supportsCancel: false,
        delayMs: 250,
        recordFile: noCancelLog,
      });
      const killSup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        embedHelperCommand: [process.execPath, noCancelHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const ac = new AbortController();
        let caught: unknown;
        try {
          await killSup.withRunner(spec, undefined, async (handle) => {
            if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
              throw new Error('expected embed-stdio');
            }
            setTimeout(() => ac.abort(new Error('preempt')), 50);
            return handle.embed({ items: [{ id: 'slow', text: 'work' }] }, ac.signal);
          });
        } catch (err) {
          caught = err;
        }
        expect(isModelCallError(caught) && caught.kind === 'cancelled').toBe(true);
        for (let attempt = 0; attempt < 25 && killSup.isRunning(spec); attempt += 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(killSup.isRunning(spec)).toBe(false);

        const out = await killSup.withRunner(spec, undefined, async (handle) => {
          if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
            throw new Error('expected embed-stdio');
          }
          return handle.embed({ items: [{ id: 'after', text: 'fresh' }] });
        });
        expect(out.vectors).toHaveLength(1);
        expect(pidsMatchingArg(noCancelHelper).length).toBe(1);
        const starts = (await readFile(noCancelLog, 'utf8'))
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { event: string; pid?: number })
          .filter((e) => e.event === 'start');
        expect(starts.length).toBe(2);
        expect(starts[0]?.pid).not.toBe(starts[1]?.pid);
      } finally {
        await killSup.stopAll();
        expect(pidsMatchingArg(noCancelHelper).length).toBe(0);
      }
    });
  });

  test('checks free RAM before starting, shuts down and reaps OS child when idle, supports M2 hook, and forwards liveness progress', async () => {
    await withTempDir('olympus-sup-', async (dir) => {
      const helperScript = await writeFramedEmbedHelper(dir, { fileName: 'idle-helper.mjs' });
      const spec = makeLocalSpec({ min_ram_gb: 4 });

      const lowRamSup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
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
      expect(isModelCallError(caught) && caught.kind === 'unavailable').toBe(true);
      expect(lowRamSup.isRunning(spec)).toBe(false);

      const idleLimits: Limits = { ...DEFAULT_LIMITS, LOCAL_MODEL_IDLE_SHUTDOWN_MS: 60 };
      const sup = new LocalRunnerSupervisor({
        limits: idleLimits,
        embedHelperCommand: [process.execPath, helperScript],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      expect(sup.isRunning(spec)).toBe(false);
      const out = await sup.withRunner(spec, undefined, async (handle) => {
        if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
          throw new Error('expected embed-stdio');
        }
        return handle.embed({ items: [{ id: 'e1', text: 'hello world', task: 'document' }] });
      });
      expect(sup.isRunning(spec)).toBe(true);
      expect(pidsMatchingArg(helperScript).length).toBe(1);
      expect(out.vectors[0]?.dim).toBe(4);
      for (let i = 0; i < 30 && pidsMatchingArg(helperScript).length > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(sup.isRunning(spec)).toBe(false);
      expect(pidsMatchingArg(helperScript).length).toBe(0);

      sup.registerRunner('whisper', async () => ({ kind: 'whisper', stop: async () => undefined }));
      const whisperSpec = makeLocalSpec({ short_name: 'local-whisper', quirks: { runner: 'whisper' } });
      expect(sup.checkAvailability(whisperSpec).available).toBe(true);

      const progressHelper = await writeFramedEmbedHelper(dir, {
        fileName: 'progress-helper.mjs',
        emitProgress: true,
      });
      const liveSup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        embedHelperCommand: [process.execPath, progressHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      let progressEvents = 0;
      await liveSup.withRunner(spec, undefined, async (handle) => {
        if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
          throw new Error('expected embed-stdio');
        }
        await handle.embed({ items: [{ id: 'p1', text: 'hello' }] }, undefined, () => {
          progressEvents += 1;
        });
      });
      expect(progressEvents).toBeGreaterThanOrEqual(2);
      await liveSup.stopAll();
      await sup.stopAll();
    });
  });

  test('ignores unframed fatal/ready/error/reply lines and handles non-newline prefix before RS', async () => {
    await withTempDir('olympus-noisy-framed-', async (dir) => {
      const helper = await writeFramedEmbedHelper(dir, {
        fileName: 'noisy-framed-helper.mjs',
        noisy: true,
      });
      const spec = makeLocalSpec();
      const sup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        embedHelperCommand: [process.execPath, helper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const res = await sup.withRunner(spec, undefined, async (handle) => {
          if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
            throw new Error('expected embed-stdio');
          }
          return handle.embed({ items: [{ id: 'n1', text: 'clean' }] });
        });
        expect(res.vectors).toHaveLength(1);
        expect(res.vectors[0]?.dim).toBe(4);
        expect(res.vectors[0]?.vector[0]).toBe(0.5);
        expect(pidsMatchingArg(helper).length).toBe(1);
      } finally {
        await sup.stopAll();
        expect(pidsMatchingArg(helper).length).toBe(0);
      }
    });
  });

  test('aborting one concurrent starter does not kill shared startup; aborting all or calling stop reaps child', async () => {
    await withTempDir('olympus-start-race-', async (dir) => {
      const spec = makeLocalSpec();

      // 1. Two concurrent first callers; first aborts, second still completes on the one child.
      const slowStartHelper = await writeFramedEmbedHelper(dir, {
        fileName: 'slow-start-helper.mjs',
        startupDelayMs: 120,
      });
      const sup1 = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        embedHelperCommand: [process.execPath, slowStartHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const ac1 = new AbortController();
        setTimeout(() => ac1.abort(new Error('caller-1-cancelled')), 30);
        const p1 = sup1.withRunner(spec, ac1.signal, async () => 'caller1');
        const p2 = sup1.withRunner(spec, undefined, async (handle) => {
          if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
            throw new Error('expected embed-stdio');
          }
          return handle.embed({ items: [{ id: 'ok', text: 'hi' }] });
        });
        let err1: unknown;
        try {
          await p1;
        } catch (err) {
          err1 = err;
        }
        const out2 = await p2;
        expect(isModelCallError(err1) && err1.kind === 'cancelled').toBe(true);
        expect(out2.vectors).toHaveLength(1);
        expect(pidsMatchingArg(slowStartHelper).length).toBe(1);
      } finally {
        await sup1.stopAll();
        expect(pidsMatchingArg(slowStartHelper).length).toBe(0);
      }

      // 2. Single caller aborts on a hung helper -> child is tracked and reaped automatically.
      const hungHelper = await writeFramedEmbedHelper(dir, {
        fileName: 'hung-helper.mjs',
        neverReady: true,
      });
      const sup2 = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        embedHelperCommand: [process.execPath, hungHelper],
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const ac = new AbortController();
        setTimeout(() => ac.abort(new Error('abort-hung-start')), 40);
        let caught: unknown;
        try {
          await sup2.withRunner(spec, ac.signal, async () => 'never');
        } catch (err) {
          caught = err;
        }
        expect(isModelCallError(caught) && caught.kind === 'cancelled').toBe(true);
        await sup2.stopAll();
        expect(pidsMatchingArg(hungHelper).length).toBe(0);
      } finally {
        await sup2.stopAll();
        for (const pid of pidsMatchingArg(hungHelper)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }
    });
  });

  test('llama-server shares one OS process across concurrent first calls, respects limits, and stop reaps it', async () => {
    await withTempDir('olympus-llama-runner-', async (dir) => {
      const fakeBin = await writeFakeLlamaServerBin(dir, {
        fileName: 'fake-llama-ok',
        readyDelayMs: 40,
      });
      const modelFile = join(dir, 'dummy.gguf');
      await writeFile(modelFile, 'gguf');
      const spec = makeLocalSpec({
        short_name: 'local-llama-test',
        quirks: { runner: 'llama-server' },
      });
      const sup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        llamaServerBin: fakeBin,
        modelPathResolver: () => modelFile,
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        const results = await Promise.all(
          Array.from({ length: 10 }, () =>
            sup.withRunner(spec, undefined, async (handle) => {
              if (handle.kind !== 'llama-server' || !('baseUrl' in handle)) {
                throw new Error('expected llama-server');
              }
              return { baseUrl: handle.baseUrl, apiKey: handle.apiKey };
            }),
          ),
        );
        const uniqueUrls = new Set(results.map((r) => r.baseUrl));
        expect(uniqueUrls.size).toBe(1);
        expect(pidsMatchingArg(`${fakeBin}.mjs`).length).toBe(1);
        await sup.stop(spec);
        expect(pidsMatchingArg(`${fakeBin}.mjs`).length).toBe(0);
      } finally {
        await sup.stopAll();
      }

      // Immediate exit during startup fails fast with unavailable and leaves no process.
      const crashBin = await writeFakeLlamaServerBin(dir, {
        fileName: 'fake-llama-crash',
        exitCode: 1,
      });
      const crashSup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        llamaServerBin: crashBin,
        modelPathResolver: () => modelFile,
        getFreeRamBytes: () => 16 * 1024 * 1024 * 1024,
      });
      try {
        let caught: unknown;
        try {
          await crashSup.withRunner(spec, undefined, async () => 'never');
        } catch (err) {
          caught = err;
        }
        expect(isModelCallError(caught) && caught.kind === 'unavailable').toBe(true);
        expect(pidsMatchingArg(`${crashBin}.mjs`).length).toBe(0);
      } finally {
        await crashSup.stopAll();
      }
    });
  });
});

function buildTestZip(
  entries: ReadonlyArray<{ readonly name: string; readonly data: Buffer; readonly deflate?: boolean }>,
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
  test('extracts stored and deflated ZIP entries and downloads pinned runtime wheels', async () => {
    const dylibBytes = Buffer.from('synthetic-litert-native-library-bytes-0123456789'.repeat(8));
    const storedBytes = Buffer.from('stored-metadata-entry');
    const wheel = buildTestZip([
      { name: 'litert_lm/META', data: storedBytes, deflate: false },
      { name: 'litert_lm/liblitert-lm.dylib', data: dylibBytes, deflate: true },
    ]);
    expect(Buffer.from(extractZipEntry(wheel, 'litert_lm/META')!).equals(storedBytes)).toBe(true);
    expect(Buffer.from(extractZipEntry(wheel, 'litert_lm/liblitert-lm.dylib')!).equals(dylibBytes)).toBe(true);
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
      expect(rt?.archiveEntry).toContain('liblitert-lm.');
    }
    expect(typeof parseEmbedHelperConfig({ dimension: 768 })).toBe('string');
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
