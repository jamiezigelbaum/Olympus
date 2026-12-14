// Conformance and proof tests for ExtractRunner (L9, Plan 3.2, R37, P14, M0 test 1a).
// Runs under `bun test` via v2/testkit.ts.

import { mkdirSync } from 'node:fs';
import { mkdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExtractRunner } from '@olympus/extract';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { runExtractorConformance } from '@olympus/memory-core/conformance/extractor';
import {
  afterAll,
  describe,
  expect,
  fail,
  makeTempDir,
  test,
  withTempDir,
} from '../../../testkit.ts';
import type { TempDirHandle } from '../../../testkit.ts';
import { buildBwrapCommand, buildChildView, resolveFileSandbox } from '../src/sandbox.ts';

const FIXTURES_MODULE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'readers.ts');
const PROGRESS_MODULE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'progress-reader.mjs',
);

const HOST_SEARCH_PATH = (process.env.PATH ?? '').split(':').filter((p) => p.startsWith('/'));

function makeScratchRoot(parent: string): string {
  const root = join(parent, 'extract-scratch');
  mkdirSync(root, { recursive: true });
  return root;
}

const conformanceDirs: TempDirHandle[] = [];
afterAll(async () => {
  await Promise.all(conformanceDirs.map((h) => h.cleanup()));
});

runExtractorConformance(async ({ limits }) => {
  const scratch = await makeTempDir('olympus-l9-conf-');
  conformanceDirs.push(scratch);
  return {
    extractor: createExtractRunner({
      limits,
      scratchRoot: makeScratchRoot(scratch.dir),
      searchPath: HOST_SEARCH_PATH,
      readers: [
        {
          name: 'good-text',
          supportedMimeTypes: ['text/plain'],
          modulePath: FIXTURES_MODULE,
          exportName: 'goodReader',
        },
      ],
    }),
    sampleFilename: 'hello.txt',
    sampleMimeType: 'text/plain',
    sampleContent: 'Hello from sandboxed conformance child.',
  };
}, 'ExtractRunner');

