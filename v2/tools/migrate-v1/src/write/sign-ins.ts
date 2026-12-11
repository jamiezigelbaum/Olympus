// R24f: Read-only v1 OAuth2 sign-in transfer from v1 handles.json + secrets.enc/secrets.key
// into v2 CredentialStore, mapped to exact migrated account IDs. Never logs or returns secret values.

import { createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Account, CredentialStore, Store } from '@olympus/memory-core';
import { oauthClientSecretKey, oauthRefreshKey } from '@olympus/memory-core/connectors/oauth';

const V1_PROVIDER_TO_V2_SOURCE: Readonly<Record<string, string>> = {
  gmail: 'gmail',
  dropbox: 'dropbox',
  google_drive: 'gdrive',
  x: 'x',
};

const STORE_REF_PREFIX = 'store:';
const V1_SECRET_STORE_VERSION = 1; // number-ok: v1 secrets.enc format version
const AES_256_KEY_BYTES = 32; // number-ok: AES-256 key length in octets

interface V1EncryptedSecretsFile {
  readonly version?: number;
  readonly algorithm?: string;
  readonly kdf?: string;
  readonly iv?: string;
  readonly tag?: string;
  readonly ciphertext?: string;
}

interface V1OAuth2RefreshRef {
  readonly clientIdSecretRef?: string;
  readonly clientSecretSecretRef?: string;
  readonly refreshTokenSecretRef?: string;
  readonly exchangeVia?: string;
}

interface V1HandleRecord {
  readonly handle?: string;
  readonly provider?: string;
  readonly oauth2Refresh?: V1OAuth2RefreshRef;
}

export interface CopyV1SignInsOptions {
  readonly ownerConfigDir: string;
  readonly store: Store;
  readonly credentials: CredentialStore;
  readonly fallbackClientSecrets?: ReadonlyMap<string, string>;
}

export interface CopyV1SignInsResult {
  readonly copied: readonly string[];
  readonly skipped: readonly { readonly source: string; readonly reason: string }[];
}

function readV1Secrets(configDir: string): Readonly<Record<string, string>> | null {
  const encPath = join(configDir, 'secrets.enc');
  const keyPath = join(configDir, 'secrets.key');
  if (!existsSync(encPath) || !existsSync(keyPath)) return null;
  const raw = JSON.parse(readFileSync(encPath, 'utf8')) as V1EncryptedSecretsFile;
  if (
    raw.version !== V1_SECRET_STORE_VERSION ||
    raw.algorithm !== 'aes-256-gcm' ||
    raw.kdf !== 'local-random-key' ||
    !raw.iv ||
    !raw.tag ||
    !raw.ciphertext
  ) {
    throw new Error('Unsupported v1 secrets.enc format');
  }
  const key = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64');
  if (key.length !== AES_256_KEY_BYTES) {
    key.fill(0);
    throw new Error('Invalid v1 secrets.key length');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    const clear = Buffer.concat([
      decipher.update(Buffer.from(raw.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(clear) as {
      readonly version?: number;
      readonly secrets?: Record<string, string>;
    };
    if (
      parsed.version !== V1_SECRET_STORE_VERSION ||
      !parsed.secrets ||
      typeof parsed.secrets !== 'object'
    ) {
      throw new Error('Invalid v1 secrets payload');
    }
    return parsed.secrets;
  } finally {
    key.fill(0);
  }
}

function resolveStoreRef(
  ref: string | undefined,
  secrets: Readonly<Record<string, string>>,
): string | null {
  if (!ref || !ref.startsWith(STORE_REF_PREFIX)) return null;
  const key = ref.slice(STORE_REF_PREFIX.length).trim();
  const val = key ? secrets[key] : undefined;
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function readV1Handles(configDir: string): readonly V1HandleRecord[] {
  const handlesPath = join(configDir, 'handles.json');
  if (!existsSync(handlesPath)) return [];
  const parsed = JSON.parse(readFileSync(handlesPath, 'utf8')) as {
    readonly handles?: readonly V1HandleRecord[];
  };
  return Array.isArray(parsed.handles) ? parsed.handles : [];
}

function pickAccountForSource(accounts: readonly Account[], sourceId: string): Account | null {
  const matches = accounts.filter((a) => a.source === sourceId);
  return matches.length === 1 ? matches[0]! : (matches[0] ?? null);
}

/**
 * Copies v1 OAuth2 refresh tokens and app client credentials from `ownerConfigDir`
 * into the v2 `CredentialStore` for matching migrated accounts. Never prints or returns secrets.
 */
export async function copyV1OAuthSignIns(
  opts: CopyV1SignInsOptions,
): Promise<CopyV1SignInsResult> {
  const handles = readV1Handles(opts.ownerConfigDir);
  if (handles.length === 0) return { copied: [], skipped: [] };
  const secrets = readV1Secrets(opts.ownerConfigDir);
  if (!secrets) {
    return {
      copied: [],
      skipped: [{ source: 'all', reason: 'v1_secrets_missing' }],
    };
  }
  const accounts = await opts.store.listAccounts();
  const copied: string[] = [];
  const skipped: { readonly source: string; readonly reason: string }[] = [];

  for (const h of handles) {
    const sourceId = h.provider ? V1_PROVIDER_TO_V2_SOURCE[h.provider] : undefined;
    if (!sourceId) continue;
    const oauth = h.oauth2Refresh;
    if (!oauth) {
      skipped.push({ source: sourceId, reason: 'not_oauth2' });
      continue;
    }
    if (oauth.exchangeVia === 'publisher_endpoint') {
      skipped.push({ source: sourceId, reason: 'publisher_endpoint_unsupported' });
      continue;
    }
    const account = pickAccountForSource(accounts, sourceId);
    if (!account) {
      skipped.push({ source: sourceId, reason: 'no_migrated_account' });
      continue;
    }
    const clientId = resolveStoreRef(oauth.clientIdSecretRef, secrets);
    const refreshToken = resolveStoreRef(oauth.refreshTokenSecretRef, secrets);
    const clientSecret =
      resolveStoreRef(oauth.clientSecretSecretRef, secrets) ??
      (clientId ? (opts.fallbackClientSecrets?.get(clientId) ?? null) : null);
    if (!clientId || !refreshToken) {
      skipped.push({ source: sourceId, reason: 'missing_client_or_refresh_secret' });
      continue;
    }

    const meta = { account_id: account.id, client_id: clientId, provenance: 'byo' as const };
    await opts.credentials.set(oauthRefreshKey(account.id), refreshToken, meta);
    if (clientSecret) {
      await opts.credentials.set(oauthClientSecretKey(account.id), clientSecret, meta);
    }
    await opts.credentials.set(`source.${sourceId}.oauth.client_id`, clientId, {
      client_id: clientId,
    });
    if (clientSecret) {
      await opts.credentials.set(`source.${sourceId}.oauth.client_secret`, clientSecret, {
        client_id: clientId,
      });
    }
    if (account.status === 'auth_error' || account.status === 'stale') {
      await opts.store.updateAccountHealth(account.id, { status: 'active', last_error: null });
    }
    copied.push(sourceId);
  }

  return { copied, skipped };
}
