import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_LIMITS, mergeLimitsOverrides, type TurnFacts } from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES as routes,
  type HealthResponse,
  type LimitsResponse,
  type ManageRequest,
  type ManageResponse,
} from '@olympus/olympus/api-types';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { surfaceTokenPath } from '../src/install-defaults.ts';
import { runCli } from '../src/surfaces/cli/index.ts';
import { createMcpSurfaceClient, startMcpStdioServer } from '../src/surfaces/mcp/index.ts';
import { createToolTable } from '../src/surfaces/tools.ts';

const tokens = { mcp: 'synthetic-mcp-token', cli: 'synthetic-cli-token' };
const overrides = {
  LIST_DEFAULT_LIMIT: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT - 1,
  LIST_MAX_LIMIT: DEFAULT_LIMITS.LIST_MAX_LIMIT - 2,
  SEARCH_DEFAULT_LIMIT: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT - 2,
  SEARCH_MAX_LIMIT: DEFAULT_LIMITS.SEARCH_MAX_LIMIT - 1,
};
const limits: LimitsResponse = {
  engine_version: 'fixture',
  limits: mergeLimitsOverrides(overrides).entries,
};
const status: ManageResponse = {
  status: 'done',
  action: 'status',
  summary: 'Synthetic gate status',
  data: {
    engine_version: limits.engine_version,
    uptime_ms: 0,
    summary_line: 'Synthetic gate status',
    sources: [],
    needs_you: [],
    in_progress: {
      extracting: 0,
      judging: 0,
      embedding: 0,
      downloading_models: 0,
      estimated_remaining_ms: null,
    },
    spending: [],
    models: [],
    limits: limits.limits,
  },
};
const undo: ManageResponse = {
  status: 'done',
  action: 'undo',
  summary: 'The change is awaiting approval',
  approval_required: {
    approval_id: 'fixture-approval',
    approval_url: 'https://example.invalid/fixture-approval',
    expires_at: 2,
    summary: 'Approve undo in Olympus Home.',
  },
};

type SeenRequest = {
  route: string;
  bearer: string | undefined;
  body?: ManageRequest;
};

async function withEngine<T>(
  run: (port: number, requests: SeenRequest[]) => Promise<T>,
): Promise<T> {
  const requests: SeenRequest[] = [];
  const server = createServer(async (req, res) => {
    const route = `${req.method} ${req.url}`;
    const bearer = req.headers.authorization;
    const seen: SeenRequest = { route, bearer };
    requests.push(seen);
    const reply = (code: number, payload: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (route === `GET ${routes.health}`) {
      return reply(200, {
        status: 'ok',
        ready_for_reads: true,
        engine_version: limits.engine_version,
        pid: process.pid,
        uptime_ms: 0,
        started_at: 1,
      } satisfies HealthResponse);
    }
    if (bearer !== `Bearer ${tokens.mcp}` && bearer !== `Bearer ${tokens.cli}`) {
      return reply(401, {
        ok: false,
        error: { code: 'unauthorized', message: 'Fixture token required' },
      });
    }
    if (route === `GET ${routes.status}`) {
      return reply(403, { ok: false, error: { code: 'forbidden', message: 'Dashboard only' } });
    }
    if (route === `GET ${routes.limits}`) {
      return reply(200, limits);
    }
    if (route === `POST ${routes.manage}`) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      seen.body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ManageRequest;
      if (seen.body.operation.action === 'status') {
        return reply(200, status);
      }
      if (seen.body.operation.action === 'undo') {
        return reply(200, undo);
      }
    }
    return reply(404, {
      ok: false,
      error: { code: 'not_found', message: 'Unexpected fixture route' },
    });
  });

  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  try {
    return await run((server.address() as AddressInfo).port, requests);
  } finally {
    await new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
  }
}

async function withProcessInputs<T>(
  port: number,
  run: (dir: string, env: Record<string, string>) => Promise<T>,
): Promise<T> {
  return withTempDir('olympus-surface-amendment-', async (dir) => {
    await mkdir(join(dir, 'tokens'));
    await writeFile(surfaceTokenPath(dir, 'mcp'), tokens.mcp);
    await writeFile(surfaceTokenPath(dir, 'cli'), tokens.cli);
    return run(dir, { HOME: dir, OLYMPUS_DATA_DIR: dir, OLYMPUS_PORT: String(port) });
  });
}

async function withMcpProcess<T>(
  dir: string,
  env: Record<string, string>,
  run: (mcp: Client) => Promise<T>,
): Promise<T> {
  const entry = fileURLToPath(new URL('../src/surfaces/mcp/server.ts', import.meta.url));
  const mcp = new Client({ name: 'surface-fixture', version: 'test' });
  try {
    await mcp.connect(
      new StdioClientTransport({ command: process.execPath, args: [entry], cwd: dir, env }),
    );
    return await run(mcp);
  } finally {
    await mcp.close();
  }
}

