// CredentialStore contract conformance suite (Plan 3.3, R12).

import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import type { CredentialStore } from '../src/contracts/credential-store.ts';

export type CredentialStoreFactory = (
  dataDir: string,
) => CredentialStore | Promise<CredentialStore>;

export function runCredentialStoreConformance(
  makeStore: CredentialStoreFactory,
  label = 'CredentialStore',
): void {
  describe(`${label} conformance`, () => {
    test('set, get, and delete round-trip credentials with OAuth provenance metadata', async () => {
      await withTempDir('olympus-creds-rt-', async (dir) => {
        const store = await makeStore(dir);
        await store.set('acct-1.oauth.refresh_token', 'tok-secret-value', {
          provenance: 'publisher',
          client_id: 'client-123',
          account_id: 'acct-1',
        });

        const loaded = await store.get('acct-1.oauth.refresh_token');
        expect(loaded?.secret).toBe('tok-secret-value');
        expect(loaded?.metadata?.provenance).toBe('publisher');
        expect(loaded?.metadata?.client_id).toBe('client-123');

        const deleted = await store.delete('acct-1.oauth.refresh_token');
        expect(deleted).toBe(true);
        expect(await store.get('acct-1.oauth.refresh_token')).toBeNull();
      });
    });

    test('listKeys returns key names only and never exposes secret values', async () => {
      await withTempDir('olympus-creds-keys-', async (dir) => {
        const store = await makeStore(dir);
        await store.set('src.key_a', 'SUPER_SECRET_A');
        await store.set('src.key_b', 'SUPER_SECRET_B');
        await store.set('other.key_c', 'SUPER_SECRET_C');

        const filtered = await store.listKeys('src.');
        expect(filtered.includes('src.key_a')).toBe(true);
        expect(filtered.includes('src.key_b')).toBe(true);
        expect(filtered.includes('other.key_c')).toBe(false);
        expect(filtered.join(',')).not.toContain('SUPER_SECRET');
      });
    });

    test('stored credentials survive reopening on the same dataDir', async () => {
      await withTempDir('olympus-creds-reopen-', async (dir) => {
        const store1 = await makeStore(dir);
        await store1.set('acct-persist.token', 'persisted-value', { provenance: 'byo' });

        const store2 = await makeStore(dir);
        const loaded = await store2.get('acct-persist.token');
        expect(loaded?.secret).toBe('persisted-value');
        expect(loaded?.metadata?.provenance).toBe('byo');
      });
    });

    test('withRefreshLock serializes concurrent refreshes per account (R12)', async () => {
      await withTempDir('olympus-creds-lock-', async (dir) => {
        const store = await makeStore(dir);
        const events: string[] = [];

        const first = store.withRefreshLock('acct-1', async () => {
          events.push('start-1');
          await new Promise<void>((resolve) => queueMicrotask(resolve));
          events.push('end-1');
          return 'r1';
        });
        const second = store.withRefreshLock('acct-1', async () => {
          events.push('start-2');
          events.push('end-2');
          return 'r2';
        });

        const results = await Promise.all([first, second]);
        expect(results).toEqual(['r1', 'r2']);
        expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
      });
    });
  });
}
