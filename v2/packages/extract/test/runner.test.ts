// Conformance and proof tests for ExtractRunner (L9, Plan 3.2, R37, P14, M0 test 1a).
// Runs under `bun test` via v2/testkit.ts.

import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { runExtractorConformance } from '@olympus/memory-core/conformance/extractor';
import { createExtractRunner } from '@olympus/extract';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  buildBwrapCommand,
  buildSystemdRunCommand,
  resolveFileSandbox,
  runSandboxedChild,
} from '../src/sandbox.ts';

const FIXTURES_MODULE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'readers.ts');
const PROGRESS_MODULE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'progress-reader.mjs',
);

runExtractorConformance(
  ({ limits }) => ({
    extractor: createExtractRunner({
      limits,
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
  }),
  'ExtractRunner',
);

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function writeSystemdShims(
  dir: string,
  stateFile: string,
  logFile: string,
  expectUserFlag: boolean,
): Promise<{ readonly systemdRun: string; readonly systemctl: string }> {
  const systemdRun = join(dir, 'fake-systemd-run');
  const systemctl = join(dir, 'fake-systemctl');
  const runScript = [
    `#!${process.execPath}`,
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    'const argv = process.argv.slice(2);',
    'const sep = argv.indexOf("--");',
    'const flags = argv.slice(0, sep);',
    'const cmd = argv[sep + 1];',
    'const cmdArgs = argv.slice(sep + 2);',
    'const unitIdx = flags.indexOf("--unit");',
    'const unit = unitIdx >= 0 ? flags[unitIdx + 1] : "";',
    'const ok = Boolean(unit) && flags.includes("PrivateNetwork=yes") &&',
    '  flags.includes("KillMode=control-group") &&',
    `  (${String(expectUserFlag)} ? flags[0] === "--user" : !flags.includes("--user"));`,
    'if (!ok || !cmd) process.exit(2);',
    'const escaped = spawn(cmd, cmdArgs, { detached: true, stdio: "ignore" });',
    `writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ unit, pid: escaped.pid }));`,
    'escaped.unref();',
    'setInterval(() => {}, 60000);',
  ].join('\n');
  const ctlScript = [
    `#!${process.execPath}`,
    "import { appendFileSync, readFileSync } from 'node:fs';",
    'const argv = process.argv.slice(2);',
    `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(argv) + "\\n");`,
    `const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));`,
    `const expected = [${expectUserFlag ? '"--user", ' : ''}`,
    '  "kill", "--signal=SIGKILL", "--kill-who=all", state.unit];',
    'if (JSON.stringify(argv) !== JSON.stringify(expected)) process.exit(3);',
    'try { process.kill(-state.pid, "SIGKILL"); } catch {',
    '  try { process.kill(state.pid, "SIGKILL"); } catch {}',
    '}',
    'process.exit(0);',
  ].join('\n');
  await writeFile(systemdRun, `${runScript}\n`, 'utf8');
  await writeFile(systemctl, `${ctlScript}\n`, 'utf8');
  await chmod(systemdRun, 0o755);
  await chmod(systemctl, 0o755);
  return { systemdRun, systemctl };
}

describe('ExtractRunner proofs (L9)', () => {
  test('good file extracts inside no-network child and routes by MIME type', async () => {
    await withTempDir('olympus-l9-good-', async (dir) => {
      const filePath = join(dir, 'note.txt');
      const content = 'Line one\nLine two from sandboxed child.';
      await writeFile(filePath, content, 'utf8');
      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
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
        readers: [
          {
            name: 'noisy-text',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'noisyReader',
          },
        ],
        limits: { ...DEFAULT_LIMITS, EXTRACT_CHILD_STALL_MS: 200 },
      });

      const res = await runner.extract({
        item_id: 'item-framed',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: Buffer.byteLength(expected),
      });
      expect(res.status).toBe('ready');
      if (res.status === 'ready') {
        expect(res.text).toBe(expected);
        expect(res.partial).toBe(false);
      }
    });
  });

  test('reports a partial read as partial with closed error code (P14)', async () => {
    await withTempDir('olympus-l9-partial-', async (dir) => {
      const filePath = join(dir, 'doc.txt');
      await writeFile(filePath, 'first line\nsecond unreadable line', 'utf8');
      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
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
        expect(['linux-bwrap', 'linux-systemd-run']).toContain(linuxProbe.backend);
      } else {
        expect(linuxProbe.reason).toMatch(/bwrap.*systemd-run/i);
      }

      const bwrapCmd = buildBwrapCommand('/usr/bin/ffmpeg', ['-version'], {
        inputPath: filePath,
        scratchDir: dir,
      });
      expect(bwrapCmd.backend).toBe('linux-bwrap');
      expect(bwrapCmd.args).toContain('--unshare-net');
      expect(bwrapCmd.args).toContain('--tmpfs');
      expect(bwrapCmd.args).toContain('--ro-bind');
      expect(bwrapCmd.args).toContain('--bind');

      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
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

  test('systemd-run production systemctl cleanup kills detached child on stall', async () => {
    for (const userMode of [false, true]) {
      await withTempDir('olympus-l9-systemd-', async (dir) => {
        const stateFile = join(dir, 'unit.json');
        const logFile = join(dir, 'systemctl.log');
        const binaries = await writeSystemdShims(dir, stateFile, logFile, userMode);

        const res = await runSandboxedChild({
          sandbox: {
            ok: true,
            backend: 'linux-systemd-run',
            wrap: (cmd, args, scope) =>
              buildSystemdRunCommand(cmd, args, userMode, scope, binaries),
          },
          scope: { scratchDir: dir },
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 60000)'],
          stallMs: 250,
          label: 'systemd-cleanup-proof',
        });

        expect(res.stalled).toBe(true);
        const state = JSON.parse(await readFile(stateFile, 'utf8')) as {
          unit: string;
          pid: number;
        };
        expect(state.pid).toBeGreaterThan(0);
        const invoked = JSON.parse((await readFile(logFile, 'utf8')).trim()) as string[];
        const expected = [
          ...(userMode ? ['--user'] : []),
          'kill',
          '--signal=SIGKILL',
          '--kill-who=all',
          state.unit,
        ];
        expect(invoked).toEqual(expected);
        await new Promise((r) => setTimeout(r, 80));
        expect(isProcessAlive(state.pid)).toBe(false);
      });
    }

    if (process.platform === 'linux') {
      const userCheck = spawnSync(
        'systemd-run',
        ['--user', '--pipe', '--wait', '--collect', '-p', 'PrivateNetwork=yes', '--', 'true'],
        { stdio: 'ignore' },
      );
      if (userCheck.status === 0) {
        await withTempDir('olympus-l9-systemd-live-', async (dir) => {
          const pidFile = join(dir, 'child.pid');
          const script = [
            "const fs = require('node:fs');",
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
            'setInterval(() => {}, 60000);',
          ].join('');
          const live = await runSandboxedChild({
            sandbox: {
              ok: true,
              backend: 'linux-systemd-run',
              wrap: (cmd, args, scope) => buildSystemdRunCommand(cmd, args, true, scope),
            },
            scope: { scratchDir: dir },
            command: process.execPath,
            args: ['-e', script],
            stallMs: 400,
            label: 'systemd-live-proof',
          });
          expect(live.stalled).toBe(true);
          await new Promise((r) => setTimeout(r, 150));
          const livePid = Number(await readFile(pidFile, 'utf8'));
          expect(isProcessAlive(livePid)).toBe(false);
        });
      }
    }
  });
});
