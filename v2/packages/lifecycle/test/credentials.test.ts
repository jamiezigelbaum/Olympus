// CredentialStore conformance + crash/race/wrong-key/backend-precedence unit tests (Plan 3.3, R12).
// Runs on real files in temporary directories under both `bun test` and `node --test` via v2/testkit.ts.

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { runCredentialStoreConformance } from '../../memory-core/conformance/credential-store.ts';
import {
  CredentialStoreError,
  createCredentialStore,
  type KeyringAdapter,
} from '../src/credentials.ts';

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
  (dir) => createCredentialStore({ dataDir: dir, keyBackend: 'key-file' }),
  'lifecycle FileCredentialStore (key-file)',
);

const dirKeyrings = new Map<string, ReturnType<typeof makeMemoryKeyring>>();

runCredentialStoreConformance(
  (dir) => {
    const existing = dirKeyrings.get(dir) ?? makeMemoryKeyring('macos-keychain');
    dirKeyrings.set(dir, existing);
    return createCredentialStore({ dataDir: dir, keyring: existing, keyBackend: 'auto' });
  },
  'lifecycle FileCredentialStore (OS keyring)',
);

describe('FileCredentialStore durability, concurrency, key backends, and secrecy', () => {
  test('crash between the two writes preserves rotated refresh token and leaves credentials.enc uncorrupted', async () => {
    await withTempDir('olympus-creds-crash-', async (dir) => {
      const store1 = createCredentialStore({ dataDir: dir, keyBackend: 'key-file' });
      await store1.set('acct-1.oauth.refresh_token', 'rt-v1-secret', { provenance: 'publisher', client_id: 'cid-1', account_id: 'acct-1' });
      await store1.set('acct-1.oauth.access_token', 'at-v1-secret', { provenance: 'publisher', client_id: 'cid-1', account_id: 'acct-1' });

      // Simulate a process crash during the second write (access token) right after temp fsync, before atomic rename.
      let writeCount = 0;
      const crashingStore = createCredentialStore({
        dataDir: dir,
        keyBackend: 'key-file',
        onBeforeAtomicRename: () => {
          writeCount += 1;
          if (writeCount === 2) throw new Error('simulated_crash_before_rename');
        },
      });

      await expect(
        crashingStore.withRefreshLock('acct-1', async () => {
          // Write 1: rotated refresh token is written and fsynced FIRST.
          await crashingStore.set('acct-1.oauth.refresh_token', 'rt-v2-rotated', {
            provenance: 'publisher',
            client_id: 'cid-1',
            account_id: 'acct-1',
          });
          // Write 2: access token write crashes after temp file fsync, before rename.
          await crashingStore.set('acct-1.oauth.access_token', 'at-v2-new', {
            provenance: 'publisher',
            client_id: 'cid-1',
            account_id: 'acct-1',
          });
        }),
      ).rejects.toThrow('simulated_crash_before_rename');

      // An orphaned temp file remains on disk (just like SIGKILL), while credentials.enc is intact.
      const files = readdirSync(dir);
      expect(files.some((f) => f.startsWith('credentials.enc.tmp.'))).toBe(true);

      // Reopen a fresh store instance after the crash.
      const recovered = createCredentialStore({ dataDir: dir, keyBackend: 'key-file' });
      const rt = await recovered.get('acct-1.oauth.refresh_token');
      const at = await recovered.get('acct-1.oauth.access_token');
      expect(rt?.secret).toBe('rt-v2-rotated');
      expect(at?.secret).toBe('at-v1-secret');

      // Raw file on disk never contains plaintext secret values and stays 0600.
      const rawEnc = readFileSync(join(dir, 'credentials.enc'), 'utf8');
      expect(rawEnc).not.toContain('rt-v2-rotated');
      expect(rawEnc).not.toContain('at-v1-secret');
      expect(statSync(join(dir, 'credentials.enc')).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'credentials.key')).mode & 0o777).toBe(0o600);

      // Subsequent writes succeed cleanly.
      await recovered.set('acct-1.oauth.access_token', 'at-v2-new', { provenance: 'publisher', account_id: 'acct-1' });
      expect((await recovered.get('acct-1.oauth.access_token'))?.secret).toBe('at-v2-new');
    });
  });

  test('two refreshes racing on one account serialize; distinct accounts run concurrently without clobbering', async () => {
    await withTempDir('olympus-creds-race-', async (dir) => {
      const store = createCredentialStore({ dataDir: dir, keyBackend: 'key-file' });
      await store.set('acct-race.oauth.refresh_token', 'rt-initial', { account_id: 'acct-race', expires_at: 100 });
      await store.set('acct-race.oauth.access_token', 'at-initial', { account_id: 'acct-race', expires_at: 100 });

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
          await store.set('acct-race.oauth.refresh_token', nextRt, { account_id: 'acct-race', expires_at: nowMs + 60_000 });
          await store.set('acct-race.oauth.access_token', nextAt, { account_id: 'acct-race', expires_at: nowMs + 60_000 });
          return { token: nextAt, refreshed: true };
        });

      const [r1, r2] = await Promise.all([refreshOnce(200), refreshOnce(200)]);
      expect(providerCalls).toBe(1);
      expect(r1).toEqual({ token: 'at-rotated-1', refreshed: true });
      expect(r2).toEqual({ token: 'at-rotated-1', refreshed: false });
      expect((await store.get('acct-race.oauth.refresh_token'))?.secret).toBe('rt-rotated-1');

      // Throwing inside withRefreshLock releases the lock for the next waiter.
      await expect(
        store.withRefreshLock('acct-race', async () => {
          throw new Error('transient_refresh_failure');
        }),
      ).rejects.toThrow('transient_refresh_failure');
      const afterFail = await store.withRefreshLock('acct-race', async () => 'recovered');
      expect(afterFail).toBe('recovered');

      // Distinct accounts run their refresh locks concurrently and concurrent writes do not lose data.
      let releaseA!: () => void;
      const gateA = new Promise<void>((r) => { releaseA = r; });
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

  test('wrong key, missing key, tampered envelope, and unsafe permissions fail closed without overwriting', async () => {
    await withTempDir('olympus-creds-wrongkey-', async (dir) => {
      const store1 = createCredentialStore({ dataDir: dir, keyBackend: 'key-file' });
      const secretVal = 'super-sensitive-oauth-refresh-987654321';
      await store1.set('acct-sec.token', secretVal);
      const originalEnc = readFileSync(join(dir, 'credentials.enc'), 'utf8');
      const originalKey = readFileSync(join(dir, 'credentials.key'), 'utf8');

      // Replace wrapping key with a different random 32-byte key.
      const wrongKeyB64 = randomBytes(32).toString('base64');
      writeFileSync(join(dir, 'credentials.key'), `${wrongKeyB64}\n`, { mode: 0o600 });

      const store2 = createCredentialStore({ dataDir: dir, keyBackend: 'key-file' });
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

      // set() and delete() also fail closed and never clobber credentials.enc.
      await expect(store2.set('acct-sec.other', 'new-val')).rejects.toThrow('credentials_decrypt_failed');
      await expect(store2.delete('acct-sec.token')).rejects.toThrow('credentials_decrypt_failed');
      expect(readFileSync(join(dir, 'credentials.enc'), 'utf8')).toBe(originalEnc);

      // Tampering with key_backend header fails AAD/backend check even with original key restored.
      writeFileSync(join(dir, 'credentials.key'), originalKey, { mode: 0o600 });
      const parsed = JSON.parse(originalEnc) as Record<string, unknown>;
      parsed.ciphertext = Buffer.from('tampered-bytes').toString('base64');
      writeFileSync(join(dir, 'credentials.enc'), JSON.stringify(parsed), { mode: 0o600 });
      await expect(store2.get('acct-sec.token')).rejects.toThrow('credentials_decrypt_failed');

      // Restore valid envelope, then test unsafe permissions (0644) and symlink refusal.
      writeFileSync(join(dir, 'credentials.enc'), originalEnc, { mode: 0o600 });
      chmodSync(join(dir, 'credentials.key'), 0o644);
      await expect(store2.get('acct-sec.token')).rejects.toThrow('credentials_path_unsafe');
      chmodSync(join(dir, 'credentials.key'), 0o600);
      expect((await store2.get('acct-sec.token'))?.secret).toBe(secretVal);

      // Symlink as key file is rejected.
      const linkDir = join(dir, 'sym');
      mkdirSync(linkDir, { mode: 0o700 });
      writeFileSync(join(linkDir, 'credentials.enc'), originalEnc, { mode: 0o600 });
      symlinkSync(join(dir, 'credentials.key'), join(linkDir, 'credentials.key'));
      const symStore = createCredentialStore({ dataDir: linkDir, keyBackend: 'key-file' });
      await expect(symStore.get('acct-sec.token')).rejects.toThrow('credentials_path_unsafe');
    });
  });

  test('key backend resolution order: OS keyring -> systemd encrypted credential -> 0600 key file', async () => {
    await withTempDir('olympus-creds-order-', async (dir) => {
      // 1. OS keyring wins when available (no credentials.key written to disk).
      const d1 = join(dir, 'keyring');
      const kr = makeMemoryKeyring('linux-secret-service');
      const s1 = createCredentialStore({ dataDir: d1, keyring: kr, keyBackend: 'auto' });
      await s1.set('svc.api_key', 'kr-secret-val');
      expect(existsSync(join(d1, 'credentials.key'))).toBe(false);
      expect((JSON.parse(readFileSync(join(d1, 'credentials.enc'), 'utf8')) as { key_backend: string }).key_backend).toBe('linux-secret-service');
      expect((await createCredentialStore({ dataDir: d1, keyring: kr, keyBackend: 'auto' }).get('svc.api_key'))?.secret).toBe('kr-secret-val');

      // 2. When OS keyring is unavailable, systemd encrypted credential is used next (raw 32-byte key).
      const d2 = join(dir, 'systemd');
      const sdDir = join(dir, 'run-creds');
      mkdirSync(sdDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(sdDir, 'olympus-credentials.key'), randomBytes(32), { mode: 0o400 });
      const unavailableKr = makeMemoryKeyring('linux-secret-service', { unavailable: true });
      const s2 = createCredentialStore({ dataDir: d2, keyring: unavailableKr, systemdCredentialsDir: sdDir, keyBackend: 'auto' });
      await s2.set('svc.api_key', 'sd-secret-val');
      expect(existsSync(join(d2, 'credentials.key'))).toBe(false);
      expect((JSON.parse(readFileSync(join(d2, 'credentials.enc'), 'utf8')) as { key_backend: string }).key_backend).toBe('systemd-cred');
      expect((await createCredentialStore({ dataDir: d2, keyring: unavailableKr, systemdCredentialsDir: sdDir, keyBackend: 'auto' }).get('svc.api_key'))?.secret).toBe('sd-secret-val');

      // 3. When neither keyring nor systemd credential is available, falls back to 0600 key file.
      const d3 = join(dir, 'file-fallback');
      const s3 = createCredentialStore({ dataDir: d3, keyring: unavailableKr, systemdCredentialsDir: join(dir, 'absent-sd'), keyBackend: 'auto' });
      await s3.set('svc.api_key', 'file-secret-val');
      expect(existsSync(join(d3, 'credentials.key'))).toBe(true);
      expect(statSync(join(d3, 'credentials.key')).mode & 0o777).toBe(0o600);
      expect((JSON.parse(readFileSync(join(d3, 'credentials.enc'), 'utf8')) as { key_backend: string }).key_backend).toBe('key-file');
    });
  });

  test('never prints or logs secret values', async () => {
    await withTempDir('olympus-creds-nolog-', async (dir) => {
      const logs: string[] = [];
      const origLog = console.log;
      const origWarn = console.warn;
      const origErr = console.error;
      console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
      console.warn = (...args: unknown[]) => { logs.push(args.join(' ')); };
      console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
      try {
        const store = createCredentialStore({ dataDir: dir, keyBackend: 'key-file' });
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
});
