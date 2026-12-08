#!/usr/bin/env bun
/**
 * M0 Test 9 — Move X (Twitter) OAuth2 sign-in from v1 to v2 `credentials.enc`.
 *
 * Reads v1's stored X sign-in read-only, writes it into v2 `credentials.enc`
 * (Plan section 3.3), refreshes under a per-account lock (writing & fsyncing
 * any rotated refresh token BEFORE using the new access token), makes one cheap
 * `GET /2/users/me` call, and optionally checks whether v1's untouched refresh
 * token still works after. Prints NO secret value.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CredentialsEncStore, type OAuth2CredentialEntry } from '../common/credentials-enc.ts';
import { assertValidResult } from '../common/validate-result.ts';
import { cheapBearerGet, refreshOAuthToken } from './oauth-helper.ts';
import { SIGNIN_PROBE_RESULT_SCHEMA, type SigninCode, type SigninMoveResult } from './schema.ts';
import {
  parseCommonCliArgs,
  readV1BrokerStateReadOnly,
  readV1HandlesReadOnly,
  readV1SecretsFileReadOnly,
  readV1WorkerEnvReadOnly,
  resolveSecretRef,
  resolveV1Locations,
  type V1Locations,
} from './v1-reader.ts';

export async function runMoveX(options: {
  v1: V1Locations;
  v2Dir: string;
  checkV1After?: boolean;
  tokenUrlOverride?: string;
  apiBaseOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<SigninMoveResult> {
  const handles = readV1HandlesReadOnly(options.v1);
  const xHandle = handles.find((h) => h.provider === 'x' || h.handle.startsWith('x.'));
  const brokerState = readV1BrokerStateReadOnly(options.v1);
  const workerEnv = readV1WorkerEnvReadOnly(options.v1);
  const secretRead = readV1SecretsFileReadOnly(options.v1);

  if (!xHandle) {
    return validate({
      source: 'x',
      tested: false,
      moved_works: false,
      code: 'not_configured',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'unknown',
      tied_to_v1_client_or_address: null,
    });
  }

  if (!secretRead.ok) {
    return validate({
      source: 'x',
      tested: false,
      moved_works: false,
      code: secretRead.code,
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'byo',
      tied_to_v1_client_or_address: null,
    });
  }

  const stateEntry = brokerState[xHandle.handle];
  if (stateEntry?.status === 'reauth_required') {
    return validate({
      source: 'x',
      tested: false,
      moved_works: false,
      code: 'reauth_required_in_v1',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'byo',
      tied_to_v1_client_or_address: null,
    });
  }

  const clientId =
    resolveSecretRef(xHandle.oauth2Refresh?.clientIdSecretRef, secretRead.secrets, workerEnv)
    ?? secretRead.secrets['x.personal.oauth.client_id']?.trim()
    ?? workerEnv.OLYMPUS_CREDENTIAL_X_BOOKMARKS_PERSONAL_OAUTH2_CLIENT_ID?.trim();
  const clientSecret =
    resolveSecretRef(xHandle.oauth2Refresh?.clientSecretSecretRef, secretRead.secrets, workerEnv)
    ?? secretRead.secrets['x.personal.oauth.client_secret']?.trim()
    ?? workerEnv.OLYMPUS_CREDENTIAL_X_BOOKMARKS_PERSONAL_OAUTH2_CLIENT_SECRET?.trim();
  const refreshToken =
    resolveSecretRef(xHandle.oauth2Refresh?.refreshTokenSecretRef, secretRead.secrets, workerEnv)
    ?? stateEntry?.refreshToken?.trim()
    ?? secretRead.secrets['x.personal.oauth.refresh_token']?.trim()
    ?? workerEnv.OLYMPUS_CREDENTIAL_X_BOOKMARKS_PERSONAL_OAUTH2_REFRESH_TOKEN?.trim();

  if (!clientId) {
    return validate({
      source: 'x',
      tested: false,
      moved_works: false,
      code: 'missing_client_id',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'byo',
      tied_to_v1_client_or_address: null,
    });
  }
  if (!refreshToken) {
    return validate({
      source: 'x',
      tested: false,
      moved_works: false,
      code: 'missing_refresh_token',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'byo',
      tied_to_v1_client_or_address: null,
    });
  }

  const tokenUrl = options.tokenUrlOverride ?? xHandle.oauth2Refresh?.tokenUrl ?? 'https://api.x.com/2/oauth2/token';
  const apiBase = (options.apiBaseOverride ?? 'https://api.x.com').replace(/\/+$/, '');
  const store = new CredentialsEncStore({
    credentialsPath: join(options.v2Dir, 'credentials.enc'),
    keyFilePath: join(options.v2Dir, 'credentials.key'),
  });

  const entry: OAuth2CredentialEntry = {
    kind: 'oauth2',
    source: 'x',
    handle: xHandle.handle,
    token_url: tokenUrl,
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    refresh_token: refreshToken,
    scopes: xHandle.scopes ?? ['tweet.read', 'users.read', 'bookmark.read', 'offline.access'],
    provenance: 'byo',
    updated_at_ms: Date.now(),
  };

  try {
    store.setAccount('x.primary', entry);
  } catch {
    return validate({
      source: 'x',
      tested: true,
      moved_works: false,
      code: 'credentials_enc_write_failed',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'byo',
      tied_to_v1_client_or_address: null,
    });
  }

  // Read back from credentials.enc and refresh under per-account lock.
  let rotatedRefreshToken = false;
  let accessToken: string | undefined;
  let refreshCode: SigninCode = 'ok';

  try {
    await store.withAccountLock('x.primary', async () => {
      const loaded = store.getAccount('x.primary');
      if (!loaded || loaded.kind !== 'oauth2') {
        refreshCode = 'credentials_enc_read_failed';
        return;
      }
      const refreshed = await refreshOAuthToken({
        tokenUrl: loaded.token_url,
        clientId: loaded.client_id,
        ...(loaded.client_secret ? { clientSecret: loaded.client_secret } : {}),
        refreshToken: loaded.refresh_token,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      refreshCode = refreshed.code;
      if (!refreshed.ok || !refreshed.accessToken) return;

      // Plan section 3.3: rotated refresh token is written and fsynced BEFORE
      // the new access token is used.
      if (refreshed.rotatedRefreshToken && refreshed.rotatedRefreshToken !== loaded.refresh_token) {
        rotatedRefreshToken = true;
        store.setAccount('x.primary', {
          ...loaded,
          refresh_token: refreshed.rotatedRefreshToken,
          updated_at_ms: Date.now(),
        });
      }
      accessToken = refreshed.accessToken;
    });
  } catch {
    refreshCode = 'credentials_enc_read_failed';
  }

  if (refreshCode !== 'ok' || !accessToken) {
    return validate({
      source: 'x',
      tested: true,
      moved_works: false,
      code: refreshCode,
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: rotatedRefreshToken,
      provenance: 'byo',
      tied_to_v1_client_or_address: false,
    });
  }

  const probe = await cheapBearerGet({
    url: `${apiBase}/2/users/me`,
    accessToken,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  let v1WorksAfter: boolean | null = null;
  let v1AfterCode: SigninCode | null = null;
  if (options.checkV1After !== false) {
    const v1Check = await refreshOAuthToken({
      tokenUrl,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      refreshToken,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    v1WorksAfter = v1Check.ok;
    v1AfterCode = v1Check.code;
  }

  return validate({
    source: 'x',
    tested: true,
    moved_works: probe.ok,
    code: probe.code,
    v1_works_after: v1WorksAfter,
    v1_after_code: v1AfterCode,
    rotated_refresh_token: rotatedRefreshToken,
    provenance: 'byo',
    tied_to_v1_client_or_address: false,
  });
}

function validate(result: SigninMoveResult): SigninMoveResult {
  assertValidResult(result, SIGNIN_PROBE_RESULT_SCHEMA);
  return result;
}

if (import.meta.main) {
  const cli = parseCommonCliArgs(process.argv.slice(2));
  const v1 = resolveV1Locations({
    ...(cli.configDir ? { configDir: cli.configDir } : {}),
    ...(cli.dataDir ? { dataDir: cli.dataDir } : {}),
    ...(cli.captureDir ? { captureDir: cli.captureDir } : {}),
    ...(cli.stateDir ? { stateDir: cli.stateDir } : {}),
  });
  const result = await runMoveX({
    v1,
    v2Dir: cli.v2Dir,
    checkV1After: cli.checkV1After,
    ...(cli.extra['token-url'] ? { tokenUrlOverride: cli.extra['token-url'] } : {}),
    ...(cli.extra['api-base'] ? { apiBaseOverride: cli.extra['api-base'] } : {}),
  });
  const text = JSON.stringify(result, null, 2) + '\n';
  if (cli.outPath) {
    mkdirSync(dirname(cli.outPath), { recursive: true });
    writeFileSync(cli.outPath, text, 'utf8');
  } else {
    process.stdout.write(text);
  }
}
