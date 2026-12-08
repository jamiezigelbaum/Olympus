// Minimal real child-process loopback engine for L5b setup tests.
// Reads OLYMPUS_DATA_DIR and OLYMPUS_PORT and authenticates tokens registered in the credential store.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { mergeLimitsOverrides } from '@olympus/memory-core';
import { ENGINE_V1_ROUTES, type HealthResponse, type StatusResponse } from '../src/engine/api-types.ts';

const dataDir = process.env.OLYMPUS_DATA_DIR;
const port = Number(process.env.OLYMPUS_PORT);

if (!dataDir || !Number.isInteger(port) || port <= 0) {
  process.stderr.write('setup-test-engine requires OLYMPUS_DATA_DIR and OLYMPUS_PORT\n');
  process.exit(2);
}

const credFilePath = join(dataDir, 'test-credentials.json');
const limitsEntries = mergeLimitsOverrides(undefined).entries;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function safeHexEq(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function authenticateBearer(authHeader: string | undefined): Promise<boolean> {
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
  if (!token) {
    return false;
  }
  let store: Record<string, string>;
  try {
    store = JSON.parse(await readFile(credFilePath, 'utf8')) as Record<string, string>;
  } catch {
    return false;
  }
  const incomingHash = sha256Hex(token);
  for (const [key, raw] of Object.entries(store)) {
    if (!key.startsWith('surface_token:')) {
      continue;
    }
    const parsed = JSON.parse(raw) as { token_hash?: string; record?: { revoked_at: number | null } };
    if (parsed.token_hash && parsed.record?.revoked_at === null && safeHexEq(incomingHash, parsed.token_hash)) {
      return true;
    }
  }
  return false;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  void (async () => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && path === ENGINE_V1_ROUTES.health) {
      const health: HealthResponse = {
        status: 'ok',
        ready_for_reads: true,
        engine_version: '2.0.0-setup-test',
        uptime_ms: 10,
        pid: process.pid,
        started_at: Date.now(),
      };
      return sendJson(res, 200, health);
    }
    if (!(await authenticateBearer(req.headers.authorization))) {
      return sendJson(res, 401, {
        ok: false,
        error: { code: 'unauthorized', message: 'Invalid or unregistered bearer token' },
      });
    }
    if (req.method === 'GET' && path === ENGINE_V1_ROUTES.status) {
      const status: StatusResponse = {
        engine_version: '2.0.0-setup-test',
        uptime_ms: 10,
        summary_line: 'Setup engine ready',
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
        limits: limitsEntries,
      };
      return sendJson(res, 200, status);
    }
    return sendJson(res, 404, { ok: false, error: { code: 'not_found', message: 'Not found' } });
  })();
});

const shutdown = (): void => {
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`READY ${port}\n`);
});
