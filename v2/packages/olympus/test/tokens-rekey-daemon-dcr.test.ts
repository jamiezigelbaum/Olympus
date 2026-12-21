import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { ModelRouter } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { startComposedEngine } from '../src/engine/main.ts';
import { renderLaunchdDaemonPlist } from '../src/engine/service-files.ts';
import { runCli } from '../src/surfaces/cli/main.ts';
import { runCliSetup } from '../src/surfaces/cli/setup.ts';
import { createEngineSurfaceClient } from '../src/surfaces/mcp/client.ts';

function makeStubModels(): ModelRouter {
  return {
    getActiveModel: () => null,
    listJobAssignments: () => [],
    async run() {
      throw new Error('stub model router');
    },
  };
}

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

describe('Per-agent tokens, MCP --token-file, and headless macOS setup', () => {
  test('mints, uses via tokenFile without dataDir, and revokes per-agent MCP tokens over /v1/tokens and CLI', async () => {
    await withTempDir('olympus-tokens-', async (dir) => {
      const dataDir = join(dir, 'data');
      const port = await pickFreePort();
      const engine = await startComposedEngine({
        dataDir,
        host: '127.0.0.1',
        port,
        keyBackend: 'key-file',
        connectors: [],
        createModels: () => makeStubModels(),
        installSignalHandlers: false,
      });
      try {
        const cliIssued = await engine.tokens.issue({ surface: 'cli', label: 'Test CLI' });
        const cliClient = createEngineSurfaceClient({
          surfaceKind: 'cli',
          baseUrl: engine.url,
          token: cliIssued.token,
        });

        const tokenOutPath = join(dir, 'ai-mcp.token');
        const created = await runCli(
          ['token', 'create', '--label', 'ai-claude', '--surface', 'mcp', '--out', tokenOutPath],
          { client: cliClient },
        );
        expect(created.exitCode).toBe(0);
        expect(created.stdout).toContain('ai-claude');
        expect(created.stdout).toContain('olympus mcp --token-file');
        expect(statSync(tokenOutPath).mode & 0o777).toBe(0o600);
        const rawToken = readFileSync(tokenOutPath, 'utf8').trim();
        expect(rawToken.startsWith('oly_')).toBe(true);

        // Separate-user MCP client uses tokenFile directly without needing read access to dataDir.
        const mcpClient = createEngineSurfaceClient({
          surfaceKind: 'mcp',
          baseUrl: engine.url,
          tokenFile: tokenOutPath,
        });
        const limits = await mcpClient.limits();
        expect(limits.limits.length).toBeGreaterThan(0);

        // CLI lists the token, verifies delegated MCP token has no approval channels (cannot self-approve).
        const listed = await runCli(['token', 'list', '--json'], { client: cliClient });
        expect(listed.exitCode).toBe(0);
        const parsedList = JSON.parse(listed.stdout) as {
          tokens: {
            id: string;
            label: string;
            revoked_at: number | null;
            approval_channels: string[];
          }[];
        };
        const aiRec = parsedList.tokens.find((t) => t.label === 'ai-claude');
        expect(aiRec).toBeDefined();
        expect(aiRec?.revoked_at).toBeNull();
        expect(aiRec?.approval_channels).toEqual([]);

        // CLI cannot mint a delegated CLI token (400) or a secure-model agent token (403 fresh_touch_required).
        const cliMintRes = await fetch(`${engine.url}/v1/tokens`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cliIssued.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ surface: 'cli', label: 'bad-cli' }),
        });
        expect(cliMintRes.status).toBe(400);

        const secureMintRes = await fetch(`${engine.url}/v1/tokens`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cliIssued.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            surface: 'mcp',
            label: 'bad-secure',
            is_secure_model_agent: true,
          }),
        });
        expect(secureMintRes.status).toBe(403);

        // Dashboard token without fresh touch is refused (403) and cannot be revoked via /v1/tokens.
        const dashIssued = await engine.tokens.issue({ surface: 'dashboard', label: 'Dash' });
        const lockedRes = await fetch(`${engine.url}/v1/tokens`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${dashIssued.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ surface: 'mcp', label: 'should-fail' }),
        });
        expect(lockedRes.status).toBe(403);
        const revokeDashRes = await fetch(
          `${engine.url}/v1/tokens/${encodeURIComponent(dashIssued.record.id)}/revoke`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${cliIssued.token}` },
          },
        );
        expect(revokeDashRes.status).toBe(403);

        // Revoking immediately rejects subsequent calls with that token.
        const revoked = await runCli(['token', 'revoke', aiRec!.id], { client: cliClient });
        expect(revoked.exitCode).toBe(0);
        await expect(mcpClient.limits()).rejects.toThrow();
      } finally {
        await engine.stop();
      }
    });
  });

  test('renderLaunchdDaemonPlist includes UserName, key-file backend, and dashboardBaseUrl, and setup validates remote --dashboard-url', async () => {
    const plist = renderLaunchdDaemonPlist({
      execPath: '/usr/local/bin/bun',
      args: ['--no-env-file', '/opt/olympus/main.ts'],
      dataDir: '/Users/mark/Library/Application Support/Olympus2',
      port: 41900,
      userName: 'mark',
      groupName: 'staff',
      dashboardBaseUrl: 'https://studio.tailnet.ts.net',
    });
    expect(plist).toContain('<key>UserName</key><string>mark</string>');
    expect(plist).toContain('<key>GroupName</key><string>staff</string>');
    expect(plist).toContain('<key>OLYMPUS_KEY_BACKEND</key><string>key-file</string>');
    expect(plist).toContain(
      '<key>OLYMPUS_DASHBOARD_BASE_URL</key><string>https://studio.tailnet.ts.net</string>',
    );

    // Non-HTTPS remote dashboard URL is rejected by runCliSetup before touching files.
    await withTempDir('olympus-setup-url-', async (dir) => {
      await expect(
        runCliSetup({
          dataDir: join(dir, 'data'),
          homeDir: dir,
          platform: 'darwin',
          dashboardBaseUrl: 'http://studio.tailnet.ts.net',
          provisioner: {
            renderServiceFile: () => ({ path: join(dir, 'svc.plist'), content: '' }),
            startEngine: async () => undefined,
            issueCliToken: async () => ({ token: 'oly_test' }),
          },
        }),
      ).rejects.toThrow('Remote --dashboard-url must use https://');
    });
  });
});
