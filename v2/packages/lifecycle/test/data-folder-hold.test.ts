// must-hold: a relative data folder is refused before creation — holdDataFolder.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { mergeLimitsOverrides } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createCredentialStore, holdDataFolder } from '../src/index.ts';

if (import.meta.main && process.argv[2] === 'engine-lifetime-fixture') {
  // Compose across packages here. The engine's test helper takes the frozen hold dependency.
  const { runEngineLifetimeFixture } = await import(
    '../../olympus/test/engine-process-lifetime-child.ts'
  );
  await runEngineLifetimeFixture(holdDataFolder);
  process.exit(0);
}

test('wall 3 refuses a second process while held and accepts its next write after SIGKILL', async () => {
  await withTempDir('l2-data-folder-hold-', async (dataDir) => {
    const credentialsUrl = new URL('../src/credentials.ts', import.meta.url).href;
    const limitsUrl = new URL('../../memory-core/src/limits.ts', import.meta.url).href;
    const holderScript = [
      'import { createCredentialStore } from ' + JSON.stringify(credentialsUrl) + ';',
      'import { mergeLimitsOverrides } from ' + JSON.stringify(limitsUrl) + ';',
      'const store = createCredentialStore({',
      '  dataDir: ' + JSON.stringify(dataDir) + ',',
      "  keyBackend: 'key-file', limits: mergeLimitsOverrides(undefined).values,",
      '});',
      "await store.withRefreshLock('fixture-account-a', async () => {",
      '  process.stdin.resume();',
      "  process.send('held');",
      '  await new Promise(() => {});',
      '});',
    ].join('\n');

    const holder = spawn(process.execPath, ['-e', holderScript], {
      stdio: ['pipe', 'ignore', 'inherit', 'ipc'],
    });
    const holderExit = once(holder, 'exit');

    try {
      const [ready] = await Promise.race([once(holder, 'message'), holderExit]);
      expect(ready).toBe('held');
      const contender = createCredentialStore({
        dataDir,
        keyBackend: 'key-file',
        limits: mergeLimitsOverrides(undefined).values,
      });
      const key = 'fixture-account-b.refresh';
      const refused = await contender.set(key, 'synthetic-first-attempt').then(
        () => null,
        (error: unknown) => error,
      );

      holder.kill('SIGKILL');
      const [, signal] = await holderExit;
      expect(signal).toBe('SIGKILL');

      await contender.set(key, 'synthetic-retry');
      expect((await contender.get(key))?.secret).toBe('synthetic-retry');
      expect(refused instanceof Error).toBe(true);
      if (refused instanceof Error) {
        expect(refused.message).toContain(dataDir);
        expect(
          refused.constructor !== Error || typeof Reflect.get(refused, 'code') === 'string',
        ).toBe(true);
      }
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
      await holderExit;
    }
  });
});

test('must-hold: a relative data folder is refused before creation', async () => {
  await withTempDir('relative-data-folder-', async (dir) => {
    const entry = new URL('../src/index.ts', import.meta.url).href;
    const relative = 'fixture-relative-folder';
    const script = `
      import { holdDataFolder } from ${JSON.stringify(entry)};
      try {
        holdDataFolder(${JSON.stringify(relative)});
      } catch (error) {
        console.log(error.message);
      }
    `;
    const child = spawn(process.execPath, ['-e', script], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    const [exitCode] = await once(child, 'close');
    expect(exitCode).toBe(0);
    expect({
      namesPath: output.includes(relative),
      explainsRefusal: /absolute|relative/i.test(output.replace(relative, '')),
      entries: await readdir(dir),
    }).toEqual({ namesPath: true, explainsRefusal: true, entries: [] });
  });
});
