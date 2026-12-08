#!/usr/bin/env bun
/**
 * M0 Test 9 — Move Google (Gmail / Google Drive) OAuth2 sign-in from v1 to v2 `credentials.enc`.
 *
 * Reads v1's stored Google handle & secrets read-only, preserves provenance
 * (`publisher_web` with `exchange_via='publisher_endpoint'`, `publisher_desktop`
 * with shipped installed-app client secret, or `byo`), writes into v2
 * `credentials.enc`, refreshes under per-account lock, makes one cheap read-only
 * call (`/oauth2/v1/tokeninfo`), and optionally checks whether v1's untouched
 * refresh token still works after. Prints NO secret value.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CredentialsEncStore, type OAuth2CredentialEntry } from '../common/credentials-enc.ts';
import { assertValidResult } from '../common/validate-result.ts';
import { cheapBearerGet, refreshOAuthToken } from './oauth-helper.ts';
import { SIGNIN_PROBE_RESULT_SCHEMA, type SigninCode, type SigninMoveResult } from './schema.ts';
import {
  classifyGoogleProvenance,
  parseCommonCliArgs,
  readV1HandlesReadOnly,
  readV1SecretsFileReadOnly,
  readV1WorkerEnvReadOnly,
  resolveSecretRef,
  resolveV1Locations,
  V1_GOOGLE_DESKTOP_CLIENT_ID,
  V1_GOOGLE_DESKTOP_CLIENT_SECRET,
  V1_GOOGLE_PUBLISHER_EXCHANGE_REFRESH_URL,
  type V1Locations,
} from './v1-reader.ts';

export async function runMoveGoogle(options: {
  v1: V1Locations;
  v2Dir: string;
  checkV1After?: boolean;
  tokenUrlOverride?: string;
  publisherRefreshUrlOverride?: string;
  apiBaseOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<SigninMoveResult> {
  const handles = readV1HandlesReadOnly(options.v1);
  const googleHandle = handles.find((h) => h.provider === 'gmail' || h.provider === 'google_drive');
  const workerEnv = readV1WorkerEnvReadOnly(options.v1);
  const secretRead = readV1SecretsFileReadOnly(options.v1);

  if (!googleHandle) {
    return validate({
      source: 'google',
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

  if (googleHandle.sessionKind === 'service_account_jwt') {
    return validate({
      source: 'google',
      tested: false,
      moved_works: false,
      code: 'service_account_not_oauth',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'service_account',
      tied_to_v1_client_or_address: false,
    });
  }

  if (!secretRead.ok) {
    return validate({
      source: 'google',
      tested: false,
      moved_works: false,
      code: secretRead.code,
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'unknown',
      tied_to_v1_client_or_address: null,
    });
  }

  const clientId = resolveSecretRef(
    googleHandle.oauth2Refresh?.clientIdSecretRef,
    secretRead.secrets,
    workerEnv,
  );
  const clientIdSourceKey = googleHandle.oauth2Refresh?.clientIdSecretRef?.startsWith('store:')
    ? googleHandle.oauth2Refresh.clientIdSecretRef.slice('store:'.length).replace(/\.client_id$/, '.client_id_source')
    : undefined;
  const clientIdSource = clientIdSourceKey ? secretRead.secrets[clientIdSourceKey]?.trim() : undefined;
  const provenance = classifyGoogleProvenance(googleHandle, clientId, clientIdSource);
  const tiedToV1Address = provenance === 'publisher_web';

  const refreshToken = resolveSecretRef(
    googleHandle.oauth2Refresh?.refreshTokenSecretRef,
    secretRead.secrets,
    workerEnv,
  );
  const clientSecret =
    (clientId === V1_GOOGLE_DESKTOP_CLIENT_ID ? V1_GOOGLE_DESKTOP_CLIENT_SECRET : undefined)
    ?? resolveSecretRef(googleHandle.oauth2Refresh?.clientSecretSecretRef, secretRead.secrets, workerEnv);

  if (!clientId) {
    return validate({
      source: 'google',
      tested: false,
      moved_works: false,
      code: 'missing_client_id',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance,
      tied_to_v1_client_or_address: tiedToV1Address,
    });
  }
  if (!refreshToken) {
    return validate({
      source: 'google',
      tested: false,
      moved_works: false,
      code: 'missing_refresh_token',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance,
      tied_to_v1_client_or_address: tiedToV1Address,
    });
  }

  const tokenUrl = options.tokenUrlOverride ?? googleHandle.oauth2Refresh?.tokenUrl ?? 'https://oauth2.googleapis.com/token';
  const publisherRefreshUrl = options.publisherRefreshUrlOverride ?? V1_GOOGLE_PUBLISHER_EXCHANGE_REFRESH_URL;
  const apiBase = (options.apiBaseOverride ?? 'https://www.googleapis.com').replace(/\/+$/, '');
  const exchangeVia = provenance === 'publisher_web' ? ('publisher_endpoint' as const) : undefined;

  const store = new CredentialsEncStore({
    credentialsPath: join(options.v2Dir, 'credentials.enc'),
    keyFilePath: join(options.v2Dir, 'credentials.key'),
  });

  const entry: OAuth2CredentialEntry = {
    kind: 'oauth2',
    source: 'google',
    handle: googleHandle.handle,
    token_url: tokenUrl,
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    refresh_token: refreshToken,
    scopes: googleHandle.scopes ?? [],
    provenance: provenance === 'local_session' ? 'unknown' : provenance,
    ...(exchangeVia ? { exchange_via: exchangeVia } : {}),
    updated_at_ms: Date.now(),
  };

  try {
    store.setAccount('google.primary', entry);
  } catch {
    return validate({
      source: 'google',
      tested: true,
      moved_works: false,
      code: 'credentials_enc_write_failed',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance,
      tied_to_v1_client_or_address: tiedToV1Address,
    });
  }

  let rotatedRefreshToken = false;
  let accessToken: string | undefined;
  let refreshCode: SigninCode = 'ok';

  try {
    await store.withAccountLock('google.primary', async () => {
      const loaded = store.getAccount('google.primary');
      if (!loaded || loaded.kind !== 'oauth2') {
        refreshCode = 'credentials_enc_read_failed';
        return;
      }
      const refreshed = await refreshOAuthToken({
        tokenUrl: loaded.token_url,
        clientId: loaded.client_id,
        ...(loaded.client_secret ? { clientSecret: loaded.client_secret } : {}),
        refreshToken: loaded.refresh_token,
        ...(loaded.exchange_via ? { exchangeVia: loaded.exchange_via } : {}),
        publisherRefreshUrl,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      refreshCode = refreshed.code;
      if (!refreshed.ok || !refreshed.accessToken) return;
      if (refreshed.rotatedRefreshToken && refreshed.rotatedRefreshToken !== loaded.refresh_token) {
        rotatedRefreshToken = true;
        store.setAccount('google.primary', {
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
      source: 'google',
      tested: true,
      moved_works: false,
      code: refreshCode,
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: rotatedRefreshToken,
      provenance,
      tied_to_v1_client_or_address: tiedToV1Address,
    });
  }

  const probe = await cheapBearerGet({
    url: `${apiBase}/oauth2/v1/tokeninfo`,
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
      ...(exchangeVia ? { exchangeVia } : {}),
      publisherRefreshUrl,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    v1WorksAfter = v1Check.ok;
    v1AfterCode = v1Check.code;
  }

  return validate({
    source: 'google',
    tested: true,
    moved_works: probe.ok,
    code: probe.code,
    v1_works_after: v1WorksAfter,
    v1_after_code: v1AfterCode,
    rotated_refresh_token: rotatedRefreshToken,
    provenance,
    tied_to_v1_client_or_address: tiedToV1Address,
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
  const result = await runMoveGoogle({
    v1,
    v2Dir: cli.v2Dir,
    checkV1After: cli.checkV1After,
    ...(cli.extra['token-url'] ? { tokenUrlOverride: cli.extra['token-url'] } : {}),
    ...(cli.extra['publisher-refresh-url'] ? { publisherRefreshUrlOverride: cli.extra['publisher-refresh-url'] } : {}),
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
