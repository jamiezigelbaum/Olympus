// L5b tests: CLI SurfaceClient conformance, R36 single wait, Amendment 22 defaults,
// CLI Secure withholding, Amendment 8 & 9, engine down.
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import { runSurfaceClientConformance } from '../../memory-core/conformance/surface-client.ts';
import { ENGINE_V1_ROUTES } from '../src/engine/api-types.ts';
import { resolveInstall, surfaceTokenPath } from '../src/install-defaults.ts';
import { ENGINE_DOWN_MESSAGE } from '../src/surfaces/mcp/client.ts';
import {
  CLI_SECURE_NOTICE,
  createCliSurfaceClient,
  runCli,
  runCliSetup,
  type CliSetupProvisioner,
} from '../src/surfaces/cli/index.ts';
import {
  SECURE_CANARY,
  startFakeEngine,
  type FakeEngineHandle,
  type FakeTokenInfo,
} from './surface-fake-engine.ts';

let sharedEngine: FakeEngineHandle;

beforeAll(async () => {
  sharedEngine = await startFakeEngine();
});

afterAll(async () => {
  await sharedEngine.close();
});

runSurfaceClientConformance(
  () => createCliSurfaceClient({ baseUrl: sharedEngine.url, token: 'oly_test_cli_token' }),
  'L5b CLI SurfaceClient',
);

test('must-hold: spawned CLI withholds Secure text in plain and JSON output', async () => {
  await withTempDir('olympus-cli-secure-', async (dir) => {
    const token = 'oly_test_cli_token';
    const tokenPath = surfaceTokenPath(dir, 'cli');
    await mkdir(join(dir, 'tokens'));
    await writeFile(tokenPath, token);
    const engine = await startFakeEngine({
      tokens: { [token]: { surface: 'cli' } },
      includeSecure: true,
      unsafeLeakSecureToCli: true,
    });
    try {
      const entry = fileURLToPath(new URL('../src/surfaces/cli/main.ts', import.meta.url));
      const run = promisify(execFile);
      const commands = [
        ['read', 'item-sec-1'],
        ['search', 'quarterly'],
        ['list'],
        ['answer', 'What is the quarterly plan?'],
      ];
      const problems: string[] = [];
      for (const command of commands) {
        for (const format of ['plain', 'json']) {
          const flags = format === 'json' ? ['--json'] : [];
          const { stdout, stderr } = await run(process.execPath, [entry, ...command, ...flags], {
            cwd: dir,
            env: { HOME: dir, OLYMPUS_DATA_DIR: dir, OLYMPUS_PORT: String(engine.port) },
          });
          if (format === 'json') {
            JSON.parse(stdout);
          }
          const label = `${command[0]} (${format})`;
          if (stdout.includes(SECURE_CANARY) || stderr.includes(SECURE_CANARY)) {
            problems.push(`${label}: printed Secure text`);
          }
          if (
            !stdout.includes(
              'Secure, needs your approval. Approval from the command line arrives with the dashboard.',
            )
          ) {
            problems.push(`${label}: missing Secure approval message`);
          }
        }
      }
      expect(problems).toEqual([]);
    } finally {
      await engine.close();
    }
  });
});

async function pickFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolveReady, rejectReady) => {
    srv.once('error', rejectReady);
    srv.listen(0, '127.0.0.1', () => resolveReady());
  });
  const addr = srv.address();
  await new Promise<void>((resolveClose, rejectClose) => {
    srv.close((err) => (err ? rejectClose(err) : resolveClose()));
  });
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to pick loopback port');
  }
  return addr.port;
}

