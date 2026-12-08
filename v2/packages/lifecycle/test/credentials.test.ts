// CredentialStore conformance + durability/file-lock/wrong-key/backend-order tests (Plan 3.3, R12).
// Runs on real files in temporary directories under Bun via v2/testkit.ts.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { mergeLimitsOverrides } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { runCredentialStoreConformance } from '../../memory-core/conformance/credential-store.ts';
import {
  CredentialStoreError,
  createCredentialStore,
  type KeyringAdapter,
} from '../src/credentials.ts';

const TEST_LIMITS = mergeLimitsOverrides(undefined).values;

function makeMemoryKeyring(
  backend: 'macos-keychain' | 'linux-secret-service',
  options: { unavailable?: boolean } = {},
): KeyringAdapter & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    backend,
    map,
    get(service, account) {
      if (options.unavailable) return { status: 'unavailable' };
      const val = map.get(`${service}:${account}`);
      return val !== undefined ? { status: 'ok', value: val } : { status: 'not_found' };
    },
    set(service, account, value) {
      if (options.unavailable) return 'unavailable';
      map.set(`${service}:${account}`, value);
      return 'ok';
    },
  };
}

runCredentialStoreConformance(
  (dir) => createCredentialStore({ dataDir: dir, keyBackend: 'key-file', limits: TEST_LIMITS }),
  'lifecycle FileCredentialStore (key-file)',
);

const dirKeyrings = new Map<string, ReturnType<typeof makeMemoryKeyring>>();

runCredentialStoreConformance(
  (dir) => {
    const existing = dirKeyrings.get(dir) ?? makeMemoryKeyring('macos-keychain');
    dirKeyrings.set(dir, existing);
    return createCredentialStore({
      dataDir: dir,
      keyring: existing,
      keyBackend: 'auto',
      limits: TEST_LIMITS,
    });
  },
  'lifecycle FileCredentialStore (OS keyring)',
);

