#!/usr/bin/env bun
/**
 * M0 Test 9 — Read-only metadata inspection of Sparta's stored sign-ins.
 *
 * Rules 2 & 5:
 *   - Inspects metadata ONLY (file presence, sizes, mtimes, modes, handle
 *     structural fields, and allowlisted v1 secret key classes).
 *   - Never prints, logs, or emits any secret value, account ID, email, phone,
 *     or arbitrary filename/path.
 *   - Validates the output JSON through `SPARTA_METADATA_SCHEMA` before writing
 *     so no unallowlisted string or >40-char string can ever leave Sparta.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertValidResult } from '../common/validate-result.ts';
import {
  SPARTA_METADATA_SCHEMA,
  V1_KNOWN_PROVIDERS,
  V1_KNOWN_SECRET_KEY_CLASSES,
  V1_KNOWN_SESSION_KINDS,
  type SPARTA_FILE_KINDS,
} from './schema.ts';
import {
  classifyGoogleProvenance,
  locateV1TelegramSession,
  locateV1WhatsAppSession,
  readV1BrokerStateReadOnly,
  readV1HandlesReadOnly,
  readV1SecretsFileReadOnly,
  resolveV1Locations,
  type V1Locations,
} from './v1-reader.ts';

type FileKind = (typeof SPARTA_FILE_KINDS)[number];
type KeyClass = (typeof V1_KNOWN_SECRET_KEY_CLASSES)[number];

function statMeta(fileKind: FileKind, path: string | undefined) {
  if (!path || !existsSync(path)) {
    return {
      file_kind: fileKind,
      exists: false,
      size_bytes: null,
      mtime_ms: null,
      mode_octal: null,
    };
  }
  const st = statSync(path);
  return {
    file_kind: fileKind,
    exists: true,
    size_bytes: Math.trunc(st.size),
    mtime_ms: Math.trunc(st.mtimeMs),
    mode_octal: Number((st.mode & 0o777).toString(8)),
  };
}

function classifySecretKeyName(key: string): KeyClass {
  const lower = key.toLowerCase();
  if (lower.includes('x.') && lower.endsWith('client_id_source')) return 'x.oauth.client_id_source';
  if (lower.includes('x.') && lower.endsWith('client_id')) return 'x.oauth.client_id';
  if (lower.includes('x.') && lower.endsWith('client_secret')) return 'x.oauth.client_secret';
  if (lower.includes('x.') && lower.endsWith('refresh_token')) return 'x.oauth.refresh_token';
  if (lower.includes('gmail.') && lower.endsWith('client_id_source')) return 'gmail.oauth.client_id_source';
  if (lower.includes('gmail.') && lower.endsWith('client_id')) return 'gmail.oauth.client_id';
  if (lower.includes('gmail.') && lower.endsWith('client_secret')) return 'gmail.oauth.client_secret';
  if (lower.includes('gmail.') && lower.endsWith('refresh_token')) return 'gmail.oauth.refresh_token';
  if (lower.includes('google_drive.') && lower.endsWith('client_id_source')) return 'google_drive.oauth.client_id_source';
  if (lower.includes('google_drive.') && lower.endsWith('client_id')) return 'google_drive.oauth.client_id';
  if (lower.includes('google_drive.') && lower.endsWith('client_secret')) return 'google_drive.oauth.client_secret';
  if (lower.includes('google_drive.') && lower.endsWith('refresh_token')) return 'google_drive.oauth.refresh_token';
  if (lower.includes('service_account')) return 'google.service_account';
  if (lower.includes('dropbox.') && lower.endsWith('client_id_source')) return 'dropbox.oauth.client_id_source';
  if (lower.includes('dropbox.') && lower.endsWith('client_id')) return 'dropbox.oauth.client_id';
  if (lower.includes('dropbox.') && lower.endsWith('client_secret')) return 'dropbox.oauth.client_secret';
  if (lower.includes('dropbox.') && lower.endsWith('refresh_token')) return 'dropbox.oauth.refresh_token';
  if (lower.includes('readwise.')) return 'readwise.token';
  if (lower.includes('evernote.')) return 'evernote.token';
  if (lower === 'telegram.personal.app.api_id') return 'telegram.app.api_id';
  if (lower === 'telegram.personal.app.api_hash') return 'telegram.app.api_hash';
  if (lower === 'venice.api_key') return 'venice.api_key';
  if (lower === 'tinfoil.api_key') return 'tinfoil.api_key';
  if (lower.includes('oauth_relay') || lower.includes('relay.hmac')) return 'oauth_relay.hmac';
  return 'other';
}

function normalizeProvider(raw: string): (typeof V1_KNOWN_PROVIDERS)[number] {
  return (V1_KNOWN_PROVIDERS as readonly string[]).includes(raw)
    ? (raw as (typeof V1_KNOWN_PROVIDERS)[number])
    : 'other';
}

function normalizeSessionKind(raw: string | undefined): (typeof V1_KNOWN_SESSION_KINDS)[number] {
  if (raw && (V1_KNOWN_SESSION_KINDS as readonly string[]).includes(raw)) {
    return raw as (typeof V1_KNOWN_SESSION_KINDS)[number];
  }
  return 'unknown';
}

export function inspectSpartaSigninMetadata(
  loc: V1Locations,
  options: { readSecretKeyNames?: boolean } = {},
): Record<string, unknown> {
  let backend: 'file' | 'libsecret' | 'keychain' | 'absent' | 'unknown' = 'absent';
  if (existsSync(loc.secretBackendPath)) {
    try {
      const parsed = JSON.parse(readFileSync(loc.secretBackendPath, 'utf8')) as { backend?: unknown };
      if (parsed.backend === 'file' || parsed.backend === 'libsecret' || parsed.backend === 'keychain') {
        backend = parsed.backend;
      } else {
        backend = 'unknown';
      }
    } catch {
      backend = 'unknown';
    }
  } else if (existsSync(loc.secretsEncPath)) {
    backend = 'file';
  }

  let kdf: 'local-random-key' | 'scrypt' | 'absent' | 'unknown' = 'absent';
  if (existsSync(loc.secretsEncPath)) {
    try {
      const env = JSON.parse(readFileSync(loc.secretsEncPath, 'utf8')) as { kdf?: unknown };
      kdf = env.kdf === 'local-random-key' || env.kdf === 'scrypt' ? env.kdf : 'unknown';
    } catch {
      kdf = 'unknown';
    }
  }

  let secretsKeyCount: number | null = null;
  let secretsKeyClasses: KeyClass[] = [];
  let loadedSecrets: Record<string, string> = {};
  if (options.readSecretKeyNames !== false && existsSync(loc.secretsEncPath)) {
    const res = readV1SecretsFileReadOnly(loc);
    if (res.ok) {
      const keys = Object.keys(res.secrets).sort();
      secretsKeyCount = keys.length;
      secretsKeyClasses = keys.map(classifySecretKeyName);
      loadedSecrets = res.secrets;
    }
  }

  const handles = readV1HandlesReadOnly(loc);
  const brokerState = readV1BrokerStateReadOnly(loc);

  const tgFolder = locateV1TelegramSession(loc);
  const waFolder = locateV1WhatsAppSession(loc);
  const tgLegacyPath = join(loc.captureDir, 'telegram', 'telegram.personal.session');
  const waLegacyPath = join(loc.captureDir, 'whatsapp-live', 'session.db');

  const files = [
    statMeta('secrets_enc', loc.secretsEncPath),
    statMeta('secrets_key', loc.secretsKeyPath),
    statMeta('secret_backend_json', loc.secretBackendPath),
    statMeta('handles_json', loc.handlesPath),
    statMeta('credential_broker_state_json', loc.brokerStatePath),
    statMeta('worker_env', loc.workerEnvPath),
    statMeta('telegram_session_folder', tgFolder.layout === 'folder' ? tgFolder.path : undefined),
    statMeta('telegram_session_legacy', tgLegacyPath),
    statMeta('whatsapp_session_folder', waFolder.layout === 'folder' ? waFolder.path : undefined),
    statMeta('whatsapp_session_legacy', waLegacyPath),
  ];

  const handleSummaries = handles.map((h) => {
    const provider = normalizeProvider(h.provider);
    const sessionKind = normalizeSessionKind(
      h.sessionKind ?? (h.oauth2Refresh ? 'oauth2_refresh' : h.tokenSecretRefs?.length ? 'bearer_token' : 'unknown'),
    );
    const exchangeVia = h.oauth2Refresh?.exchangeVia === 'publisher_endpoint'
      ? 'publisher_endpoint'
      : h.oauth2Refresh
        ? 'direct'
        : 'unknown';

    let provenance: 'publisher_web' | 'publisher_desktop' | 'byo' | 'service_account' | 'local_session' | 'unknown' = 'unknown';
    if (provider === 'gmail' || provider === 'google_drive' || provider === 'google_calendar') {
      const cidRef = h.oauth2Refresh?.clientIdSecretRef;
      const cid = cidRef?.startsWith('store:') ? loadedSecrets[cidRef.slice(6)] : undefined;
      const srcKey = cidRef?.startsWith('store:')
        ? cidRef.slice(6).replace(/\.client_id$/, '.client_id_source')
        : undefined;
      const srcVal = srcKey ? loadedSecrets[srcKey] : undefined;
      provenance = classifyGoogleProvenance(h, cid, srcVal);
    } else if (provider === 'telegram' || provider === 'whatsapp_personal') {
      provenance = 'local_session';
    } else if (h.oauth2Refresh) {
      provenance = 'byo';
    }

    const connectedMs = h.connectedAt && Number.isFinite(Date.parse(h.connectedAt))
      ? Math.trunc(Date.parse(h.connectedAt))
      : null;
    const markedReauth =
      brokerState[h.handle]?.status === 'reauth_required'
      || h.backendState?.status === 'reauth_required';

    return {
      provider,
      session_kind: sessionKind,
      exchange_via: exchangeVia,
      provenance,
      has_client_secret_ref: Boolean(h.oauth2Refresh?.clientSecretSecretRef),
      has_refresh_token_ref: Boolean(h.oauth2Refresh?.refreshTokenSecretRef),
      token_ref_count: Array.isArray(h.tokenSecretRefs) ? h.tokenSecretRefs.length : 0,
      scope_count: Array.isArray(h.scopes) ? h.scopes.length : 0,
      connected_at_ms: connectedMs,
      marked_reauth_required: markedReauth,
    };
  });

  const report = {
    test: 'm0_test9_sparta_metadata',
    inspected_at_ms: Date.now(),
    secrets_store_backend: backend,
    secrets_store_kdf: kdf,
    secrets_key_count: secretsKeyCount,
    secrets_key_classes: secretsKeyClasses,
    broker_state_handle_count: Object.keys(brokerState).length,
    files,
    handles: handleSummaries,
  };

  // Rule 2: strictly validate before returning or writing to disk.
  assertValidResult(report, SPARTA_METADATA_SCHEMA);
  return report;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let configDir: string | undefined;
  let dataDir: string | undefined;
  let captureDir: string | undefined;
  let stateDir: string | undefined;
  let outPath: string | undefined;
  let readSecretKeyNames = true;

  for (let i = 0; i < argv.length; i += 1) {
    const f = argv[i];
    if (f === '--v1-config-dir') configDir = argv[++i];
    else if (f === '--v1-data-dir') dataDir = argv[++i];
    else if (f === '--v1-capture-dir') captureDir = argv[++i];
    else if (f === '--v1-state-dir') stateDir = argv[++i];
    else if (f === '--out') outPath = argv[++i];
    else if (f === '--no-secret-keys') readSecretKeyNames = false;
  }

  const loc = resolveV1Locations({
    ...(configDir ? { configDir } : {}),
    ...(dataDir ? { dataDir } : {}),
    ...(captureDir ? { captureDir } : {}),
    ...(stateDir ? { stateDir } : {}),
  });
  const report = inspectSpartaSigninMetadata(loc, { readSecretKeyNames });
  const text = JSON.stringify(report, null, 2) + '\n';
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, text, 'utf8');
  } else {
    process.stdout.write(text);
  }
}
