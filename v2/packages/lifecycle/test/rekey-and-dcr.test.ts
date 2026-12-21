import { chmodSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import {
  beginOAuth2,
  completeOAuth2,
  refreshOAuth2TokenDetailed,
} from '@olympus/memory-core/connectors/oauth';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  createCredentialStore,
  type KeyringAdapter,
  rekeyCredentialStore,
} from '../src/credentials.ts';

function createMemoryKeyring(): KeyringAdapter {
  const map = new Map<string, string>();
  return {
    backend: 'macos-keychain',
    get(service, account) {
      const v = map.get(`${service}:${account}`);
      return v !== undefined ? { status: 'ok', value: v } : { status: 'not_found' };
    },
    set(service, account, value) {
      map.set(`${service}:${account}`, value);
      return 'ok';
    },
  };
}

describe('@olympus/lifecycle credential rekey & OAuth DCR', () => {
  test('rekeyCredentialStore migrates macos-keychain credentials.enc to 0600 key-file without data loss', async () => {
    await withTempDir('olympus-rekey-', async (dir) => {
      const dataDir = join(dir, 'data');
      const keyring = createMemoryKeyring();

      const initial = createCredentialStore({
        dataDir,
        limits: DEFAULT_LIMITS,
        keyBackend: 'keyring',
        keyring,
        platform: 'darwin',
      });
      await initial.set('acct-1.oauth.refresh_token', 'secret-refresh-token', {
        account_id: 'acct-1',
        client_id: 'client-abc',
      });
      await initial.set('surface_token:tok_1', '{"ok":true}');

      // Before rekey, key-file mode refuses the macos-keychain envelope.
      const beforeKeyFile = createCredentialStore({
        dataDir,
        limits: DEFAULT_LIMITS,
        keyBackend: 'key-file',
        platform: 'darwin',
      });
      await expect(beforeKeyFile.get('acct-1.oauth.refresh_token')).rejects.toThrow(
        'credentials_key_backend_mismatch',
      );

      // Rekey offline from macos-keychain -> key-file.
      const res = await rekeyCredentialStore({
        dataDir,
        limits: DEFAULT_LIMITS,
        toBackend: 'key-file',
        keyring,
        platform: 'darwin',
      });
      expect(res.changed).toBe(true);
      expect(res.previous_backend).toBe('macos-keychain');
      expect(res.new_backend).toBe('key-file');
      expect(res.record_count).toBe(2);

      // Re-running is idempotent.
      const res2 = await rekeyCredentialStore({
        dataDir,
        limits: DEFAULT_LIMITS,
        toBackend: 'key-file',
        keyring,
        platform: 'darwin',
      });
      expect(res2.changed).toBe(false);
      expect(res2.new_backend).toBe('key-file');

      // Now key-file mode decrypts every record without Keychain access.
      const afterKeyFile = createCredentialStore({
        dataDir,
        limits: DEFAULT_LIMITS,
        keyBackend: 'key-file',
        platform: 'darwin',
      });
      const rec = await afterKeyFile.get('acct-1.oauth.refresh_token');
      expect(rec?.secret).toBe('secret-refresh-token');
      expect(rec?.metadata?.client_id).toBe('client-abc');
      expect((await afterKeyFile.get('surface_token:tok_1'))?.secret).toBe('{"ok":true}');
      expect(statSync(join(dataDir, 'credentials.key')).mode & 0o777).toBe(0o600);
      chmodSync(join(dataDir, 'credentials.key'), 0o600);
    });
  });

  test('OAuth 2.1 + PKCE + DCR + RFC 8707 resource flow registers client, exchanges code, and refreshes with resource', async () => {
    const seen: {
      dcrBody?: Record<string, unknown>;
      tokenBodies: URLSearchParams[];
    } = { tokenBodies: [] };

    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (u.pathname === '/auth/register' && req.method === 'POST') {
          seen.dcrBody = JSON.parse(rawBody) as Record<string, unknown>;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ client_id: 'dcr-evernote-client-1' }));
          return;
        }
        if (u.pathname === '/auth/token' && req.method === 'POST') {
          const body = new URLSearchParams(rawBody);
          seen.tokenBodies.push(body);
          if (body.get('grant_type') === 'authorization_code') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'en-access-1',
                refresh_token: 'en-refresh-1',
                expires_in: 60,
              }),
            );
            return;
          }
          if (body.get('grant_type') === 'refresh_token') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'en-access-2',
                refresh_token: 'en-refresh-2',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const origin = `http://127.0.0.1:${port}`;
      const authSpec = {
        kind: 'oauth2' as const,
        authUrl: `${origin}/auth/authorize`,
        tokenUrl: `${origin}/auth/token`,
        registrationUrl: `${origin}/auth/register`,
        resource: 'https://mcp.evernote.com',
        scopes: ['read'],
        pkce: true,
        clientAuth: 'none' as const,
        dcr: true,
      };
      const begun = await beginOAuth2(authSpec, {
        redirectUri: 'http://127.0.0.1:41900/v1/sign-in/callback',
        limits: DEFAULT_LIMITS,
      });
      expect(begun.clientId).toBe('dcr-evernote-client-1');
      expect(seen.dcrBody?.scope).toBe('read');
      expect(seen.dcrBody?.token_endpoint_auth_method).toBe('none');
      const authUrl = new URL(begun.authorizeUrl);
      expect(authUrl.searchParams.get('client_id')).toBe('dcr-evernote-client-1');
      expect(authUrl.searchParams.get('resource')).toBe('https://mcp.evernote.com');
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

      await withTempDir('olympus-dcr-', async (dir) => {
        const creds = createCredentialStore({
          dataDir: join(dir, 'data'),
          limits: DEFAULT_LIMITS,
          keyBackend: 'key-file',
        });
        await completeOAuth2(authSpec, creds, 'acct-en', {
          code: 'code-123',
          redirectUri: 'http://127.0.0.1:41900/v1/sign-in/callback',
          codeVerifier: begun.codeVerifier,
          clientId: begun.clientId,
          provenance: 'publisher',
          limits: DEFAULT_LIMITS,
          nowMs: () => 1_000_000,
        });
        expect(seen.tokenBodies[0]?.get('client_id')).toBe('dcr-evernote-client-1');
        expect(seen.tokenBodies[0]?.get('resource')).toBe('https://mcp.evernote.com');

        const refreshed = await refreshOAuth2TokenDetailed(authSpec, creds, 'acct-en', {
          limits: DEFAULT_LIMITS,
          nowMs: () => 2_000_000,
          failedToken: 'en-access-1',
        });
        expect(refreshed.kind).toBe('ok');
        if (refreshed.kind === 'ok') expect(refreshed.token).toBe('en-access-2');
        expect(seen.tokenBodies[1]?.get('client_id')).toBe('dcr-evernote-client-1');
        expect(seen.tokenBodies[1]?.get('resource')).toBe('https://mcp.evernote.com');
      });
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