describe('L5b command line (`olympus`)', () => {
  test('R36: single wait budget returns running + call_id after ONE HTTP request and resumes with --call-id', async () => {
    const engine = await startFakeEngine({
      asyncOnceRoutes: [ENGINE_V1_ROUTES.manage, ENGINE_V1_ROUTES.verbAnswer],
    });
    try {
      const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });

      const firstDoc = await runCli(['doctor', '--fix', '--json'], { client });
      expect(firstDoc.exitCode).toBe(0);
      expect(engine.requests).toHaveLength(1);
      const docRunning = JSON.parse(firstDoc.stdout) as { status: string; call_id: string };
      expect(docRunning.status).toBe('running');

      const secondDoc = await runCli(['doctor', '--fix', '--call-id', docRunning.call_id], {
        client,
      });
      expect(secondDoc.exitCode).toBe(0);
      expect(engine.requests).toHaveLength(2);
      expect(secondDoc.stdout).toContain('Doctor passed: all checks ok.');
      expect(secondDoc.stdout).toContain('[ok] engine: Engine up');
      expect(secondDoc.stdout).toContain('MacBook (localhost)');

      const firstAns = await runCli(['answer', 'Status?'], { client });
      expect(firstAns.exitCode).toBe(0);
      expect(engine.requests).toHaveLength(3);
      expect(firstAns.stdout).toContain('Still running (call_id:');
      const cidMatch = /call_id: ([^)\s]+)/.exec(firstAns.stdout);
      expect(cidMatch).not.toBeNull();

      const secondAns = await runCli(['answer', 'Status?', '--call-id', cidMatch![1]!], { client });
      expect(secondAns.exitCode).toBe(0);
      expect(engine.requests).toHaveLength(4);
      expect(secondAns.stdout).toContain('Safe synthesized answer.');
    } finally {
      await engine.close();
    }
  });

  test('status and four verbs forward all shared filters (Amendment 4 & from_me) in plain and --json modes', async () => {
    const engine = await startFakeEngine();
    try {
      const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });

      const statusPlain = await runCli(['status'], { client });
      expect(statusPlain.exitCode).toBe(0);
      expect(statusPlain.stdout).toContain('All sources healthy');
      expect(statusPlain.stdout).toContain('Synthetic Mail');

      const statusJson = await runCli(['status', '--json'], { client });
      expect(statusJson.exitCode).toBe(0);
      expect((JSON.parse(statusJson.stdout) as { summary_line: string }).summary_line).toBe(
        'All sources healthy',
      );

      const listRes = await runCli(
        [
          'list',
          '--source',
          'synth_mail',
          '--source',
          'synth_docs',
          '--account-id',
          'acc-1',
          '--folder',
          'Inbox',
          '--person',
          'Alice',
          '--author',
          'Alice',
          '--no-from-me',
          '--parent-item-id',
          'item-root',
          '--has-attachment',
          '--media-kind',
          'email',
          '--date-field',
          'authored_at',
          '--after',
          '2026-01-01T00:00:00Z',
          '--before',
          '1800000000000',
          '--kind',
          'items',
          '--sort',
          'newest_authored',
          '--limit',
          '10',
        ],
        { client },
      );
      expect(listRes.exitCode).toBe(0);
      expect(listRes.stdout).toContain('Public Note');
      const listInput = (engine.requests.at(-1)!.body as { input: Record<string, unknown> }).input;
      expect(listInput.source).toEqual(['synth_mail', 'synth_docs']);
      expect(listInput.from_me).toBe(false);
      expect(listInput.parent_item_id).toBe('item-root');
      expect(listInput.has_attachment).toBe(true);
      expect(listInput.after).toBe(Date.parse('2026-01-01T00:00:00Z'));
      expect(listInput.before).toBe(1_800_000_000_000);

      const readRes = await runCli(
        ['read', 'item-priv-1', '--span', 'item-priv-1:0:20:section', '--order', 'oldest_first'],
        { client },
      );
      expect(readRes.exitCode).toBe(0);
      expect(readRes.stdout).toContain('Exact private body text.');
      const readInput = (engine.requests.at(-1)!.body as { input: Record<string, unknown> }).input;
      expect(readInput.span).toEqual({
        item_id: 'item-priv-1',
        start_char: 0,
        end_char: 20,
        widen: 'section',
      });

      const searchRes = await runCli(
        ['search', 'roadmap', '--folder', 'Inbox', '--sort', 'newest', '--json'],
        { client },
      );
      expect(searchRes.exitCode).toBe(0);
      expect((JSON.parse(searchRes.stdout) as { hits: unknown[] }).hits).toHaveLength(1);

      const ansRes = await runCli(
        ['answer', 'What', 'is', 'the', 'status?', '--deep-read', '--conversation-id', 'conv-1'],
        { client },
      );
      expect(ansRes.exitCode).toBe(0);
      expect(ansRes.stdout).toContain('Safe synthesized answer.');
    } finally {
      await engine.close();
    }
  });

  test('CLI rejects arbitrary --token-path bearer files (must use only its own registered CLI bearer)', async () => {
    await withTempDir('olympus-cli-no-token-path-', async (dir) => {
      const otherToken = join(dir, 'mcp.token');
      await writeFile(otherToken, 'oly_test_mcp_token\n', 'utf8');

      const res1 = await runCli([
        'status',
        '--port',
        String(sharedEngine.port),
        '--token-path',
        otherToken,
      ]);
      expect(res1.exitCode).toBe(2);
      expect(res1.stderr).toContain('Unknown option: --token-path');

      const res2 = await runCli([
        'status',
        '--port',
        String(sharedEngine.port),
        `--token-path=${otherToken}`,
      ]);
      expect(res2.exitCode).toBe(2);
      expect(res2.stderr).toContain('Unknown option: --token-path');
    });
  });

  test('engine gate enforces CLI Milestone 1 Secure withholding (plain + --json)', async () => {
    const scenarios: Array<{ readMode: 'normal' | 'messages'; mode: 'send_it' | 'ask_me_first' }> =
      [
        { readMode: 'normal', mode: 'send_it' },
        { readMode: 'messages', mode: 'send_it' },
        { readMode: 'normal', mode: 'ask_me_first' },
      ];
    for (const { readMode, mode } of scenarios) {
      const engine = await startFakeEngine({ includeSecure: true, mode, readMode });
      try {
        const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });
        const plainCommands: string[][] = [
          ['list'],
          ['read', 'item-sec-1'],
          ['search', 'quarterly'],
          ['answer', 'Tell me the quarterly plan'],
        ];
        for (const argv of plainCommands) {
          const res = await runCli(argv, { client });
          expect(res.exitCode).toBe(0);
          expect(res.stdout).not.toContain(SECURE_CANARY);
          expect(res.stderr).not.toContain(SECURE_CANARY);
          expect(res.stdout).toContain(CLI_SECURE_NOTICE);
        }
        const jsonCommands: string[][] = [
          ['list', '--json'],
          ['read', 'item-sec-1', '--json'],
          ['search', 'quarterly', '--json'],
          ['answer', 'Tell me the quarterly plan', '--json'],
        ];
        for (const argv of jsonCommands) {
          const res = await runCli(argv, { client });
          expect(res.exitCode).toBe(0);
          expect(res.stdout).not.toContain(SECURE_CANARY);
          expect(res.stderr).not.toContain(SECURE_CANARY);
        }
        expect(engine.requests.some((r) => r.path.startsWith('/v1/unlock'))).toBe(false);
      } finally {
        await engine.close();
      }
    }
  });

  test('Amendment 9: withheld search hit shows Secure approval message (never nothing found) and renders item candidates', async () => {
    const engine = await startFakeEngine({ withheldSearchHit: true, itemCandidate: true });
    try {
      const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });
      const plain = await runCli(['search', 'quarterly'], { client });
      expect(plain.exitCode).toBe(0);
      expect(plain.stdout).toContain('Secure, needs your approval');
      expect(plain.stdout).toContain('[item] item-cand-1 | Q3 Roadmap');

      const asJson = await runCli(['search', 'quarterly', '--json'], { client });
      expect(asJson.exitCode).toBe(0);
      const parsed = JSON.parse(asJson.stdout) as {
        hits: Array<{ content_withheld?: boolean }>;
        candidates?: Array<{ kind: string }>;
      };
      expect(parsed.hits[0]!.content_withheld).toBe(true);
      expect(parsed.candidates?.[0]?.kind).toBe('item');
    } finally {
      await engine.close();
    }
  });

  test('engine down (503, closed TCP port, and fresh install with missing bearer) prints shared ENGINE_DOWN_MESSAGE', async () => {
    const engine = await startFakeEngine({ return503: true });
    try {
      const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });
      const plain = await runCli(['status'], { client });
      expect(plain.exitCode).toBe(1);
      expect(plain.stderr.trim()).toBe(ENGINE_DOWN_MESSAGE);

      const asJson = await runCli(['list', '--json'], { client });
      expect(asJson.exitCode).toBe(1);
      expect(JSON.parse(asJson.stdout)).toEqual({ ok: false, error: ENGINE_DOWN_MESSAGE });
    } finally {
      await engine.close();
    }

    const deadPort = engine.port;
    const deadClient = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });
    const deadPlain = await runCli(['doctor'], { client: deadClient });
    expect(deadPlain.exitCode).toBe(1);
    expect(deadPlain.stderr.trim()).toBe(ENGINE_DOWN_MESSAGE);

    // Fresh install with no token file AND engine down reports ENGINE_DOWN_MESSAGE (not missing bearer).
    await withTempDir('olympus-cli-fresh-down-', async (emptyDir) => {
      const freshDown = await runCli([
        'status',
        '--data-dir',
        emptyDir,
        '--port',
        String(deadPort),
      ]);
      expect(freshDown.exitCode).toBe(1);
      expect(freshDown.stderr.trim()).toBe(ENGINE_DOWN_MESSAGE);

      // When engine IS up with no token file, reports missing bearer.
      const freshUp = await runCli([
        'status',
        '--data-dir',
        emptyDir,
        '--port',
        String(sharedEngine.port),
      ]);
      expect(freshUp.exitCode).toBe(1);
      expect(freshUp.stderr.trim()).toContain('No bearer token found for cli');
    });
  });

  test('setup repeat run changes nothing, failed auth leaves created paths for retry, and unreachable engine stops before issuing a token', async () => {
    await withTempDir('olympus-cli-setup-idempotent-', async (dir) => {
      const tokens: Record<string, FakeTokenInfo> = {};
      const engine = await startFakeEngine({ tokens });
      try {
        const dataDir = join(dir, 'data');
        const servicePath = join(dir, 'service', 'engine');
        const flags = ['--data-dir', dataDir, '--port', String(engine.port)];
        let issuedCount = 0;
        let lastToken = '';
        const provisioner: CliSetupProvisioner = {
          homeDir: dir,
          renderServiceFile: () => ({ path: servicePath, content: 'service-unit\n' }),
          startEngine: async () => {},
          issueCliToken: async () => {
            issuedCount += 1;
            lastToken = `oly_cli_tok_${issuedCount}`;
            return { token: lastToken };
          },
        };

        // First attempt returns an unregistered token: status fails, setup leaves created paths in place and reports them.
        const rejected = await runCli(['setup', ...flags], { setupProvisioner: provisioner });
        expect(rejected.exitCode).toBe(1);
        const tokenPath = surfaceTokenPath(dataDir, 'cli');
        expect(await readFile(servicePath, 'utf8')).toBe('service-unit\n');
        expect(await readFile(tokenPath, 'utf8')).toBe(`${lastToken}\n`);
        expect(rejected.stderr).toContain(servicePath);
        expect(rejected.stderr).toContain(tokenPath);
        expect(rejected.stderr).toMatch(/left in place/i);
        expect(rejected.stderr).toMatch(/second run/i);

        // Once the cause is cleared, a second run succeeds without changing what the first run made.
        const serviceStatBefore = await stat(servicePath);
        const tokenBefore = await readFile(tokenPath, 'utf8');
        tokens[lastToken] = { surface: 'cli' };
        const retried = await runCli(['setup', ...flags, '--json'], {
          setupProvisioner: provisioner,
        });
        expect(retried.exitCode).toBe(0);
        expect((JSON.parse(retried.stdout) as { token_created: boolean }).token_created).toBe(
          false,
        );
        expect(issuedCount).toBe(1);
        expect((await stat(servicePath)).mtimeMs).toBe(serviceStatBefore.mtimeMs);
        expect(await readFile(tokenPath, 'utf8')).toBe(tokenBefore);

        // Repeat run changes nothing.
        const second = await runCli(['setup', ...flags, '--json'], {
          setupProvisioner: provisioner,
        });
        expect(second.exitCode).toBe(0);
        expect((JSON.parse(second.stdout) as { token_created: boolean }).token_created).toBe(false);
        expect(issuedCount).toBe(1);
        expect((await stat(servicePath)).mtimeMs).toBe(serviceStatBefore.mtimeMs);
        expect(await readFile(tokenPath, 'utf8')).toBe(tokenBefore);

        // Unreachable engine fails before creating new data dir or issuing a token.
        const closedPort = await pickFreePort();
        const unreachable = await runCli(
          ['setup', '--data-dir', join(dir, 'down-data'), '--port', String(closedPort)],
          { setupProvisioner: provisioner },
        );
        expect(unreachable.exitCode).toBe(1);
        expect(unreachable.stderr.trim()).toBe(ENGINE_DOWN_MESSAGE);
        expect(issuedCount).toBe(1);
      } finally {
        await engine.close();
      }
    });
  });

  test('setup failure reports closed created shape in --json', async () => {
    await withTempDir('olympus-cli-setup-json-err-', async (dir) => {
      const dataDir = join(dir, 'data');
      const serviceDir = join(dir, 'service');
      const servicePath = join(serviceDir, 'engine');
      const provisioner: CliSetupProvisioner = {
        homeDir: dir,
        renderServiceFile: () => ({ path: servicePath, content: 'service-unit\n' }),
        startEngine: async () => {
          throw new Error('Synthetic start failure');
        },
        issueCliToken: async () => ({ token: 'oly_unused' }),
      };

      const res = await runCli(['setup', '--data-dir', dataDir, '--port', '41234', '--json'], {
        setupProvisioner: provisioner,
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toBe('');
      const parsed = JSON.parse(res.stdout) as {
        ok: boolean;
        error: string;
        created: Array<{ path: string; kind: string; complete: boolean }>;
      };
      expect(parsed).toEqual({
        ok: false,
        error: 'Synthetic start failure',
        created: [
          { path: serviceDir, kind: 'directory', complete: true },
          { path: servicePath, kind: 'file', complete: true },
        ],
      });
    });
  });

  test('setup reports an unfinished file without telling the user to remove it', async () => {
    await withTempDir('olympus-cli-unfinished-', async (dir) => {
      const path = join(dir, 'engine');
      const { exitCode, stderr } = await runCli(['setup', '--data-dir', join(dir, 'data')], {
        setupProvisioner: {
          homeDir: dir,
          renderServiceFile: () => ({ path, content: null as unknown as string }),
          startEngine: async () => {},
          issueCliToken: async () => ({ token: 'oly_unused' }),
        },
      });
      expect(exitCode).toBe(1);
      expect(stderr).toContain(`${path} (unfinished)`);
      expect(stderr).toMatch(/second run stops/i);
      expect(stderr).not.toMatch(/\b(?:remove|delete|move)\b/i);
    });
  });

  test('Amendment 22: CLI entry resolves platform defaults, reads surfaceTokenPath, and refuses ~/.olympus', async () => {
    const cliEntry = fileURLToPath(new URL('../src/surfaces/cli/main.ts', import.meta.url));
    const mcpEntry = fileURLToPath(new URL('../src/surfaces/mcp/server.ts', import.meta.url));
    const runEntry = (entryPath: string, args: string[], env: Record<string, string>) =>
      new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolveProc, reject) => {
        execFile(process.execPath, [entryPath, ...args], { env }, (error, stdout, stderr) => {
          const exitCode = error ? error.code : 0;
          if (typeof exitCode !== 'number') {
            reject(error);
            return;
          }
          resolveProc({ exitCode, stdout, stderr });
        });
      });

    await withTempDir('olympus-a22-defaults-', async (home) => {
      const platform = process.platform as 'darwin' | 'linux';
      const defaultDir = resolveInstall({}, { platform, home, env: {} }).dataDir;
      const cliTokenFile = surfaceTokenPath(defaultDir, 'cli');
      await mkdir(join(defaultDir, 'tokens'), { recursive: true });
      await writeFile(cliTokenFile, 'oly_test_cli_token\n', 'utf8');

      // Real CLI entry uses Amendment 22 default data folder (not ~/.olympus) and OLYMPUS_PORT.
      const okRes = await runEntry(cliEntry, ['status', '--json'], {
        HOME: home,
        OLYMPUS_PORT: String(sharedEngine.port),
      });
      expect(okRes.exitCode).toBe(0);
      expect((JSON.parse(okRes.stdout) as { summary_line: string }).summary_line).toBe(
        'All sources healthy',
      );

      // Refuses ~/.olympus both as literal relative path and as expanded <home>/.olympus.
      const legacyDir = join(home, '.olympus');
      const refusedEnv = await runEntry(cliEntry, ['status'], {
        HOME: home,
        OLYMPUS_DATA_DIR: legacyDir,
        OLYMPUS_PORT: String(sharedEngine.port),
      });
      expect(refusedEnv.exitCode).toBe(1);
      expect(refusedEnv.stderr).toContain('.olympus');

      const refusedTilde = await runEntry(cliEntry, ['status', '--data-dir', '~/.olympus'], {
        HOME: home,
        OLYMPUS_PORT: String(sharedEngine.port),
      });
      expect(refusedTilde.exitCode).toBe(1);
      expect(refusedTilde.stderr).toContain('absolute path');

      // Real MCP entry uses Amendment 22 default data folder and OLYMPUS_PORT over stdio.
      const mcpTokenFile = surfaceTokenPath(defaultDir, 'mcp');
      await writeFile(mcpTokenFile, 'oly_test_mcp_token\n', 'utf8');
      const mcpChild = spawn(process.execPath, [mcpEntry], {
        env: { HOME: home, OLYMPUS_PORT: String(sharedEngine.port) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const mcpLines = createInterface({ input: mcpChild.stdout! })[Symbol.asyncIterator]();
      try {
        mcpChild.stdin!.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'a22-probe', version: '1.0.0' },
            },
          })}\n`,
        );
        const initMsg = JSON.parse((await mcpLines.next()).value) as { id: number };
        expect(initMsg.id).toBe(1);
        mcpChild.stdin!.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
        );
        mcpChild.stdin!.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
        );
        const listMsg = JSON.parse((await mcpLines.next()).value) as {
          id: number;
          result: { tools: Array<{ name: string }> };
        };
        expect(listMsg.id).toBe(2);
        expect(listMsg.result.tools.map((t) => t.name)).toContain('olympus_list');
      } finally {
        mcpChild.stdin!.end();
        mcpChild.kill();
      }

      // Real MCP entry also refuses ~/.olympus at startup.
      const mcpRefused = await runEntry(mcpEntry, [], {
        HOME: home,
        OLYMPUS_DATA_DIR: legacyDir,
        OLYMPUS_PORT: String(sharedEngine.port),
      });
      expect(mcpRefused.exitCode).not.toBe(0);
      expect(mcpRefused.stderr).toContain('.olympus');
    });
  });

  test('Amendment 22: setup uses passed-in home and PATH, and errors naming missing program', async () => {
    await withTempDir('olympus-setup-path-', async (dir) => {
      const tokens: Record<string, FakeTokenInfo> = {};
      const engine = await startFakeEngine({ tokens });
      try {
        const dataDir = join(dir, 'data');
        const emptyBin = join(dir, 'empty-bin');
        const fakeBin = join(dir, 'fake-bin');
        const servicePath = join(dir, 'service', 'olympus.plist');
        const callLog = join(dir, 'launchctl-args.log');
        await mkdir(emptyBin, { recursive: true });
        await mkdir(fakeBin, { recursive: true });

        const provisioner: CliSetupProvisioner = {
          renderServiceFile: () => ({ path: servicePath, content: 'plist-content\n' }),
          issueCliToken: async () => {
            const tok = 'oly_setup_path_token';
            tokens[tok] = { surface: 'cli' };
            return { token: tok };
          },
        };

        // Missing launchctl in passed-in PATH throws an error naming launchctl.
        await expect(
          runCliSetup({
            dataDir,
            port: engine.port,
            platform: 'darwin',
            homeDir: dir,
            pathEnv: emptyBin,
            provisioner,
          }),
        ).rejects.toThrow(/launchctl/);

        // Missing systemctl on linux throws an error naming systemctl.
        await expect(
          runCliSetup({
            dataDir,
            port: engine.port,
            platform: 'linux',
            homeDir: dir,
            pathEnv: emptyBin,
            provisioner,
          }),
        ).rejects.toThrow(/systemctl/);

        // With launchctl present in passed-in PATH, setup executes it with passed-in HOME and PATH.
        const fakeLaunchctl = join(fakeBin, 'launchctl');
        await writeFile(
          fakeLaunchctl,
          `#!/bin/sh\nprintf '%s|%s|%s\n' "$HOME" "$PATH" "$*" > "${callLog}"\n`,
          'utf8',
        );
        await chmod(fakeLaunchctl, 0o755);

        const res = await runCliSetup({
          dataDir,
          port: engine.port,
          platform: 'darwin',
          homeDir: dir,
          pathEnv: fakeBin,
          provisioner,
        });
        expect(res.authenticated).toBe(true);
        const logged = (await readFile(callLog, 'utf8')).trim();
        expect(logged).toBe(`${dir}|${fakeBin}|load -w ${servicePath}`);
      } finally {
        await engine.close();
      }
    });
  });

  test('setup skips relative and empty PATH entries and passes only absolute PATH entries', async () => {
    await withTempDir('olympus-setup-mixed-path-', async (dir) => {
      const tokens: Record<string, FakeTokenInfo> = {};
      const engine = await startFakeEngine({ tokens });
      try {
        const dataDir = join(dir, 'data');
        const absBin = join(dir, 'abs-bin');
        const servicePath = join(dir, 'service', 'olympus.service');
        const callLog = join(dir, 'systemctl.log');
        await mkdir(absBin, { recursive: true });

        const fakeSystemctl = join(absBin, 'systemctl');
        await writeFile(
          fakeSystemctl,
          `#!/bin/sh\nprintf '%s|%s|%s\n' "$0" "$PATH" "$*" > "${callLog}"\n`,
          'utf8',
        );
        await chmod(fakeSystemctl, 0o755);

        const provisioner: CliSetupProvisioner = {
          renderServiceFile: () => ({ path: servicePath, content: 'unit-content\n' }),
          issueCliToken: async () => {
            const tok = 'oly_setup_mixed_path_token';
            tokens[tok] = { surface: 'cli' };
            return { token: tok };
          },
        };

        const mixedPath = ['./bin', 'bin', '', '.', absBin].join(delimiter);
        const res = await runCliSetup({
          dataDir,
          port: engine.port,
          platform: 'linux',
          homeDir: dir,
          pathEnv: mixedPath,
          provisioner,
        });
        expect(res.authenticated).toBe(true);
        const logged = (await readFile(callLog, 'utf8')).trim();
        expect(logged).toBe(`${fakeSystemctl}|${absBin}|--user enable --now olympus.service`);
      } finally {
        await engine.close();
      }
    });
  });

  test('CLI output gate withholds Secret-tiered records and preserves extra engine result fields', async () => {
    const baseClient = createCliSurfaceClient({
      baseUrl: sharedEngine.url,
      token: 'oly_test_cli_token',
    });
    const secretClient = {
      ...baseClient,
      async search() {
        return {
          status: 'done' as const,
          total_matching: 1,
          pool_capped: false,
          facets: { by_source: [], by_folder: [], by_year: [], by_person: [] },
          extra_engine_field: 'passthrough-value',
          hits: [
            {
              item_id: 'item-secret-1',
              chunk_id: 'c1',
              score: 0.9,
              source: 'synth_mail',
              part: 'inbox',
              media_kind: 'email' as const,
              title: 'Vault Note',
              parent_item_id: null,
              parent_title: null,
              attachment_count: 0,
              sender: null,
              conversation_id: null,
              conversation_title: null,
              authored_at: 1_700_000_000_000,
              saved_at: 1_700_000_000_000,
              canonical_url: null,
              secure: false,
              tier: 30,
              snippet: SECURE_CANARY,
              span: { item_id: 'item-secret-1', start_char: 0, end_char: 10 },
              heading: 'SECRET_HEADING',
              replies_to: [
                {
                  direction: 'parent' as const,
                  item_id: 'item-parent-sec',
                  title: 'Parent',
                  sender: null,
                  authored_at: 1_700_000_000_000,
                  secure: true,
                  snippet: SECURE_CANARY,
                },
              ],
            },
          ],
        };
      },
    };

    const plain = await runCli(['search', 'vault'], { client: secretClient });
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).not.toContain(SECURE_CANARY);
    expect(plain.stdout).not.toContain('SECRET_HEADING');
    expect(plain.stdout).toContain(CLI_SECURE_NOTICE);

    const asJson = await runCli(['search', 'vault', '--json'], { client: secretClient });
    expect(asJson.exitCode).toBe(0);
    expect(asJson.stdout).not.toContain(SECURE_CANARY);
    expect(asJson.stdout).not.toContain('SECRET_HEADING');
    const parsed = JSON.parse(asJson.stdout) as {
      extra_engine_field: string;
      hits: Array<{
        snippet: string;
        heading: string | null;
        replies_to: Array<{ snippet: string }>;
      }>;
    };
    expect(parsed.extra_engine_field).toBe('passthrough-value');
    expect(parsed.hits[0]!.snippet).toBe(CLI_SECURE_NOTICE);
    expect(parsed.hits[0]!.heading).toBeNull();
    expect(parsed.hits[0]!.replies_to[0]!.snippet).toBe(CLI_SECURE_NOTICE);
  });

  test('setup rejects non-regular directory targets before writing, writes 0600 token atomically, and leaves no temp files', async () => {
    const tokens: Record<string, FakeTokenInfo> = {};
    const engine = await startFakeEngine({ tokens });
    try {
      await withTempDir('olympus-cli-setup-nonreg-', async (home) => {
        const dataDir = join(home, 'data');
        const servicePath = join(home, 'service', 'engine');
        const tokenPath = surfaceTokenPath(dataDir, 'cli');
        await mkdir(servicePath, { recursive: true });
        let started = false;
        const provisioner: CliSetupProvisioner = {
          homeDir: home,
          renderServiceFile: () => ({ path: servicePath, content: 'unit\n' }),
          startEngine: async () => {
            started = true;
          },
          issueCliToken: async () => ({ token: 'oly_should_not_mint' }),
        };

        const badService = await runCli(
          ['setup', '--data-dir', dataDir, '--port', String(engine.port)],
          { setupProvisioner: provisioner },
        );
        expect(badService.exitCode).not.toBe(0);
        expect(badService.stderr).toContain(servicePath);
        expect(started).toBe(false);

        const okServicePath = join(home, 'ok-service', 'engine');
        await mkdir(tokenPath, { recursive: true });
        const badToken = await runCli(
          ['setup', '--data-dir', dataDir, '--port', String(engine.port)],
          {
            setupProvisioner: {
              ...provisioner,
              renderServiceFile: () => ({ path: okServicePath, content: 'unit\n' }),
            },
          },
        );
        expect(badToken.exitCode).not.toBe(0);
        expect(badToken.stderr).toContain(tokenPath);
        expect(started).toBe(false);
        await expect(stat(okServicePath)).rejects.toThrow();
      });

      await withTempDir('olympus-cli-setup-atomic-', async (home) => {
        const dataDir = join(home, 'data');
        const servicePath = join(home, 'service', 'engine');
        const tokenPath = surfaceTokenPath(dataDir, 'cli');
        const minted = 'oly_atomic_token';
        tokens[minted] = { surface: 'cli' };

        const ok = await runCli(['setup', '--data-dir', dataDir, '--port', String(engine.port)], {
          setupProvisioner: {
            homeDir: home,
            renderServiceFile: () => ({ path: servicePath, content: 'unit\n' }),
            startEngine: async () => {},
            issueCliToken: async () => ({ token: minted }),
          },
        });
        expect(ok.exitCode).toBe(0);
        expect((await stat(tokenPath)).mode & 0o777).toBe(0o600);
        expect(await readdir(join(home, 'service'))).toEqual(['engine']);
        expect(await readdir(join(dataDir, 'tokens'))).toEqual(['cli.token']);
      });
    } finally {
      await engine.close();
    }
  });

  test('A46: read, search, and answer help and defaults come from GET /v1/limits', async () => {
    const engine = await startFakeEngine({
      limitOverrides: {
        SEARCH_DEFAULT_LIMIT: 11,
        SEARCH_MAX_LIMIT: 33,
        READ_DEFAULT_WINDOW_MESSAGES: 17,
        READ_MAX_WINDOW_MESSAGES: 44,
        READ_MAX_ITEMS: 6,
      },
    });
    const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });
    const last = () => (engine.requests.at(-1)!.body as { input: Record<string, unknown> }).input;
    try {
      expect((await runCli(['search', '--help'], { client })).stdout).toContain('11, max 33');
      expect((await runCli(['read', '--help'], { client })).stdout).toMatch(
        /max 6[\s\S]*17, max 44/,
      );
      expect((await runCli(['answer', '--help'], { client })).stdout).toContain('max 6');
      await runCli(['search', 'roadmap'], { client });
      expect(last().limit).toBe(11);
      await runCli(['read', '--conversation-id', 'conv-1'], { client });
      expect(last().last_n).toBe(17);
    } finally {
      await engine.close();
    }
    for (const verb of ['read', 'search', 'answer']) {
      const { exitCode, stdout } = await runCli([verb, '--help'], { client });
      expect([exitCode, stdout.includes(ENGINE_DOWN_MESSAGE), stdout.match(/\d+/g)]).toEqual([
        0,
        true,
        null,
      ]);
    }
  });
});
