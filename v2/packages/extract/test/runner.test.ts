// Conformance and proof tests for ExtractRunner (L9, Plan 3.2, R37, P14).
// Runs under both `bun test` and `node --test` via v2/testkit.ts.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runExtractorConformance } from '@olympus/memory-core/conformance/extractor';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { buildSystemdRunCommand, createExtractRunner, resolveNoNetworkSandbox, runSandboxedChild } from '../src/runner.ts';

const FIXTURES_MODULE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'readers.ts');
const PROGRESS_MODULE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'progress-reader.mjs');

runExtractorConformance(
  () => ({
    extractor: createExtractRunner({
      readers: [{ name: 'good-text', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'goodReader' }],
    }),
    sampleFilename: 'hello.txt',
    sampleMimeType: 'text/plain',
    sampleContent: 'Hello from sandboxed conformance child.',
  }),
  'ExtractRunner',
);

describe('ExtractRunner proofs (L9)', () => {
  test('good file extracts inside no-network child and routes by MIME type', async () => {
    await withTempDir('olympus-l9-good-', async (dir) => {
      const filePath = join(dir, 'note.txt');
      const content = 'Line one\nLine two from sandboxed child.';
      await writeFile(filePath, content, 'utf8');
      const runner = createExtractRunner({
        readers: [{ name: 'good-text', supportedMimeTypes: ['text/*'], modulePath: FIXTURES_MODULE, exportName: 'goodReader' }],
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
    });
  });

  test('reports a partial read as partial with reason (P14)', async () => {
    await withTempDir('olympus-l9-partial-', async (dir) => {
      const filePath = join(dir, 'doc.txt');
      await writeFile(filePath, 'first line\nsecond unreadable line', 'utf8');
      const runner = createExtractRunner({
        readers: [{ name: 'partial-reader', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'partialReader' }],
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
        expect(res.partial_reason).toContain('first line');
        expect(res.text).toBe('first line');
      }
    });
  });

  test('kills a silent hanging reader past EXTRACT_CHILD_STALL_MS without harming caller', async () => {
    await withTempDir('olympus-l9-hang-', async (dir) => {
      const filePath = join(dir, 'hang.txt');
      await writeFile(filePath, 'trigger hang', 'utf8');
      const runner = createExtractRunner({
        readers: [{ name: 'hang-reader', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'hangingReader' }],
        limits: { EXTRACT_CHILD_STALL_MS: 200 },
      });
      const res = await runner.extract({
        item_id: 'item-hang',
        file_path: filePath,
        mime_type: 'text/plain',
        size_bytes: 12,
      });
      expect(res.status).toBe('failed');
      if (res.status === 'failed') {
        expect(res.error).toMatch(/stalled/i);
        expect(res.retryable).toBe(true);
      }
    });
  });

  test('does not kill a reader that emits progress past EXTRACT_CHILD_STALL_MS (silence, never total time)', async () => {
    await withTempDir('olympus-l9-progress-', async (dir) => {
      // 10 ticks * 300ms = ~3000ms active work (2x the 1500ms stall window) with headroom for parallel child boot.
      const filePath = join(dir, 'prog.txt');
      await writeFile(filePath, '10,300', 'utf8');
      const runner = createExtractRunner({
        readers: [{ name: 'prog-reader', supportedMimeTypes: ['text/plain'], modulePath: PROGRESS_MODULE }],
        limits: { EXTRACT_CHILD_STALL_MS: 1500 },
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

  test('isolates throwing and crashing (SIGKILL) readers and continues serving good files', async () => {
    await withTempDir('olympus-l9-crash-', async (dir) => {
      const filePath = join(dir, 'bad.txt');
      await writeFile(filePath, 'payload', 'utf8');
      const runner = createExtractRunner({
        readers: [
          { name: 'thrower', supportedMimeTypes: ['application/x-throw'], modulePath: FIXTURES_MODULE, exportName: 'throwingReader' },
          { name: 'crasher', supportedMimeTypes: ['application/x-crash'], modulePath: FIXTURES_MODULE, exportName: 'crashingReader' },
          { name: 'good', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'goodReader' },
        ],
      });

      const thrown = await runner.extract({ item_id: 't1', file_path: filePath, mime_type: 'application/x-throw', size_bytes: 7 });
      expect(thrown.status).toBe('failed');
      if (thrown.status === 'failed') expect(thrown.error).toContain('deliberate reader throw');

      const crashed = await runner.extract({ item_id: 't2', file_path: filePath, mime_type: 'application/x-crash', size_bytes: 7 });
      expect(crashed.status).toBe('failed');
      if (crashed.status === 'failed') expect(crashed.retryable).toBe(true);

      const recovered = await runner.extract({ item_id: 't3', file_path: filePath, mime_type: 'text/plain', size_bytes: 7 });
      expect(recovered.status).toBe('ready');
      if (recovered.status === 'ready') expect(recovered.text).toBe('payload');
    });
  });

  test('denies all network access inside child against a live local HTTP/TCP server', async () => {
    await withTempDir('olympus-l9-net-', async (dir) => {
      let hits = 0;
      const server = createServer((_req, res) => { hits += 1; res.end('secret-server-ok'); });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      try {
        const filePath = join(dir, 'target.json');
        const body = JSON.stringify({ url: `http://127.0.0.1:${port}/probe`, port });
        await writeFile(filePath, body, 'utf8');
        const runner = createExtractRunner({
          readers: [{ name: 'net-reader', supportedMimeTypes: ['application/json'], modulePath: FIXTURES_MODULE, exportName: 'networkReader' }],
        });
        const res = await runner.extract({ item_id: 'item-net', file_path: filePath, mime_type: 'application/json', size_bytes: body.length });
        expect(hits).toBe(0);
        expect(res.status).toBe('failed');
        if (res.status === 'failed') expect(res.error).toMatch(/network denied/i);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  });

  test('refuses files over EXTRACT_MAX_FILE_BYTES by declared and actual disk size', async () => {
    await withTempDir('olympus-l9-big-', async (dir) => {
      const filePath = join(dir, 'big.txt');
      const data = 'x'.repeat(256);
      await writeFile(filePath, data, 'utf8');
      const runner = createExtractRunner({
        readers: [{ name: 'good', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'goodReader' }],
        limits: { EXTRACT_MAX_FILE_BYTES: 128 },
      });

      const byDeclared = await runner.extract({ item_id: 'big-1', file_path: filePath, mime_type: 'text/plain', size_bytes: 256 });
      expect(byDeclared.status).toBe('skipped');
      if (byDeclared.status === 'skipped') expect(byDeclared.reason).toContain('EXTRACT_MAX_FILE_BYTES');

      // Even if caller under-reports size_bytes, on-disk stat refuses it
      const byDisk = await runner.extract({ item_id: 'big-2', file_path: filePath, mime_type: 'text/plain', size_bytes: 10 });
      expect(byDisk.status).toBe('skipped');
      if (byDisk.status === 'skipped') expect(byDisk.reason).toContain('EXTRACT_MAX_FILE_BYTES');
    });
  });

  test('refuses cleanly with reason when no no-network sandbox is available', async () => {
    await withTempDir('olympus-l9-nosandbox-', async (dir) => {
      const filePath = join(dir, 'ok.txt');
      await writeFile(filePath, 'hello', 'utf8');
      const unsupported = resolveNoNetworkSandbox('win32');
      expect(unsupported.ok).toBe(false);
      if (!unsupported.ok) expect(unsupported.reason).toContain('win32');

      const linuxProbe = resolveNoNetworkSandbox('linux');
      if (linuxProbe.ok) expect(['linux-unshare', 'linux-systemd-run']).toContain(linuxProbe.backend);
      else expect(linuxProbe.reason).toMatch(/unshare.*systemd-run/i);

      const runner = createExtractRunner({
        readers: [{ name: 'good', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'goodReader' }],
        sandbox: () => ({ ok: false, reason: 'No sandbox available on test host' }),
      });
      const res = await runner.extract({ item_id: 'ns-1', file_path: filePath, mime_type: 'text/plain', size_bytes: 5 });
      expect(res.status).toBe('failed');
      if (res.status === 'failed') {
        expect(res.error).toContain('No sandbox available');
        expect(res.retryable).toBe(false);
      }
    });
  });

  test('aborts running extraction cleanly via AbortSignal', async () => {
    await withTempDir('olympus-l9-abort-', async (dir) => {
      const filePath = join(dir, 'hang.txt');
      await writeFile(filePath, 'x', 'utf8');
      const runner = createExtractRunner({
        readers: [{ name: 'hang', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'hangingReader' }],
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      const res = await runner.extract({ item_id: 'ab-1', file_path: filePath, mime_type: 'text/plain', size_bytes: 1, signal: ac.signal });
      expect(res.status).toBe('failed');
      if (res.status === 'failed') {
        expect(res.error).toMatch(/aborted/i);
        expect(res.retryable).toBe(true);
      }
    });
  });

  test('systemd-run command binds a named transient unit and stall-kill invokes unit cleanup on detached readers', async () => {
    const killed: { unit: string; userMode: boolean }[] = [];
    const sysCmd = buildSystemdRunCommand('/bin/echo', ['hi'], false, (unit, userMode) => { killed.push({ unit, userMode }); });
    const usrCmd = buildSystemdRunCommand('/bin/echo', ['hi'], true, (unit, userMode) => { killed.push({ unit, userMode }); });
    expect(sysCmd.command).toBe('systemd-run');
    expect(sysCmd.args).toContain('--unit');
    expect(sysCmd.args).toContain('PrivateNetwork=yes');
    expect(sysCmd.args).toContain('KillMode=control-group');
    expect(usrCmd.args[0]).toBe('--user');
    sysCmd.cleanup?.();
    usrCmd.cleanup?.();
    expect(killed.length).toBe(2);
    expect(killed[0]!.unit).not.toBe(killed[1]!.unit);
    expect(killed[0]!.userMode).toBe(false);
    expect(killed[1]!.userMode).toBe(true);

    // Prove runSandboxedChild calls SandboxCommand.cleanup on stall so a reader outside the wrapper's process group dies too
    await withTempDir('olympus-l9-systemd-kill-', async (dir) => {
      const pidFile = join(dir, 'escaped.pid');
      let escapedPid = 0;
      const escaped = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
      escapedPid = escaped.pid ?? 0;
      escaped.unref();
      expect(escapedPid).toBeGreaterThan(0);
      await writeFile(pidFile, String(escapedPid), 'utf8');

      let cleanupRan = false;
      const res = await runSandboxedChild({
        sandbox: {
          ok: true,
          backend: 'custom',
          wrap: (cmd, args) => ({
            command: cmd,
            args,
            backend: 'custom',
            cleanup: () => {
              cleanupRan = true;
              try { process.kill(escapedPid, 'SIGKILL'); } catch { /* already dead */ }
            },
          }),
        },
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 60000)'],
        stallMs: 250,
        label: 'escaped-unit-test',
      });
      expect(res.stalled).toBe(true);
      expect(cleanupRan).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      let alive = true;
      try { process.kill(Number(await readFile(pidFile, 'utf8')), 0); } catch { alive = false; }
      expect(alive).toBe(false);
    });
  });
});
