// L5b tests: CLI SurfaceClient conformance + setup against real engine process, R36 single wait,
// single-gate privacy enforcement (with deliberate-break receipt), Amendment 8 & 9, engine down.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import { runSurfaceClientConformance } from '../../memory-core/conformance/surface-client.ts';
import { ENGINE_V1_ROUTES, type IngestRequest } from '../src/engine/api-types.ts';
import { ENGINE_DOWN_MESSAGE, resolveSurfaceTokenPath } from '../src/surfaces/mcp/client.ts';
import {
  CLI_SECURE_NOTICE,
  createCliSurfaceClient,
  runCli,
  type CliSetupProvisioner,
} from '../src/surfaces/cli/index.ts';
import {
  SECURE_CANARY,
  startFakeEngine,
  type FakeEngineHandle,
} from './surface-fake-engine.ts';

const SETUP_ENGINE_SCRIPT = fileURLToPath(new URL('./setup-test-engine.ts', import.meta.url));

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

/** Parses the installed darwin plist or linux systemd unit and spawns the real engine process defined in it. */
async function spawnFromServiceFile(
  platform: 'darwin' | 'linux',
  servicePath: string,
): Promise<{ child: ChildProcess; stop(): Promise<void> }> {
  const raw = await readFile(servicePath, 'utf8');
  let cmd: string;
  let args: string[];
  let dataDir: string;
  let port: string;

  if (platform === 'darwin') {
    const progMatch = /<key>ProgramArguments<\/key><array>([\s\S]*?)<\/array>/.exec(raw);
    const strings = [...(progMatch?.[1] ?? '').matchAll(/<string>([^<]+)<\/string>/g)].map((m) => m[1]!);
    cmd = strings[0]!;
    args = strings.slice(1);
    dataDir = /<key>OLYMPUS_DATA_DIR<\/key><string>([^<]+)<\/string>/.exec(raw)?.[1] ?? '';
    port = /<key>OLYMPUS_PORT<\/key><string>([^<]+)<\/string>/.exec(raw)?.[1] ?? '';
  } else {
    const execLine = /^ExecStart=(.+)$/m.exec(raw)?.[1] ?? '';
    const parts = execLine.trim().split(/\s+/);
    cmd = parts[0]!;
    args = parts.slice(1);
    dataDir = /^Environment="OLYMPUS_DATA_DIR=([^"]+)"$/m.exec(raw)?.[1] ?? '';
    port = /^Environment="OLYMPUS_PORT=([^"]+)"$/m.exec(raw)?.[1] ?? '';
  }

  const child = spawn(cmd, args, {
    env: { OLYMPUS_DATA_DIR: dataDir, OLYMPUS_PORT: port },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    let stderr = '';
    const timer = setTimeout(() => rejectReady(new Error(`Engine did not start: ${stderr}`)), 5000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('READY')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Engine exited early (${code}): ${stderr}`));
    });
  });

  return {
    child,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
    },
  };
}

describe('L5b command line (`olympus`)', () => {
  test('setup fails cleanly without an engine provisioner (never renders local service files or unregistered tokens)', async () => {
    await withTempDir('olympus-cli-setup-no-prov-', async (dir) => {
      const res = await runCli(['setup', '--data-dir', dir, '--port', String(sharedEngine.port)]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('engine provisioner');
    });
  });

  test('setup installs L4 service file, registers CLI bearer in CredentialStore, starts real engine process, and authenticates from disk', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      await withTempDir(`olympus-cli-setup-${platform}-`, async (dir) => {
        const homeDir = join(dir, 'home');
        const dataDir = join(dir, 'data');
        const port = await pickFreePort();
        let spawned: { child: ChildProcess; stop(): Promise<void> } | undefined;

        // Provisioner mirroring L4's service-files + createInitialCliToken over CredentialStore.
        const provisioner: CliSetupProvisioner = {
          platform,
          homeDir,
          renderServiceFile({ platform: p, homeDir: h, dataDir: d, port: pt }) {
            if (p === 'darwin') {
              return {
                path: join(h, 'Library', 'LaunchAgents', 'ai.olympusplugin.engine.plist'),
                content: [
                  '<?xml version="1.0" encoding="UTF-8"?>',
                  '<plist version="1.0"><dict>',
                  '  <key>Label</key><string>ai.olympusplugin.engine</string>',
                  `  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${SETUP_ENGINE_SCRIPT}</string></array>`,
                  `  <key>EnvironmentVariables</key><dict><key>OLYMPUS_DATA_DIR</key><string>${d}</string><key>OLYMPUS_PORT</key><string>${pt}</string></dict>`,
                  '</dict></plist>',
                ].join('\n'),
              };
            }
            return {
              path: join(h, '.config', 'systemd', 'user', 'olympus-engine.service'),
              content: [
                '[Unit]',
                'Description=Olympus Memory Engine',
                '[Service]',
                `ExecStart=${process.execPath} ${SETUP_ENGINE_SCRIPT}`,
                `Environment="OLYMPUS_DATA_DIR=${d}"`,
                `Environment="OLYMPUS_PORT=${pt}"`,
                'NoNewPrivileges=yes',
              ].join('\n'),
            };
          },
          async issueCliToken({ dataDir: d, label }) {
            const id = `tok_${randomUUID()}`;
            const token = `oly_${randomBytes(32).toString('base64url')}`;
            const hash = createHash('sha256').update(token, 'utf8').digest('hex');
            const credFile = join(d, 'test-credentials.json');
            await mkdir(d, { recursive: true });
            const record = {
              id,
              surface: 'cli',
              label: label ?? 'Local CLI',
              is_secure_model_agent: false,
              may_vouch_owner_turn: false,
              approval_channels: [],
              created_at: Date.now(),
              revoked_at: null,
            };
            await writeFile(
              credFile,
              JSON.stringify({ [`surface_token:${id}`]: JSON.stringify({ token_hash: hash, record, scope: 'surface' }) }),
              'utf8',
            );
            return { token, token_id: id };
          },
          async startEngine({ platform: p, servicePath }) {
            spawned = await spawnFromServiceFile(p === 'darwin' ? 'darwin' : 'linux', servicePath);
          },
        };

        try {
          const setupRes = await runCli(
            ['setup', '--data-dir', dataDir, '--port', String(port)],
            { setupProvisioner: provisioner },
          );
          expect(setupRes.exitCode).toBe(0);
          expect(setupRes.stderr).toBe('');
          expect(setupRes.stdout).toContain(`http://localhost:${port}`);
          expect(setupRes.stdout).toContain('(authenticated)');

          const tokenPath = resolveSurfaceTokenPath(dataDir, 'cli');
          const rawToken = (await readFile(tokenPath, 'utf8')).trim();
          expect(rawToken.startsWith('oly_')).toBe(true);
          expect((await stat(tokenPath)).mode & 0o777).toBe(0o600);
          // Token value is NEVER printed.
          expect(setupRes.stdout).not.toContain(rawToken);
          expect(setupRes.stderr).not.toContain(rawToken);

          // A fresh CLI invocation with NO injected client authenticates against the real started engine!
          const liveStatus = await runCli(['status', '--data-dir', dataDir, '--port', String(port)]);
          expect(liveStatus.exitCode).toBe(0);
          expect(liveStatus.stdout).toContain('Setup engine ready');

          // Replacing cli.token with an unregistered local token is rejected by the real engine.
          await writeFile(tokenPath, 'oly_unregistered_local_token\n', 'utf8');
          const rejected = await runCli(['status', '--data-dir', dataDir, '--port', String(port)]);
          expect(rejected.exitCode).toBe(1);
          expect(rejected.stderr).toContain('Invalid or unregistered bearer token');
        } finally {
          const handle = spawned as { stop(): Promise<void> } | undefined;
          await handle?.stop();
        }
      });
    }
  });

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

      const secondDoc = await runCli(['doctor', '--fix', '--call-id', docRunning.call_id], { client });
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
          'list', '--source', 'synth_mail', '--source', 'synth_docs', '--account-id', 'acc-1',
          '--folder', 'Inbox', '--person', 'Alice', '--author', 'Alice', '--no-from-me',
          '--parent-item-id', 'item-root', '--has-attachment', '--media-kind', 'email',
          '--date-field', 'authored_at', '--after', '2026-01-01T00:00:00Z', '--before', '1800000000000',
          '--kind', 'items', '--sort', 'newest_authored', '--limit', '10',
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

  test('Amendment 8: import chunks JSONL using PUSH_BATCH_MAX_ITEMS from StatusResponse.limits', async () => {
    await withTempDir('olympus-cli-import-', async (dir) => {
      const engine = await startFakeEngine({ limitOverrides: { PUSH_BATCH_MAX_ITEMS: 3 } });
      try {
        const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });

        const jsonFile = join(dir, 'envelope.json');
        const envelope: IngestRequest = {
          account_id: 'acc-import',
          source: 'synth_archive',
          part: 'export',
          batch: {
            items: [
              {
                external_id: 'ext-1',
                part: 'export',
                media_kind: 'text',
                message_kind: 'message',
                title: 'Exported Note',
                body_text: 'Body',
                saved_at: 1_700_000_000_000,
              },
            ],
          },
        };
        await writeFile(jsonFile, JSON.stringify(envelope), 'utf8');
        const res1 = await runCli(['import', jsonFile], { client });
        expect(res1.exitCode).toBe(0);
        expect(res1.stdout).toContain('1 accepted');

        // 7 items with engine PUSH_BATCH_MAX_ITEMS=3 must produce 3 /v1/ingest calls (3 + 3 + 1).
        const total = 7;
        const jsonlFile = join(dir, 'items.jsonl');
        const lines = Array.from({ length: total }, (_, i) =>
          JSON.stringify({
            external_id: `line-${i}`,
            media_kind: 'text',
            message_kind: 'message',
            title: `Item ${i}`,
            body_text: `Text ${i}`,
            saved_at: 1_700_000_000_000 + i,
          }),
        );
        await writeFile(jsonlFile, `${lines.join('\n')}\n`, 'utf8');

        const ingestBefore = engine.requests.filter((r) => r.path === ENGINE_V1_ROUTES.ingest).length;
        const res2 = await runCli(
          ['import', jsonlFile, '--source', 'synth_archive', '--account-id', 'acc-import', '--json'],
          { client },
        );
        expect(res2.exitCode).toBe(0);
        const parsed = JSON.parse(res2.stdout) as { accepted: number };
        expect(parsed.accepted).toBe(total);
        const ingestAfter = engine.requests.filter((r) => r.path === ENGINE_V1_ROUTES.ingest).length;
        expect(ingestAfter - ingestBefore).toBe(3);
      } finally {
        await engine.close();
      }
    });
  });

  test('CLI rejects arbitrary --token-path bearer files (must use only its own registered CLI bearer)', async () => {
    await withTempDir('olympus-cli-no-token-path-', async (dir) => {
      const otherToken = join(dir, 'mcp.token');
      await writeFile(otherToken, 'oly_test_mcp_token\n', 'utf8');

      const res1 = await runCli(['status', '--port', String(sharedEngine.port), '--token-path', otherToken]);
      expect(res1.exitCode).toBe(2);
      expect(res1.stderr).toContain('Unknown option: --token-path');

      const res2 = await runCli(['status', '--port', String(sharedEngine.port), `--token-path=${otherToken}`]);
      expect(res2.exitCode).toBe(2);
      expect(res2.stderr).toContain('Unknown option: --token-path');
    });
  });

  test('engine gate enforces CLI Milestone 1 Secure withholding (plain + --json) with Plan §14 deliberate-break proof', async () => {
    const scenarios: Array<{ readMode: 'normal' | 'messages'; mode: 'send_it' | 'ask_me_first' }> = [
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

    // Plan §14 deliberate-break receipt: if the engine gate is broken and leaks Secure text,
    // CLI does NOT mask it via after-the-fact scrubbing — the canary assertion catches the leak!
    const brokenGate = await startFakeEngine({
      includeSecure: true,
      mode: 'send_it',
      unsafeLeakSecureToCli: true,
    });
    try {
      const client = createCliSurfaceClient({ baseUrl: brokenGate.url, token: 'oly_test_cli_token' });
      const leaked = await runCli(['read', 'item-sec-1', '--json'], { client });
      expect(leaked.stdout).toContain(SECURE_CANARY);
    } finally {
      await brokenGate.close();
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
      const freshDown = await runCli(['status', '--data-dir', emptyDir, '--port', String(deadPort)]);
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
});
