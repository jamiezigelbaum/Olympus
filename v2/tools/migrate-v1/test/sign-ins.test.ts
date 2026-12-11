import { strict as assert } from 'node:assert';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCredentialStore } from '@olympus/lifecycle';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { oauthClientSecretKey, oauthRefreshKey } from '@olympus/memory-core/connectors/oauth';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { describe, test, withTempDir } from '../../../testkit.ts';
import { copyV1OAuthSignIns } from '../src/write/sign-ins.ts';

function writeV1SecretsFixture(
  configDir: string,
  secrets: Record<string, string>,
  handles: unknown[],
): void {
  mkdirSync(configDir, { recursive: true });
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify({ version: 1, secrets });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const payload = {
    version: 1,
    algorithm: 'aes-256-gcm',
    kdf: 'local-random-key',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
  writeFileSync(join(configDir, 'secrets.key'), key.toString('base64'));
  writeFileSync(join(configDir, 'secrets.enc'), JSON.stringify(payload));
  writeFileSync(join(configDir, 'handles.json'), JSON.stringify({ version: 1, handles }));
}

describe('copyV1OAuthSignIns (R24f)', () => {
  test('transfers v1 OAuth2 refresh tokens & app credentials into v2 CredentialStore for migrated accounts', async () => {
    await withTempDir('v2-signin-copy-', async (dir) => {
      const v1Cfg = join(dir, 'v1-config');
      const v2Data = join(dir, 'v2-data');
      mkdirSync(v2Data, { recursive: true });

      writeV1SecretsFixture(
        v1Cfg,
        {
          'gmail.client_id': 'g-cid-123',
          'gmail.refresh': 'g-rt-456',
          'dropbox.client_id': 'd-cid-123',
          'dropbox.refresh': 'd-rt-456',
          'x.client_id': 'x-cid-123',
          'x.client_secret': 'x-sec-789',
          'x.refresh': 'x-rt-456',
        },
        [
          {
            handle: 'gmail.main',
            provider: 'gmail',
            oauth2Refresh: {
              tokenUrl: 'https://oauth2.googleapis.com/token',
              clientIdSecretRef: 'store:gmail.client_id',
              refreshTokenSecretRef: 'store:gmail.refresh',
            },
          },
          {
            handle: 'dropbox.main',
            provider: 'dropbox',
            oauth2Refresh: {
              tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
              clientIdSecretRef: 'store:dropbox.client_id',
              refreshTokenSecretRef: 'store:dropbox.refresh',
            },
          },
          {
            handle: 'x.bookmarks.main',
            provider: 'x',
            oauth2Refresh: {
              tokenUrl: 'https://api.x.com/2/oauth2/token',
              clientIdSecretRef: 'store:x.client_id',
              clientSecretSecretRef: 'store:x.client_secret',
              refreshTokenSecretRef: 'store:x.refresh',
            },
          },
        ],
      );

      const store = await openStore(v2Data, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const creds = await createCredentialStore({ dataDir: v2Data, limits: DEFAULT_LIMITS });
      try {
        const gAcct = await store.upsertAccount({
          source: 'gmail',
          external_account_id: 'main',
          display_name: 'gmail:main',
        });
        const dAcct = await store.upsertAccount({
          source: 'dropbox',
          external_account_id: 'main',
          display_name: 'dropbox:main',
        });
        const xAcct = await store.upsertAccount({
          source: 'x',
          external_account_id: 'main',
          display_name: 'x:main',
        });
        await store.updateAccountHealth(xAcct.id, {
          status: 'auth_error',
          last_error: 'auth_expired',
        });

        const res = await copyV1OAuthSignIns({
          ownerConfigDir: v1Cfg,
          store,
          credentials: creds,
        });

        assert.deepEqual([...res.copied].sort(), ['dropbox', 'gmail', 'x']);
        assert.equal(res.skipped.length, 0);

        const gRt = await creds.get(oauthRefreshKey(gAcct.id));
        assert.equal(gRt?.secret, 'g-rt-456');
        assert.equal(gRt?.metadata?.client_id, 'g-cid-123');
        assert.equal(await creds.get(oauthClientSecretKey(gAcct.id)), null);

        const dRt = await creds.get(oauthRefreshKey(dAcct.id));
        assert.equal(dRt?.secret, 'd-rt-456');
        assert.equal(dRt?.metadata?.client_id, 'd-cid-123');

        const xRt = await creds.get(oauthRefreshKey(xAcct.id));
        assert.equal(xRt?.secret, 'x-rt-456');
        const xSec = await creds.get(oauthClientSecretKey(xAcct.id));
        assert.equal(xSec?.secret, 'x-sec-789');

        const xAfter = (await store.listAccounts()).find((a) => a.id === xAcct.id);
        assert.equal(xAfter?.status, 'active');
      } finally {
        await store.close();
      }
    });
  });
});