describe('ExtractRunner proofs (L9)', () => {
  test('good file extracts inside no-network child and routes by MIME type', async () => {
    await withTempDir('olympus-l9-good-', async (dir) => {
      const filePath = join(dir, 'note.txt');
      const content = 'Line one\nLine two from sandboxed child.';
      await writeFile(filePath, content, 'utf8');
      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'good-text',
            supportedMimeTypes: ['text/*'],
            modulePath: FIXTURES_MODULE,
            exportName: 'goodReader',
          },
        ],
      });

      const ok = await runner.extract({
        item_id: 'item-good',
        file_path: filePath,
        mime_type: 'text/plain; charset=utf-8',
        filename: 'note.txt',
        size_bytes: Buffer.byteLength(content),
      });
      expect(ok.status).toBe('ready');
      if (ok.status === 'ready') {
        expect(ok.text).toBe(content);
        expect(ok.partial).toBe(false);
        expect(ok.sections).toBeUndefined();
      }

      const unrouted = await runner.extract({
        item_id: 'item-unrouted',
        file_path: filePath,
        mime_type: 'application/x-unknown',
        size_bytes: Buffer.byteLength(content),
      });
      expect(unrouted.status).toBe('skipped');
      if (unrouted.status === 'skipped') {
        expect(unrouted.reason).toBe('unsupported_mime');
      }
    });
  });

  test('ignores stray and partial stdout lines before and between replies (M0 1a)', async () => {
    await withTempDir('olympus-l9-framed-', async (dir) => {
      const filePath = join(dir, 'framed.txt');
      const expected = 'Real framed reply payload.';
      await writeFile(filePath, expected, 'utf8');
      const runner = createExtractRunner({
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'noisy-text',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'noisyReader',
          },
        ],
        limits: DEFAULT_LIMITS,
      });

      const res = await runner.extract({
        item_id: 'item-framed',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: Buffer.byteLength(expected),
      });
      if (res.status !== 'ready') fail(`Expected framed reply, got ${JSON.stringify(res)}`);
      expect(res.text).toBe(expected);
      expect(res.partial).toBe(false);
    });
  });

  test('reports a partial read as partial with closed error code (P14)', async () => {
    await withTempDir('olympus-l9-partial-', async (dir) => {
      const filePath = join(dir, 'doc.txt');
      await writeFile(filePath, 'first line\nsecond unreadable line', 'utf8');
      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'partial-reader',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'partialReader',
          },
        ],
      });
      const res = await runner.extract({
        item_id: 'item-partial',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 33,
      });
      expect(res.status).toBe('ready');
      if (res.status === 'ready') {
        expect(res.partial).toBe(true);
        expect(res.partial_reason).toBe('partial_read');
        expect(res.text).toBe('first line');
      }
    });
  });

  test('kills a silent hanging reader past EXTRACT_CHILD_STALL_MS', async () => {
    await withTempDir('olympus-l9-hang-', async (dir) => {
      const filePath = join(dir, 'hang.txt');
      await writeFile(filePath, 'trigger hang', 'utf8');
      const runner = createExtractRunner({
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'hang-reader',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'hangingReader',
          },
        ],
        limits: { ...DEFAULT_LIMITS, EXTRACT_CHILD_STALL_MS: 200 },
      });
      const res = await runner.extract({
        item_id: 'item-hang',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 12,
      });
      expect(res.status).toBe('failed');
      if (res.status === 'failed') {
        expect(res.error).toBe('child_stalled');
        expect(res.retryable).toBe(true);
      }
    });
  });

  test('does not kill a reader emitting progress past EXTRACT_CHILD_STALL_MS', async () => {
    await withTempDir('olympus-l9-progress-', async (dir) => {
      const filePath = join(dir, 'prog.txt');
      await writeFile(filePath, '10,300', 'utf8');
      const runner = createExtractRunner({
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'prog-reader',
            supportedMimeTypes: ['text/plain'],
            modulePath: PROGRESS_MODULE,
          },
        ],
        limits: { ...DEFAULT_LIMITS, EXTRACT_CHILD_STALL_MS: 1500 },
      });
      const res = await runner.extract({
        item_id: 'item-prog',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 6,
      });
      expect(res.status).toBe('ready');
      if (res.status === 'ready') {
        expect(res.text).toBe('progress-ok:10');
        expect(res.partial).toBe(false);
      }
    });
  });

  test('isolates throwing and crashing readers with closed error codes and recovers', async () => {
    await withTempDir('olympus-l9-crash-', async (dir) => {
      const filePath = join(dir, 'bad.txt');
      await writeFile(filePath, 'payload', 'utf8');
      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'thrower',
            supportedMimeTypes: ['application/x-throw'],
            modulePath: FIXTURES_MODULE,
            exportName: 'throwingReader',
          },
          {
            name: 'crasher',
            supportedMimeTypes: ['application/x-crash'],
            modulePath: FIXTURES_MODULE,
            exportName: 'crashingReader',
          },
          {
            name: 'good',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'goodReader',
          },
        ],
      });

      const thrown = await runner.extract({
        item_id: 't1',
        file_path: filePath,
        mime_type: 'application/x-throw',
        size_bytes: 7,
      });
      expect(thrown.status).toBe('failed');
      if (thrown.status === 'failed') {
        expect(thrown.error).toBe('child_failed');
        expect(thrown.error).not.toContain('deliberate');
      }

      const crashed = await runner.extract({
        item_id: 't2',
        file_path: filePath,
        mime_type: 'application/x-crash',
        size_bytes: 7,
      });
      expect(crashed.status).toBe('failed');
      if (crashed.status === 'failed') {
        expect(crashed.error).toBe('child_failed');
        expect(crashed.retryable).toBe(true);
      }

      const recovered = await runner.extract({
        item_id: 't3',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 7,
      });
      expect(recovered.status).toBe('ready');
      if (recovered.status === 'ready') {
        expect(recovered.text).toBe('payload');
      }
    });
  });

  test('denies all network access inside child against a live local HTTP/TCP server', async () => {
    await withTempDir('olympus-l9-net-', async (dir) => {
      let hits = 0;
      const server = createServer((_req, res) => {
        hits += 1;
        res.end('secret-server-ok');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      try {
        const filePath = join(dir, 'target.json');
        const body = JSON.stringify({ url: `http://127.0.0.1:${port}/probe`, port });
        await writeFile(filePath, body, 'utf8');
        const runner = createExtractRunner({
          limits: DEFAULT_LIMITS,
          scratchRoot: makeScratchRoot(dir),
          searchPath: HOST_SEARCH_PATH,
          readers: [
            {
              name: 'net-reader',
              supportedMimeTypes: ['application/json'],
              modulePath: FIXTURES_MODULE,
              exportName: 'networkReader',
            },
          ],
        });
        const res = await runner.extract({
          item_id: 'item-net',
          file_path: filePath,
          mime_type: 'application/json',
          size_bytes: body.length,
        });
        expect(hits).toBe(0);
        expect(res.status).toBe('failed');
        if (res.status === 'failed') {
          expect(res.error).toBe('child_failed');
        }
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  });

  test('refuses files over EXTRACT_MAX_FILE_BYTES by declared and actual disk size', async () => {
    await withTempDir('olympus-l9-big-', async (dir) => {
      const filePath = join(dir, 'big.txt');
      const data = 'a'.repeat(256);
      await writeFile(filePath, data, 'utf8');
      const runner = createExtractRunner({
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'good',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'goodReader',
          },
        ],
        limits: { ...DEFAULT_LIMITS, EXTRACT_MAX_FILE_BYTES: 128 },
      });

      const byDeclared = await runner.extract({
        item_id: 'big-1',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 256,
      });
      expect(byDeclared.status).toBe('skipped');
      if (byDeclared.status === 'skipped') {
        expect(byDeclared.reason).toBe('file_too_large');
      }

      const byDisk = await runner.extract({
        item_id: 'big-2',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 10,
      });
      expect(byDisk.status).toBe('skipped');
      if (byDisk.status === 'skipped') {
        expect(byDisk.reason).toBe('file_too_large');
      }
    });
  });

  test('refuses escaping symlink outside allowedRoot before reading target', async () => {
    await withTempDir('olympus-l9-root-', async (dir) => {
      await withTempDir('olympus-l9-out-', async (outsideDir) => {
        const root = join(dir, 'allowed');
        const outside = join(outsideDir, 'secret.txt');
        await mkdir(root);
        await writeFile(outside, 'outside-content', 'utf8');
        const linkPath = join(root, 'escape.txt');
        await symlink(outside, linkPath);
        await utimes(outside, new Date(0), new Date());
        const unread = (await stat(outside)).atimeMs;

        const runner = createExtractRunner({
          limits: DEFAULT_LIMITS,
          allowedRoot: root,
          scratchRoot: makeScratchRoot(dir),
          searchPath: HOST_SEARCH_PATH,
          readers: [
            {
              name: 'good',
              supportedMimeTypes: ['text/plain'],
              modulePath: FIXTURES_MODULE,
              exportName: 'goodReader',
            },
          ],
        });
        const res = await runner.extract({
          item_id: 'esc-1',
          file_path: linkPath,
          mime_type: 'text/plain',
          size_bytes: 15,
        });
        const after = (await stat(outside)).atimeMs;
        expect(after).toBe(unread);
        expect(res.status).toBe('failed');
        if (res.status === 'failed') {
          expect(res.error).toBe('path_outside_root');
        }
      });
    });
  });

  test('refuses cleanly with closed code when no no-network sandbox is available', async () => {
    await withTempDir('olympus-l9-nosandbox-', async (dir) => {
      const filePath = join(dir, 'ok.txt');
      await writeFile(filePath, 'hello', 'utf8');
      const unsupported = resolveFileSandbox('win32');
      expect(unsupported.ok).toBe(false);
      if (!unsupported.ok) {
        expect(unsupported.reason).toContain('win32');
      }

      const linuxProbe = resolveFileSandbox('linux');
      if (linuxProbe.ok) {
        expect(linuxProbe.backend).toBe('linux-bwrap');
      } else {
        expect(linuxProbe.reason).toMatch(/bubblewrap|bwrap/i);
      }

      const view = buildChildView('linux', '/usr/bin/ffmpeg', {
        inputPath: filePath,
        scratchDir: dir,
      });
      const bwrapCmd = buildBwrapCommand(view, ['-version'], '/usr/bin/bwrap');
      expect(bwrapCmd.backend).toBe('linux-bwrap');
      expect(bwrapCmd.args).toContain('--unshare-all');
      expect(bwrapCmd.args).toContain('--tmpfs');
      expect(bwrapCmd.args).toContain('--clearenv');
      expect(bwrapCmd.args).toContain('--ro-bind');
      expect(bwrapCmd.args).toContain('--bind');

      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'good',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'goodReader',
          },
        ],
        sandbox: () => ({ ok: false, reason: 'No sandbox available on test host' }),
      });
      const res = await runner.extract({
        item_id: 'ns-1',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 5,
      });
      expect(res.status).toBe('failed');
      if (res.status === 'failed') {
        expect(res.error).toBe('sandbox_unavailable');
        expect(res.retryable).toBe(false);
      }
    });
  });

  test('aborts running extraction cleanly via AbortSignal', async () => {
    await withTempDir('olympus-l9-abort-', async (dir) => {
      const filePath = join(dir, 'hang.txt');
      await writeFile(filePath, 'a', 'utf8');
      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: HOST_SEARCH_PATH,
        readers: [
          {
            name: 'hang',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'hangingReader',
          },
        ],
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      const res = await runner.extract({
        item_id: 'ab-1',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 1,
        signal: ac.signal,
      });
      expect(res.status).toBe('failed');
      if (res.status === 'failed') {
        expect(res.error).toBe('aborted');
        expect(res.retryable).toBe(true);
      }
    });
  });
});
