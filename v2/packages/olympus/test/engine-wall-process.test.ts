import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES as routes } from '../src/engine/api-types.ts';
import { endpoint, turn } from './engine-wall-fixture.ts';

type ChildMessage = { event: 'queue-starting' } | { event: 'listen'; url: string; token: string };

test('must-hold: a composed process serves reads during queue startup and stops on SIGTERM', async () => {
  const entry = fileURLToPath(new URL('./engine-wall-process-child.ts', import.meta.url));
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const ready = Promise.withResolvers<Extract<ChildMessage, { event: 'listen' }>>();
  const queueStarting = Promise.withResolvers<void>();
  let diagnostics = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (text: string) => {
    diagnostics += text;
  });
  child.on('message', (message: ChildMessage) => {
    if (message.event === 'listen') ready.resolve(message);
    if (message.event === 'queue-starting') queueStarting.resolve();
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    },
  );
  try {
    const [listening] = await Promise.race([
      Promise.all([ready.promise, queueStarting.promise]),
      exit.then(() => {
        throw new Error(`Fixture exited before it served reads: ${diagnostics}`);
      }),
    ]);
    const result = await endpoint(listening.url, routes.verbList, listening.token, {
      input: { kind: 'count' },
      turn,
    });
    expect(result.ok).toBe(true);
    expect(await result.json()).toEqual({
      status: 'done',
      kind: 'count',
      items: [],
      total_matching: 0,
      next_cursor: null,
    });
    child.send({ event: 'release-queue' });
    child.kill('SIGTERM');
    expect(await exit).toEqual({ code: 0, signal: null });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
});
