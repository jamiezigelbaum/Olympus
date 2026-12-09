import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES as routes, type ApiErrorResponse } from '../src/engine/api-types.ts';
import { request, responseJson } from './engine-must-hold-fixture.ts';

const runtime = process.execPath;

test('must-hold: malformed session cookie returns a typed error without crashing', async () => {
  const fixture = new URL('./engine-must-hold-cookie-child.ts', import.meta.url);
  const child = spawn(runtime, [fileURLToPath(fixture)], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let diagnostics = '';
  child.stderr?.on('data', (chunk) => {
    diagnostics += String(chunk);
  });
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
