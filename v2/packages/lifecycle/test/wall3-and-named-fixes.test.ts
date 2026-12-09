// Wall 3 (`holdDataFolder`, cross-process read-without-hold) and Named Fix 1
// (`limits` required, `KEYRING_COMMAND_STALL_MS`, envelope key-source enforcement) tests.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { mergeLimitsOverrides } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  CredentialStoreError,
  DataFolderLockedError,
  createCredentialStore,
  holdDataFolder,
  type KeyringAdapter,
} from '../src/index.ts';

const TEST_LIMITS = mergeLimitsOverrides(undefined).values;

function makeKeyring(
  backend: 'macos-keychain' | 'linux-secret-service',
  unavailable = false,
): KeyringAdapter & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    backend,
    map,
    get(service, account) {
      if (unavailable) return { status: 'unavailable' };
      const val = map.get(`${service}:${account}`);
      return val !== undefined ? { status: 'ok', value: val } : { status: 'not_found' };
    },
    set(service, account, value) {
      if (unavailable) return 'unavailable';
      map.set(`${service}:${account}`, value);
      return 'ok';
    },
  };
}

describe('Wall 3: holdDataFolder and read-without-hold', () => {
  test('taking holdDataFolder twice in one process returns the same hold and writes no PID', async () => {
    await withTempDir('l2-hold-same-', async (dir) => {
      const dataDir = join(dir, 'data');
      const first = holdDataFolder(dataDir);
      const second = holdDataFolder(dataDir);
      expect(second).toBe(first);

      const alias = join(dir, 'alias');
      symlinkSync(dataDir, alias);
      const viaAlias = holdDataFolder(alias);
      expect(viaAlias).toBe(first);

      expect(statSync(first.lockPath).size).toBe(0);
      expect(readFileSync(first.lockPath, 'utf8')).toBe('');
      first.release();
      expect(first.released).toBe(true);
    });
  });

  test('reads from a second process succeed while another process holds the folder; delete and withRefreshLock refuse', async () => {
    await withTempDir('l2-hold-rw-', async (dataDir) => {
      const lifecycleUrl = new URL('../src/index.ts', import.meta.url).href;
      const limitsUrl = new URL('../../memory-core/src/limits.ts', import.meta.url).href;
      const holderScript = [
        `import { createCredentialStore } from ${JSON.stringify(lifecycleUrl)};`,
        `import { mergeLimitsOverrides } from ${JSON.stringify(limitsUrl)};`,
        `const store = createCredentialStore({ dataDir: ${JSON.stringify(dataDir)}, keyBackend: 'key-file', limits: mergeLimitsOverrides(undefined).values });`,
        `await store.set('acct.token', 'readable-while-held');`,
        `process.stdin.resume();`,
        `process.send('held');`,
        `await new Promise(() => {});`,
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
          limits: TEST_LIMITS,
        });
        // Reads take no hold.
        expect((await contender.get('acct.token'))?.secret).toBe('readable-while-held');
        expect(await contender.listKeys()).toEqual(['acct.token']);

        // Writes and refresh locks refuse immediately with DataFolderLockedError naming dataDir.
        for (const attempt of [
          () => contender.delete('acct.token'),
          () => contender.withRefreshLock('acct', async () => 'nope'),
        ]) {
          let caught: unknown;
          try {
            await attempt();
          } catch (err) {
            caught = err;
          }
          expect(caught instanceof DataFolderLockedError).toBe(true);
          expect((caught as DataFolderLockedError).code).toBe('data_folder_locked');
          expect((caught as Error).message).toContain(dataDir);
        }
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
        await holderExit;
      }
    });
  });
});

describe('Named Fix 1: limits, KEYRING_COMMAND_STALL_MS, and envelope key-source lock', () => {
  test('requires merged limits and reports keyring stall when KEYRING_COMMAND_STALL_MS trips', async () => {
    await withTempDir('l2-keyring-stall-', async (dir) => {
      expect(() =>
        createCredentialStore({
          dataDir: dir,
          keyBackend: 'key-file',
          limits: undefined as unknown as typeof TEST_LIMITS,
        }),
      ).toThrow('credentials_key_invalid');

      // Real executable that blocks without answering until killed by KEYRING_COMMAND_STALL_MS.
      const stallCmd = join(dir, 'stall-keyring.sh');
      writeFileSync(stallCmd, '#!/bin/sh\nexec /bin/sleep 30\n', { mode: 0o700 });
      chmodSync(stallCmd, 0o700);

      const shortLimits = mergeLimitsOverrides({ KEYRING_COMMAND_STALL_MS: 80 }).values;
      const store = createCredentialStore({
        dataDir: join(dir, 'data'),
        limits: shortLimits,
        keyBackend: 'auto',
        platform: 'darwin',
        keyringCommand: stallCmd,
      });

      let caught: unknown;
      try {
        await store.set('acct.token', 'secret-val');
      } catch (err) {
        caught = err;
      }
      expect(caught instanceof CredentialStoreError).toBe(true);
      expect((caught as CredentialStoreError).code).toBe('credentials_keyring_stalled');
      expect((caught as Error).message).toContain('macos-keychain');
      expect((caught as Error).message).toContain('KEYRING_COMMAND_STALL_MS');
    });
  });

  test('never opens an existing file with a different key source than its envelope names', async () => {
    await withTempDir('l2-envelope-backend-', async (dir) => {
      // 1. Existing keyring-backed file must not fall back to key-file or systemd-cred.
      const d1 = join(dir, 'from-keyring');
      const kr = makeKeyring('macos-keychain');
      const writer = createCredentialStore({
        dataDir: d1,
        keyring: kr,
        keyBackend: 'auto',
        limits: TEST_LIMITS,
      });
      await writer.set('acct.tok', 'keyring-secret');

      // Plant both a key-file and a systemd credential alongside the keyring-backed envelope.
      writeFileSync(join(d1, 'credentials.key'), `${randomBytes(32).toString('base64')}\n`, {
        mode: 0o600,
      });
      const sdDir = join(dir, 'sd');
      const sdKeyStore = createCredentialStore({
        dataDir: d1,
        keyring: makeKeyring('macos-keychain', true),
        systemdCredentialsDir: sdDir,
        keyBackend: 'auto',
        limits: TEST_LIMITS,
      });
      await expect(sdKeyStore.get('acct.tok')).rejects.toThrow('credentials_key_missing');

      const explicitFileReader = createCredentialStore({
        dataDir: d1,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      await expect(explicitFileReader.get('acct.tok')).rejects.toThrow(
        'credentials_key_backend_mismatch',
      );

      // 2. Existing key-file envelope must not be opened with explicit keyring or systemd-cred.
      const d2 = join(dir, 'from-keyfile');
      const fileWriter = createCredentialStore({
        dataDir: d2,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      await fileWriter.set('acct.tok', 'file-secret');

      const explicitKrReader = createCredentialStore({
        dataDir: d2,
        keyring: kr,
        keyBackend: 'keyring',
        limits: TEST_LIMITS,
      });
      await expect(explicitKrReader.get('acct.tok')).rejects.toThrow(
        'credentials_key_backend_mismatch',
      );

      const explicitSdReader = createCredentialStore({
        dataDir: d2,
        systemdCredentialsDir: sdDir,
        keyBackend: 'systemd-cred',
        limits: TEST_LIMITS,
      });
      await expect(explicitSdReader.get('acct.tok')).rejects.toThrow(
        'credentials_key_backend_mismatch',
      );
    });
  });
});
