// L5b tests: CLI SurfaceClient conformance + every CLI command, Secure suppression, setup, import, engine down.
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { runSurfaceClientConformance } from '../../memory-core/conformance/surface-client.ts';
import { ENGINE_V1_ROUTES, type IngestRequest } from '../src/engine/api-types.ts';
import { ENGINE_DOWN_MESSAGE } from '../src/surfaces/mcp/client.ts';
import {
  CLI_SECURE_NOTICE,
  createCliSurfaceClient,
  runCli,
} from '../src/surfaces/cli/index.ts';
import {
  SECURE_CANARY,
  startFakeEngine,
  type FakeEngineHandle,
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

describe('L5b command line (`olympus`)', () => {
  test('setup installs L4 service file (darwin + linux), creates 0600 CLI token without printing it, starts engine, prints dashboard URL', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      await withTempDir(`olympus-cli-setup-${platform}-`, async (dir) => {
        const homeDir = join(dir, 'home');
        const dataDir = join(dir, 'data');
        const started: string[] = [];
        const client = createCliSurfaceClient({ baseUrl: sharedEngine.url, token: 'oly_test_cli_token', dataDir });

        const res = await runCli(['setup', '--data-dir', dataDir, '--port', String(sharedEngine.port)], {
          client,
          setupAdapter: {
            platform,
            homeDir,
            startEngine: async ({ servicePath }) => { started.push(servicePath); },
          },
        });
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toBe('');
        expect(started).toHaveLength(1);
        expect(res.stdout).toContain(`http://127.0.0.1:${sharedEngine.port}`);

        const serviceContent = await readFile(started[0]!, 'utf8');
        if (platform === 'darwin') {
          expect(started[0]).toContain('ai.olympusplugin.engine.plist');
          expect(serviceContent).toContain('ai.olympusplugin.engine');
          expect(serviceContent).toContain(dataDir);
        } else {
          expect(started[0]).toContain('olympus-engine.service');
          expect(serviceContent).toContain('NoNewPrivileges=yes');
          expect(serviceContent).toContain(`OLYMPUS_DATA_DIR=${dataDir}`);
        }

        const tokenPath = join(dataDir, 'tokens', 'cli.token');
        const rawToken = (await readFile(tokenPath, 'utf8')).trim();
        expect(rawToken.startsWith('oly_')).toBe(true);
        const mode = (await stat(tokenPath)).mode & 0o777;
        expect(mode).toBe(0o600);
        // Secret token value is NEVER printed to stdout or stderr.
        expect(res.stdout).not.toContain(rawToken);
        expect(res.stderr).not.toContain(rawToken);
      });
    }
  });

  test('status and doctor run against fake engine in plain and --json modes', async () => {
    const engine = await startFakeEngine({ asyncOnceRoutes: [ENGINE_V1_ROUTES.manage] });
    try {
      const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });

      const statusPlain = await runCli(['status'], { client });
      expect(statusPlain.exitCode).toBe(0);
      expect(statusPlain.stdout).toContain('All sources healthy');
      expect(statusPlain.stdout).toContain('Synthetic Mail');

      const statusJson = await runCli(['status', '--json'], { client });
      expect(statusJson.exitCode).toBe(0);
      expect((JSON.parse(statusJson.stdout) as { summary_line: string }).summary_line).toBe('All sources healthy');

      const docPlain = await runCli(['doctor', '--fix'], { client });
      expect(docPlain.exitCode).toBe(0);
      expect(docPlain.stdout).toContain('Doctor passed: all checks ok.');
      expect(docPlain.stdout).toContain('[ok] engine: Engine up');
      expect(docPlain.stdout).toContain('MacBook (localhost)');

      const docJson = await runCli(['doctor', '--json'], { client });
      expect(docJson.exitCode).toBe(0);
      expect((JSON.parse(docJson.stdout) as { action: string }).action).toBe('doctor');
    } finally {
      await engine.close();
    }
  });

  test('four verbs forward all shared filters (including Amendment 4 & from_me) and support plain + --json', async () => {
    const engine = await startFakeEngine({ asyncOnceRoutes: [ENGINE_V1_ROUTES.verbAnswer] });
    try {
      const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });

      const listRes = await runCli([
        'list', '--source', 'synth_mail', '--source', 'synth_docs', '--account-id', 'acc-1',
        '--folder', 'Inbox', '--person', 'Alice', '--author', 'Alice', '--no-from-me',
        '--parent-item-id', 'item-root', '--has-attachment', '--media-kind', 'email',
        '--date-field', 'authored_at', '--after', '2026-01-01T00:00:00Z', '--before', '1800000000000',
        '--kind', 'items', '--sort', 'newest_authored', '--limit', '10',
      ], { client });
      expect(listRes.exitCode).toBe(0);
      expect(listRes.stdout).toContain('Public Note');
      const listInput = (engine.requests.at(-1)!.body as { input: Record<string, unknown> }).input;
      expect(listInput.source).toEqual(['synth_mail', 'synth_docs']);
      expect(listInput.from_me).toBe(false);
      expect(listInput.parent_item_id).toBe('item-root');
      expect(listInput.has_attachment).toBe(true);
      expect(listInput.after).toBe(Date.parse('2026-01-01T00:00:00Z'));
      expect(listInput.before).toBe(1_800_000_000_000);

      const readRes = await runCli([
        'read', 'item-priv-1', '--span', 'item-priv-1:0:20:section', '--order', 'oldest_first',
      ], { client });
      expect(readRes.exitCode).toBe(0);
      expect(readRes.stdout).toContain('Exact private body text.');
      const readInput = (engine.requests.at(-1)!.body as { input: Record<string, unknown> }).input;
      expect(readInput.span).toEqual({ item_id: 'item-priv-1', start_char: 0, end_char: 20, widen: 'section' });

      const searchRes = await runCli(['search', 'roadmap', '--folder', 'Inbox', '--sort', 'newest', '--json'], { client });
      expect(searchRes.exitCode).toBe(0);
      expect((JSON.parse(searchRes.stdout) as { hits: unknown[] }).hits).toHaveLength(1);

      const ansRes = await runCli(['answer', 'What', 'is', 'the', 'status?', '--deep-read', '--conversation-id', 'conv-1'], { client });
      expect(ansRes.exitCode).toBe(0);
      expect(ansRes.stdout).toContain('Safe synthesized answer.');
    } finally {
      await engine.close();
    }
  });

  test('import sends JSON envelope and JSONL batches to /v1/ingest respecting PUSH_BATCH_MAX_ITEMS', async () => {
    await withTempDir('olympus-cli-import-', async (dir) => {
      const engine = await startFakeEngine();
      try {
        const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });

        const jsonFile = join(dir, 'envelope.json');
        const envelope: IngestRequest = {
          account_id: 'acc-import', source: 'synth_archive', part: 'export',
          batch: {
            items: [{
              external_id: 'ext-1', part: 'export', media_kind: 'text', message_kind: 'message',
              title: 'Exported Note', body_text: 'Body', saved_at: 1_700_000_000_000,
            }],
          },
        };
        await writeFile(jsonFile, JSON.stringify(envelope), 'utf8');
        const res1 = await runCli(['import', jsonFile], { client });
        expect(res1.exitCode).toBe(0);
        expect(res1.stdout).toContain('1 accepted');

        // JSONL exceeding PUSH_BATCH_MAX_ITEMS chunks into two /v1/ingest requests.
        const total = DEFAULT_LIMITS.PUSH_BATCH_MAX_ITEMS + 2;
        const jsonlFile = join(dir, 'items.jsonl');
        const lines = Array.from({ length: total }, (_, i) => JSON.stringify({
          external_id: `line-${i}`, media_kind: 'text', message_kind: 'message',
          title: `Item ${i}`, body_text: `Text ${i}`, saved_at: 1_700_000_000_000 + i,
        }));
        await writeFile(jsonlFile, `${lines.join('\n')}\n`, 'utf8');

        const beforeCount = engine.requests.length;
        const res2 = await runCli(['import', jsonlFile, '--source', 'synth_archive', '--account-id', 'acc-import', '--json'], { client });
        expect(res2.exitCode).toBe(0);
        const parsed = JSON.parse(res2.stdout) as { accepted: number; created: number };
        expect(parsed.accepted).toBe(total);
        expect(engine.requests.length - beforeCount).toBe(2);
      } finally {
        await engine.close();
      }
    });
  });

  test('NO CLI command ever prints Secure text in Milestone 1 (plain or --json, Send it or Ask me first) and never calls /v1/unlock', async () => {
    const scenarios: Array<{ readMode: 'normal' | 'messages'; mode: 'send_it' | 'ask_me_first' }> = [
      { readMode: 'normal', mode: 'send_it' },
      { readMode: 'messages', mode: 'send_it' },
      { readMode: 'normal', mode: 'ask_me_first' },
    ];
    for (const { readMode, mode } of scenarios) {
      const engine = await startFakeEngine({ includeSecure: true, mode, readMode });
      try {
        const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });
        const commands: string[][] = [
          ['list'],
          ['list', '--json'],
          ['read', 'item-sec-1'],
          ['read', 'item-sec-1', '--json'],
          ['search', 'quarterly'],
          ['search', 'quarterly', '--json'],
          ['answer', 'Tell me the secret plan'],
          ['answer', 'Tell me the secret plan', '--json'],
        ];
        for (const argv of commands) {
          const res = await runCli(argv, { client });
          expect(res.exitCode).toBe(0);
          expect(res.stdout).not.toContain(SECURE_CANARY);
          expect(res.stderr).not.toContain(SECURE_CANARY);
          expect(res.stdout).toContain(CLI_SECURE_NOTICE);
        }
        expect(engine.requests.some((r) => r.path.startsWith('/v1/unlock'))).toBe(false);
      } finally {
        await engine.close();
      }
    }
  });

  test('engine down (503 and closed TCP port) prints exact shared ENGINE_DOWN_MESSAGE in plain and --json modes', async () => {
    const engine = await startFakeEngine({ return503: true });
    try {
      const client = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });

      const plain = await runCli(['status'], { client });
      expect(plain.exitCode).toBe(1);
      expect(plain.stderr.trim()).toBe(ENGINE_DOWN_MESSAGE);

      const asJson = await runCli(['list', '--json'], { client });
      expect(asJson.exitCode).toBe(1);
      expect((JSON.parse(asJson.stdout) as { ok: boolean; error: string })).toEqual({
        ok: false, error: ENGINE_DOWN_MESSAGE,
      });
    } finally {
      await engine.close();
    }

    const deadClient = createCliSurfaceClient({ baseUrl: engine.url, token: 'oly_test_cli_token' });
    const deadPlain = await runCli(['doctor'], { client: deadClient });
    expect(deadPlain.exitCode).toBe(1);
    expect(deadPlain.stderr.trim()).toBe(ENGINE_DOWN_MESSAGE);
  });
});
