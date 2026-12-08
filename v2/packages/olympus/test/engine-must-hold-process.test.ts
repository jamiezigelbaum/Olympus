import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES as routes, type ApiErrorResponse } from '../src/engine/api-types.ts';
import { request, responseJson } from './engine-must-hold-fixture.ts';

const runtime = process.execPath;
const entry = fileURLToPath(new URL('../src/engine/main.ts', import.meta.url));

async function chooseLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  const address = server.address();
  await new Promise<void>((closed, reject) => {
    server.close((error) => error ? reject(error) : closed());
  });
  if (!address || typeof address === 'string') throw new Error('Missing loopback port');
  return address.port;
}

test('must-hold: the runnable daemon serves health and exits cleanly on SIGTERM', async () => {
  await withTempDir('olympus-l4-process-', async (dir) => {
    const port = await chooseLoopbackPort();
    const env = { OLYMPUS_PORT: String(port), OLYMPUS_DATA_DIR: dir };
    const child = spawn(runtime, [entry], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const signal = AbortSignal.timeout(DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS);
    let diagnostics = '';
    let exited = false;
    child.stderr?.on('data', (chunk) => { diagnostics += String(chunk); });
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
    });
    try {
      const url = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      while (!exited && !signal.aborted) {
        try {
          health = await request(url, routes.health);
          if (health.ok) break;
        } catch {
          await setImmediate();
        }
      }
      if (!health?.ok) throw new Error(`Engine never served health: ${diagnostics}`);
      expect((await responseJson<{ status: string }>(health)).status).toBe('ok');
      child.kill('SIGTERM');
      const stopped = await Promise.race([
        exit,
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
      expect(stopped).toEqual({ code: 0, signal: null });
    } finally {
      if (!exited) child.kill('SIGKILL');
      await exit;
    }
  });
});

test('must-hold: malformed session cookie returns a typed error without crashing', async () => {
  const fixture = new URL('./engine-must-hold-cookie-child.ts', import.meta.url);
  const child = spawn(runtime, [fileURLToPath(fixture)], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let diagnostics = '';
  child.stderr?.on('data', (chunk) => { diagnostics += String(chunk); });
  const exit = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  try {
    const ready = new Promise<{ url: string; token: string }>((resolve) => {
      child.once('message', (message) => resolve(message as { url: string; token: string }));
    });
    const { url, token } = await Promise.race([
      ready,
      exit.then(() => {
        throw new Error(`Cookie fixture exited early: ${diagnostics}`);
      }),
    ]);
    const result = await request(url, routes.unlockStatus, token, undefined, 'olympus_session=%ZZ');
    expect(result.status).toBe(400);
    const badCookie = await responseJson<ApiErrorResponse>(result);
    expect(badCookie.ok).toBe(false);
    expect(badCookie.error?.code).toBe('bad_request');
    expect((await request(url, routes.health)).ok).toBe(true);
  } finally {
    if (child.connected) child.disconnect();
    await exit;
  }
});
