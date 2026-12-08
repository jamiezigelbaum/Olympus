/**
 * Strict Rule 2 schemas and fixed allowlists for M0 Test 9 (Sign-in Move & Sparta Metadata).
 *
 * Every string permitted in validated output is <= 40 characters and comes from
 * an explicit closed enum below. No token, secret, username, email, phone, or
 * arbitrary path string can pass validation.
 */

import type { FieldSchema } from '../common/validate-result.ts';

export const SIGNIN_SOURCES = ['x', 'google', 'telegram', 'whatsapp'] as const;
export type SigninSource = (typeof SIGNIN_SOURCES)[number];

export const SIGNIN_PROVENANCES = [
  'publisher_web',
  'publisher_desktop',
  'byo',
  'service_account',
  'local_session',
  'unknown',
] as const;
export type SigninProvenance = (typeof SIGNIN_PROVENANCES)[number];

export const SIGNIN_CODES = [
  'ok',
  'not_configured',
  'missing_secret_store',
  'secret_store_locked',
  'secret_store_corrupt',
  'missing_handle',
  'missing_refresh_token',
  'missing_client_id',
  'missing_session_file',
  'missing_telegram_app_creds',
  'reauth_required_in_v1',
  'oauth_invalid_grant',
  'oauth_invalid_client',
  'oauth_refresh_http_error',
  'oauth_refresh_timeout',
  'oauth_refresh_network_error',
  'api_unauthorized',
  'api_forbidden',
  'api_rate_limited',
  'api_http_error',
  'api_network_error',
  'telegram_not_authorized',
  'telegram_session_revoked',
  'telegram_auth_key_duplicated',
  'telegram_telethon_missing',
  'telegram_check_failed',
  'whatsapp_session_not_paired',
  'whatsapp_logged_out',
  'whatsapp_bridge_missing',
  'whatsapp_check_failed',
  'service_account_not_oauth',
  'credentials_enc_write_failed',
  'credentials_enc_read_failed',
] as const;
export type SigninCode = (typeof SIGNIN_CODES)[number];

export interface SigninMoveResult {
  source: SigninSource;
  tested: boolean;
  moved_works: boolean;
  code: SigninCode;
  v1_works_after: boolean | null;
  v1_after_code: SigninCode | null;
  rotated_refresh_token: boolean | null;
  provenance: SigninProvenance;
  tied_to_v1_client_or_address: boolean | null;
}

export const SIGNIN_PROBE_RESULT_SCHEMA: FieldSchema = {
  kind: 'object',
  properties: {
    source: { kind: 'enum', values: SIGNIN_SOURCES },
    tested: { kind: 'boolean' },
    moved_works: { kind: 'boolean' },
    code: { kind: 'enum', values: SIGNIN_CODES },
    v1_works_after: { kind: 'nullable', inner: { kind: 'boolean' } },
    v1_after_code: { kind: 'nullable', inner: { kind: 'enum', values: SIGNIN_CODES } },
    rotated_refresh_token: { kind: 'nullable', inner: { kind: 'boolean' } },
    provenance: { kind: 'enum', values: SIGNIN_PROVENANCES },
    tied_to_v1_client_or_address: { kind: 'nullable', inner: { kind: 'boolean' } },
  },
};

export const V1_KNOWN_PROVIDERS = [
  'gmail',
  'google_drive',
  'google_calendar',
  'dropbox',
  'readwise',
  'evernote',
  'telegram',
  'whatsapp_personal',
  'whatsapp_business',
  'x',
  'apple_messages',
  'reflect',
  'roam',
  'other',
] as const;

export const V1_KNOWN_SESSION_KINDS = [
  'bearer_token',
  'oauth2_refresh',
  'service_account_jwt',
  'mtproto_session',
  'local_app_database',
  'webhook_token',
  'archive_path',
  'unknown',
] as const;

export const V1_KNOWN_EXCHANGE_VIA = ['direct', 'publisher_endpoint', 'unknown'] as const;

export const V1_KNOWN_SECRET_KEY_CLASSES = [
  'x.oauth.client_id',
  'x.oauth.client_secret',
  'x.oauth.refresh_token',
  'x.oauth.client_id_source',
  'gmail.oauth.client_id',
  'gmail.oauth.client_secret',
  'gmail.oauth.refresh_token',
  'gmail.oauth.client_id_source',
  'google_drive.oauth.client_id',
  'google_drive.oauth.client_secret',
  'google_drive.oauth.refresh_token',
  'google_drive.oauth.client_id_source',
  'google.service_account',
  'dropbox.oauth.client_id',
  'dropbox.oauth.client_secret',
  'dropbox.oauth.refresh_token',
  'dropbox.oauth.client_id_source',
  'readwise.token',
  'evernote.token',
  'telegram.app.api_id',
  'telegram.app.api_hash',
  'venice.api_key',
  'tinfoil.api_key',
  'oauth_relay.hmac',
  'other',
] as const;

export const SPARTA_FILE_KINDS = [
  'secrets_enc',
  'secrets_key',
  'secret_backend_json',
  'handles_json',
  'credential_broker_state_json',
  'worker_env',
  'telegram_session_folder',
  'telegram_session_legacy',
  'whatsapp_session_folder',
  'whatsapp_session_legacy',
] as const;

const FILE_META_SCHEMA: FieldSchema = {
  kind: 'object',
  properties: {
    file_kind: { kind: 'enum', values: SPARTA_FILE_KINDS },
    exists: { kind: 'boolean' },
    size_bytes: { kind: 'nullable', inner: { kind: 'number', integer: true } },
    mtime_ms: { kind: 'nullable', inner: { kind: 'number', integer: true } },
    mode_octal: { kind: 'nullable', inner: { kind: 'number', integer: true } },
  },
};

const HANDLE_META_SCHEMA: FieldSchema = {
  kind: 'object',
  properties: {
    provider: { kind: 'enum', values: V1_KNOWN_PROVIDERS },
    session_kind: { kind: 'enum', values: V1_KNOWN_SESSION_KINDS },
    exchange_via: { kind: 'enum', values: V1_KNOWN_EXCHANGE_VIA },
    provenance: { kind: 'enum', values: SIGNIN_PROVENANCES },
    has_client_secret_ref: { kind: 'boolean' },
    has_refresh_token_ref: { kind: 'boolean' },
    token_ref_count: { kind: 'number', integer: true },
    scope_count: { kind: 'number', integer: true },
    connected_at_ms: { kind: 'nullable', inner: { kind: 'number', integer: true } },
    marked_reauth_required: { kind: 'boolean' },
  },
};

export const SPARTA_METADATA_SCHEMA: FieldSchema = {
  kind: 'object',
  properties: {
    test: { kind: 'enum', values: ['m0_test9_sparta_metadata'] },
    inspected_at_ms: { kind: 'number', integer: true },
    secrets_store_backend: { kind: 'enum', values: ['file', 'libsecret', 'keychain', 'absent', 'unknown'] },
    secrets_store_kdf: { kind: 'enum', values: ['local-random-key', 'scrypt', 'absent', 'unknown'] },
    secrets_key_count: { kind: 'nullable', inner: { kind: 'number', integer: true } },
    secrets_key_classes: {
      kind: 'array',
      maxItems: 64,
      item: { kind: 'enum', values: V1_KNOWN_SECRET_KEY_CLASSES },
    },
    broker_state_handle_count: { kind: 'number', integer: true },
    files: { kind: 'array', maxItems: 32, item: FILE_META_SCHEMA },
    handles: { kind: 'array', maxItems: 32, item: HANDLE_META_SCHEMA },
  },
};