describe('FileCredentialStore durability, concurrency, key backends, and secrecy', () => {
  test('crash between two writes preserves rotated refresh token and uncorrupted file', async () => {
    await withTempDir('olympus-creds-crash-', async (dir) => {
      const store1 = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      await store1.set('acct-1.oauth.refresh_token', 'rt-v1-secret', {
        provenance: 'publisher',
        client_id: 'cid-1',
        account_id: 'acct-1',
      });
      await store1.set('acct-1.oauth.access_token', 'at-v1-secret', {
        provenance: 'publisher',
        client_id: 'cid-1',
        account_id: 'acct-1',
      });

      // Simulate a crash during the second write after temp fsync, before atomic rename.
      let writeCount = 0;
      const crashingStore = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
        onBeforeAtomicRename: () => {
          writeCount += 1;
          if (writeCount === 2) throw new Error('simulated_crash_before_rename');
        },
      });

      await expect(
        crashingStore.withRefreshLock('acct-1', async () => {
          await crashingStore.set('acct-1.oauth.refresh_token', 'rt-v2-rotated', {
            provenance: 'publisher',
            client_id: 'cid-1',
            account_id: 'acct-1',
          });
          await crashingStore.set('acct-1.oauth.access_token', 'at-v2-new', {
            provenance: 'publisher',
            client_id: 'cid-1',
            account_id: 'acct-1',
          });
        }),
      ).rejects.toThrow('simulated_crash_before_rename');

      const files = readdirSync(dir);
      expect(files.some((f) => f.startsWith('credentials.enc.tmp.'))).toBe(true);

      const recovered = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      const rt = await recovered.get('acct-1.oauth.refresh_token');
      const at = await recovered.get('acct-1.oauth.access_token');
      expect(rt?.secret).toBe('rt-v2-rotated');
      expect(at?.secret).toBe('at-v1-secret');

      const rawEnc = readFileSync(join(dir, 'credentials.enc'), 'utf8');
      expect(rawEnc).not.toContain('rt-v2-rotated');
      expect(rawEnc).not.toContain('at-v1-secret');
      expect(statSync(join(dir, 'credentials.enc')).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'credentials.key')).mode & 0o777).toBe(0o600);

      await recovered.set('acct-1.oauth.access_token', 'at-v2-new', {
        provenance: 'publisher',
        account_id: 'acct-1',
      });
      expect((await recovered.get('acct-1.oauth.access_token'))?.secret).toBe('at-v2-new');
    });
  });

  test('two refreshes on one account serialize; distinct accounts run concurrently', async () => {
    await withTempDir('olympus-creds-race-', async (dir) => {
      const store = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      await store.set('acct-race.oauth.refresh_token', 'rt-initial', {
        account_id: 'acct-race',
        expires_at: 100,
      });
      await store.set('acct-race.oauth.access_token', 'at-initial', {
        account_id: 'acct-race',
        expires_at: 100,
      });

      let providerCalls = 0;
      const refreshOnce = (nowMs: number) =>
        store.withRefreshLock('acct-race', async () => {
          const current = await store.get('acct-race.oauth.access_token');
          if (current?.metadata?.expires_at && current.metadata.expires_at > nowMs) {
            return { token: current.secret, refreshed: false };
          }
          providerCalls += 1;
          await new Promise<void>((r) => setTimeout(r, 10));
          const nextRt = `rt-rotated-${providerCalls}`;
          const nextAt = `at-rotated-${providerCalls}`;
          await store.set('acct-race.oauth.refresh_token', nextRt, {
            account_id: 'acct-race',
            expires_at: nowMs + 60_000,
          });
          await store.set('acct-race.oauth.access_token', nextAt, {
            account_id: 'acct-race',
            expires_at: nowMs + 60_000,
          });
          return { token: nextAt, refreshed: true };
        });

      const [r1, r2] = await Promise.all([refreshOnce(200), refreshOnce(200)]);
      expect(providerCalls).toBe(1);
      expect(r1).toEqual({ token: 'at-rotated-1', refreshed: true });
      expect(r2).toEqual({ token: 'at-rotated-1', refreshed: false });
      expect((await store.get('acct-race.oauth.refresh_token'))?.secret).toBe('rt-rotated-1');

      await expect(
        store.withRefreshLock('acct-race', async () => {
          throw new Error('transient_refresh_failure');
        }),
      ).rejects.toThrow('transient_refresh_failure');
      const afterFail = await store.withRefreshLock('acct-race', async () => 'recovered');
      expect(afterFail).toBe('recovered');

      let releaseA!: () => void;
      const gateA = new Promise<void>((r) => {
        releaseA = r;
      });
      let bFinishedWhileAHeld = false;

      const pA = store.withRefreshLock('acct-a', async () => {
        await store.set('acct-a.token', 'val-a');
        await gateA;
      });
      const pB = store.withRefreshLock('acct-b', async () => {
        await store.set('acct-b.token', 'val-b');
        bFinishedWhileAHeld = true;
        releaseA();
      });
      await Promise.all([pA, pB]);
      expect(bFinishedWhileAHeld).toBe(true);
      expect((await store.get('acct-a.token'))?.secret).toBe('val-a');
      expect((await store.get('acct-b.token'))?.secret).toBe('val-b');
    });
  });

  test('wrong key, tampered envelope, and unsafe permissions fail closed', async () => {
    await withTempDir('olympus-creds-wrongkey-', async (dir) => {
      const store1 = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      const secretVal = 'super-sensitive-oauth-refresh-987654321';
      await store1.set('acct-sec.token', secretVal);
      const originalEnc = readFileSync(join(dir, 'credentials.enc'), 'utf8');
      const originalKey = readFileSync(join(dir, 'credentials.key'), 'utf8');

      const wrongKeyB64 = randomBytes(32).toString('base64');
      writeFileSync(join(dir, 'credentials.key'), `${wrongKeyB64}\n`, { mode: 0o600 });

      const store2 = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      let caught: unknown;
      try {
        await store2.get('acct-sec.token');
      } catch (err) {
        caught = err;
      }
      expect(caught instanceof CredentialStoreError).toBe(true);
      expect((caught as CredentialStoreError).code).toBe('credentials_decrypt_failed');
      expect((caught as Error).message).not.toContain(secretVal);
      expect((caught as Error).message).not.toContain(wrongKeyB64);

      await expect(store2.set('acct-sec.other', 'new-val')).rejects.toThrow(
        'credentials_decrypt_failed',
      );
      await expect(store2.delete('acct-sec.token')).rejects.toThrow('credentials_decrypt_failed');
      expect(readFileSync(join(dir, 'credentials.enc'), 'utf8')).toBe(originalEnc);

      writeFileSync(join(dir, 'credentials.key'), originalKey, { mode: 0o600 });
      const parsed = JSON.parse(originalEnc) as Record<string, unknown>;
      parsed.ciphertext = Buffer.from('tampered-bytes').toString('base64');
      writeFileSync(join(dir, 'credentials.enc'), JSON.stringify(parsed), { mode: 0o600 });
      await expect(store2.get('acct-sec.token')).rejects.toThrow('credentials_decrypt_failed');

      writeFileSync(join(dir, 'credentials.enc'), originalEnc, { mode: 0o600 });
      chmodSync(join(dir, 'credentials.key'), 0o644);
      await expect(store2.get('acct-sec.token')).rejects.toThrow('credentials_path_unsafe');
      chmodSync(join(dir, 'credentials.key'), 0o600);
      expect((await store2.get('acct-sec.token'))?.secret).toBe(secretVal);

      const linkDir = join(dir, 'sym');
      mkdirSync(linkDir, { mode: 0o700 });
      writeFileSync(join(linkDir, 'credentials.enc'), originalEnc, { mode: 0o600 });
      symlinkSync(join(dir, 'credentials.key'), join(linkDir, 'credentials.key'));
      const symStore = createCredentialStore({
        dataDir: linkDir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      await expect(symStore.get('acct-sec.token')).rejects.toThrow('credentials_path_unsafe');
    });
  });

  test('key backend order: OS keyring -> systemd encrypted credential -> 0600 file', async () => {
    await withTempDir('olympus-creds-order-', async (dir) => {
      const d1 = join(dir, 'keyring');
      const kr = makeMemoryKeyring('linux-secret-service');
      const s1 = createCredentialStore({
        dataDir: d1,
        keyring: kr,
        keyBackend: 'auto',
        limits: TEST_LIMITS,
      });
      await s1.set('svc.api_key', 'kr-secret-val');
      expect(existsSync(join(d1, 'credentials.key'))).toBe(false);
      const env1 = JSON.parse(readFileSync(join(d1, 'credentials.enc'), 'utf8')) as {
        key_backend: string;
      };
      expect(env1.key_backend).toBe('linux-secret-service');
      const s1Reopen = createCredentialStore({
        dataDir: d1,
        keyring: kr,
        keyBackend: 'auto',
        limits: TEST_LIMITS,
      });
      expect((await s1Reopen.get('svc.api_key'))?.secret).toBe('kr-secret-val');

      const d2 = join(dir, 'systemd');
      const sdDir = join(dir, 'run-creds');
      mkdirSync(sdDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(sdDir, 'olympus-credentials.key'), randomBytes(32), { mode: 0o400 });
      const unavailableKr = makeMemoryKeyring('linux-secret-service', { unavailable: true });
      const s2 = createCredentialStore({
        dataDir: d2,
        keyring: unavailableKr,
        systemdCredentialsDir: sdDir,
        keyBackend: 'auto',
        limits: TEST_LIMITS,
      });
      await s2.set('svc.api_key', 'sd-secret-val');
      expect(existsSync(join(d2, 'credentials.key'))).toBe(false);
      const env2 = JSON.parse(readFileSync(join(d2, 'credentials.enc'), 'utf8')) as {
        key_backend: string;
      };
      expect(env2.key_backend).toBe('systemd-cred');
      const s2Reopen = createCredentialStore({
        dataDir: d2,
        keyring: unavailableKr,
        systemdCredentialsDir: sdDir,
        keyBackend: 'auto',
        limits: TEST_LIMITS,
      });
      expect((await s2Reopen.get('svc.api_key'))?.secret).toBe('sd-secret-val');

      const d3 = join(dir, 'file-fallback');
      const s3 = createCredentialStore({
        dataDir: d3,
        keyring: unavailableKr,
        systemdCredentialsDir: join(dir, 'absent-sd'),
        keyBackend: 'auto',
        limits: TEST_LIMITS,
      });
      await s3.set('svc.api_key', 'file-secret-val');
      expect(existsSync(join(d3, 'credentials.key'))).toBe(true);
      expect(statSync(join(d3, 'credentials.key')).mode & 0o777).toBe(0o600);
      const env3 = JSON.parse(readFileSync(join(d3, 'credentials.enc'), 'utf8')) as {
        key_backend: string;
      };
      expect(env3.key_backend).toBe('key-file');
    });
  });

  test('never prints or logs secret values', async () => {
    await withTempDir('olympus-creds-nolog-', async (dir) => {
      const logs: string[] = [];
      const origLog = console.log;
      const origWarn = console.warn;
      const origErr = console.error;
      console.log = (...args: unknown[]) => {
        logs.push(args.join(' '));
      };
      console.warn = (...args: unknown[]) => {
        logs.push(args.join(' '));
      };
      console.error = (...args: unknown[]) => {
        logs.push(args.join(' '));
      };
      try {
        const store = createCredentialStore({
          dataDir: dir,
          keyBackend: 'key-file',
          limits: TEST_LIMITS,
        });
        await store.set('acct-quiet.token', 'DO_NOT_LOG_THIS_SECRET_42');
        await store.get('acct-quiet.token');
        await store.listKeys();
        await store.delete('acct-quiet.token');
      } finally {
        console.log = origLog;
        console.warn = origWarn;
        console.error = origErr;
      }
      expect(logs).toHaveLength(0);
    });
  });

  test('short writes never truncate credentials.enc and dir fsync failure reports error', async () => {
    await withTempDir('olympus-creds-durability-', async (dir) => {
      const store = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      await store.set('acct-1.oauth.refresh_token', 'rt-good-v1');

      // 1. Partial writes that make progress complete the full envelope.
      let writeCalls = 0;
      const chunkedStore = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
        io: {
          writeSync(fd, buf, offset, length, pos) {
            writeCalls += 1;
            const step = Math.min(length, 16);
            return writeSync(fd, buf, offset, step, pos);
          },
        },
      });
      await chunkedStore.set('acct-1.oauth.refresh_token', 'rt-good-v2');
      expect(writeCalls).toBeGreaterThan(2);
      expect((await store.get('acct-1.oauth.refresh_token'))?.secret).toBe('rt-good-v2');

      // 2. A short write that stops making progress fails and leaves credentials.enc intact.
      const beforeShort = readFileSync(join(dir, 'credentials.enc'), 'utf8');
      let shortCalls = 0;
      const shortWriteStore = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
        io: {
          writeSync(fd, buf, offset, length, pos) {
            shortCalls += 1;
            if (shortCalls === 1) {
              return writeSync(fd, buf, offset, Math.min(length, 12), pos);
            }
            return 0;
          },
        },
      });
      await expect(
        shortWriteStore.set('acct-1.oauth.refresh_token', 'rt-truncated'),
      ).rejects.toThrow('credentials_write_failed');
      expect(readFileSync(join(dir, 'credentials.enc'), 'utf8')).toBe(beforeShort);
      expect((await store.get('acct-1.oauth.refresh_token'))?.secret).toBe('rt-good-v2');

      // 3. A directory fsync failure reports error instead of silently succeeding.
      const dirFds = new Set<number>();
      const dirFsyncFailStore = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
        io: {
          openSync(path, flags, mode) {
            const fd = mode !== undefined ? openSync(path, flags, mode) : openSync(path, flags);
            if (path === dir) dirFds.add(fd);
            return fd;
          },
          fsyncSync(fd: number) {
            if (dirFds.has(fd)) {
              const err = new Error('injected_dir_fsync_eio') as NodeJS.ErrnoException;
              err.code = 'EIO';
              throw err;
            }
            fsyncSync(fd);
          },
          closeSync(fd: number) {
            dirFds.delete(fd);
            closeSync(fd);
          },
        },
      });
      await expect(
        dirFsyncFailStore.set('acct-1.oauth.refresh_token', 'rt-dir-fsync-fail'),
      ).rejects.toThrow('injected_dir_fsync_eio');
    });
  });

  test('refresh lock serializes across instances, across processes, and reclaims stale locks', async () => {
    await withTempDir('olympus-creds-xlock-', async (dir) => {
      const storeA = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      const storeB = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });

      await storeA.set('acct-x.oauth.refresh_token', 'rt-init', {
        account_id: 'acct-x',
        expires_at: 100,
      });
      await storeA.set('acct-x.oauth.access_token', 'at-init', {
        account_id: 'acct-x',
        expires_at: 100,
      });

      const events: string[] = [];
      let providerCalls = 0;
      const runRefresh = (store: typeof storeA, label: string) =>
        store.withRefreshLock('acct-x', async () => {
          events.push(`start-${label}`);
          const current = await store.get('acct-x.oauth.access_token');
          if (current?.metadata?.expires_at && current.metadata.expires_at > 200) {
            events.push(`end-${label}`);
            return { token: current.secret, refreshed: false };
          }
          providerCalls += 1;
          await new Promise<void>((r) => setTimeout(r, 25));
          await store.set('acct-x.oauth.refresh_token', `rt-${providerCalls}`, {
            account_id: 'acct-x',
            expires_at: 60_200,
          });
          await store.set('acct-x.oauth.access_token', `at-${providerCalls}`, {
            account_id: 'acct-x',
            expires_at: 60_200,
          });
          events.push(`end-${label}`);
          return { token: `at-${providerCalls}`, refreshed: true };
        });

      const [rA, rB] = await Promise.all([runRefresh(storeA, 'A'), runRefresh(storeB, 'B')]);
      expect(providerCalls).toBe(1);
      expect(events).toEqual(['start-A', 'end-A', 'start-B', 'end-B']);
      expect(rA).toEqual({ token: 'at-1', refreshed: true });
      expect(rB).toEqual({ token: 'at-1', refreshed: false });

      // Concurrent writes from two distinct instances do not lose updates.
      await Promise.all([
        storeA.set('acct-w1.token', 'w1-val'),
        storeB.set('acct-w2.token', 'w2-val'),
      ]);
      expect((await storeA.get('acct-w1.token'))?.secret).toBe('w1-val');
      expect((await storeB.get('acct-w2.token'))?.secret).toBe('w2-val');

      // Stale lock left by a dead PID is reclaimed cleanly.
      const staleHash = createHash('sha256').update('acct-stale', 'utf8').digest('hex');
      const staleLockPath = `${storeA.credentialsPath}.refresh.${staleHash}.lock`;
      writeFileSync(staleLockPath, '999999\n', { mode: 0o600 });
      const reclaimed = await storeA.withRefreshLock('acct-stale', async () => 'reclaimed');
      expect(reclaimed).toBe('reclaimed');
      expect(existsSync(staleLockPath)).toBe(false);

      // Two separate OS processes racing on the same file serialize via the file lock.
      const modUrl = new URL('../src/credentials.ts', import.meta.url).href;
      const limitsUrl = new URL('../../memory-core/src/limits.ts', import.meta.url).href;
      const logPath = join(dir, 'proc-events.log');
      const script = [
        `import { appendFileSync } from 'node:fs';`,
        `import { mergeLimitsOverrides } from ${JSON.stringify(limitsUrl)};`,
        `import { createCredentialStore } from ${JSON.stringify(modUrl)};`,
        `const id = process.argv[1];`,
        `const store = createCredentialStore({`,
        `  dataDir: ${JSON.stringify(dir)},`,
        `  keyBackend: 'key-file',`,
        `  limits: mergeLimitsOverrides(undefined).values,`,
        `});`,
        `await store.withRefreshLock('acct-proc', async () => {`,
        `  appendFileSync(${JSON.stringify(logPath)}, 'start:' + id + '\\n');`,
        `  await new Promise((r) => setTimeout(r, 40));`,
        `  appendFileSync(${JSON.stringify(logPath)}, 'end:' + id + '\\n');`,
        `});`,
      ].join('\n');
      const runChild = (id: string): Promise<number> =>
        new Promise((resolveExit, rejectExit) => {
          const child = spawn(process.execPath, ['-e', script, id], { stdio: 'pipe' });
          child.on('error', rejectExit);
          child.on('exit', (code) => resolveExit(code ?? 1));
        });
      const [code1, code2] = await Promise.all([runChild('p1'), runChild('p2')]);
      expect(code1).toBe(0);
      expect(code2).toBe(0);
      const lines = readFileSync(logPath, 'utf8').trim().split('\n');
      expect(lines.length).toBe(4);
      const firstId = lines[0]!.split(':')[1];
      const secondId = lines[2]!.split(':')[1];
      expect(lines[1]).toBe(`end:${firstId}`);
      expect(lines[3]).toBe(`end:${secondId}`);
      expect(firstId).not.toBe(secondId);
    });
  });

  test('prototype keys are never treated as credentials and long valid keys work', async () => {
    await withTempDir('olympus-creds-proto-', async (dir) => {
      const store = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        limits: TEST_LIMITS,
      });
      await store.set('acct-1.token', 'real-secret-value');

      expect(await store.get('constructor')).toBeNull();
      expect(await store.get('toString')).toBeNull();
      expect(await store.get('valueOf')).toBeNull();
      expect(await store.delete('constructor')).toBe(false);
      expect(await store.delete('toString')).toBe(false);
      expect((await store.get('acct-1.token'))?.secret).toBe('real-secret-value');

      const longKey = `acct.${'k'.repeat(220)}`;
      await store.set(longKey, 'long-key-secret');
      expect((await store.get(longKey))?.secret).toBe('long-key-secret');
    });
  });
});