function cliStatus(dir: string, env: Record<string, string>) {
  const entry = fileURLToPath(new URL('../src/surfaces/cli/main.ts', import.meta.url));
  return new Promise<{ exitCode: number; stdout: string }>((resolve, reject) => {
    execFile(process.execPath, [entry, 'status', '--json'], { cwd: dir, env }, (err, stdout) => {
      if (!err) {
        resolve({ exitCode: 0, stdout });
        return;
      }
      if (typeof err.code === 'number') {
        resolve({ exitCode: err.code, stdout });
        return;
      }
      reject(err);
    });
  });
}

test('must-hold: surfaces learn limits from GET /v1/limits', async () => {
  await withEngine(async (port, requests) => {
    const [listed, setup] = await withProcessInputs(port, async (dir, env) =>
      Promise.allSettled([
        withMcpProcess(dir, env, (mcp) => mcp.listTools()),
        runCli(['setup', '--data-dir', join(dir, 'setup'), '--port', String(port)], {
          setupProvisioner: {
            homeDir: dir,
            renderServiceFile: () => ({ path: join(dir, 'engine.service'), content: 'fixture' }),
            startEngine: async () => {},
            issueCliToken: async () => ({ token: tokens.cli }),
          },
        }),
      ]),
    );

    const limitLookups = requests
      .filter(({ route }) => [`GET ${routes.limits}`, `GET ${routes.status}`].includes(route))
      .map(({ route, bearer }) => `${bearer}: ${route}`);
    expect([...new Set(limitLookups)].sort()).toEqual([
      `Bearer ${tokens.cli}: GET ${routes.limits}`,
      `Bearer ${tokens.mcp}: GET ${routes.limits}`,
    ]);
    if (listed.status === 'rejected') {
      throw listed.reason;
    }
    if (setup.status === 'rejected') {
      throw setup.reason;
    }
    expect(setup.value.exitCode).toBe(0);
    const tools = listed.value.tools;
    const list = tools.find(({ name }) => name === 'olympus_list');
    const search = tools.find(({ name }) => name === 'olympus_search');
    const listLimit = list?.inputSchema.properties?.limit;
    const searchLimit = search?.inputSchema.properties?.limit;
    expect(JSON.stringify(listLimit)).toContain(
      `default ${overrides.LIST_DEFAULT_LIMIT}, max ${overrides.LIST_MAX_LIMIT}`,
    );
    expect(JSON.stringify(searchLimit)).toContain(
      `default ${overrides.SEARCH_DEFAULT_LIMIT}, max ${overrides.SEARCH_MAX_LIMIT}`,
    );
  });
});

test('must-hold: owner status goes through manage with the turn', async () => {
  await withEngine(async (port, requests) => {
    const [mcp, cli] = await withProcessInputs(port, (dir, env) =>
      Promise.all([
        withMcpProcess(dir, env, (client) =>
          client.callTool({ name: 'olympus_manage', arguments: { action: 'status' } }),
        ),
        cliStatus(dir, env),
      ]),
    );

    expect(requests.filter(({ route }) => route === `GET ${routes.status}`)).toEqual([]);
    const management = requests.filter(({ route }) => route === `POST ${routes.manage}`);
    for (const [token, kind] of [
      [tokens.mcp, 'local_mcp'],
      [tokens.cli, 'cli'],
    ] as const) {
      const request = management.find(({ bearer }) => bearer === `Bearer ${token}`);
      const sessionId = request?.body?.turn?.session_id;
      expect(typeof sessionId === 'string' && sessionId.length > 0).toBe(true);
      expect(request?.body).toEqual({
        operation: { action: 'status' },
        turn: {
          session_id: sessionId!,
          session_kind: kind,
          sender_is_owner: true,
          supports_direct_send: false,
          approval_channel: 'approval_page',
        } satisfies TurnFacts,
      });
    }
    expect((mcp as CallToolResult).isError).not.toBe(true);
    expect(JSON.stringify(mcp)).toContain(status.summary);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain(status.data.summary_line);
  });
});

test('must-hold: olympus_manage returns the gate reply unchanged', async () => {
  await withEngine(async (port, requests) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const server = await startMcpStdioServer(
      {
        client: createMcpSurfaceClient({ baseUrl: `http://127.0.0.1:${port}`, token: tokens.mcp }),
        // Isolate manage forwarding from tool discovery.
        tools: createToolTable({ limits: limits.limits }),
      },
      { input, output },
    );
    const mcp = new Client({ name: 'surface-fixture', version: 'test' });

    try {
      await mcp.connect(new StdioServerTransport(output, input));
      const result = (await mcp.callTool({
        name: 'olympus_manage',
        arguments: { action: 'undo' },
      })) as CallToolResult;
      expect(
        requests.find(({ route }) => route === `POST ${routes.manage}`)?.body?.operation,
      ).toEqual({ action: 'undo' });
      expect(result.isError).not.toBe(true);
      expect(result.content).toHaveLength(1);
      const block = result.content[0];
      expect(block?.type).toBe('text');
      const text = block?.type === 'text' ? block.text : '';
      expect(text).toContain(undo.summary);
      expect(JSON.parse(text)).toEqual(undo);
    } finally {
      await mcp.close();
      await server.close();
      input.destroy();
      output.destroy();
    }
  });
});
