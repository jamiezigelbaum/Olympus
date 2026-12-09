// must-hold: shutdown holds the data folder until requests drain — startEngineDaemon,
// its loopback HTTP unlock routes, and resetEngineUnlock in a separate Bun process.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';

test('must-hold: shutdown holds the data folder until requests drain', async () => {
  const entry = fileURLToPath(new URL('./engine-stop-hold-child.ts', import.meta.url));
  const faults = ['queue', 'store', 'both'];
  const observations = await Promise.all(
    faults.map((fault) =>
      withTempDir(`engine-stop-${fault}-`, async (dir) => {
        const { stdout } = await promisify(execFile)(process.execPath, [entry, dir, fault], {
          timeout: DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS * 2,
          killSignal: 'SIGKILL',
        });
        return (JSON.parse(stdout) as string[]).map((finding) => `${fault}: ${finding}`);
      }),
    ),
  );
  expect(observations.flat()).toEqual([]);
});
