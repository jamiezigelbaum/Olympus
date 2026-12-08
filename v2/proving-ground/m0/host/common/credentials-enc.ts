/**
 * Plan section 3.3 `credentials.enc` AES-256-GCM store for M0 Test 9.
 *
 * Key resolution order:
 *   1. systemd encrypted credential (`$CREDENTIALS_DIRECTORY/olympus-credentials.key`)
 *   2. Explicit key file path (`0600`, auto-created atomically when writing)
 *
 * Writes use temp file + fsync + atomic rename so a crash never tears the blob.
 * Per-account async lock serializes token refresh and fsyncs rotated refresh
 * tokens before the caller receives the new access token.
 *
 * Never prints or serializes secret values to logs.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export type CredentialKeyBackend = 'systemd-cred' | 'key-file';

export type OAuthProvenance =
  | 'publisher_web'
  | 'publisher_desktop'
  | 'byo'
  | 'service_account'
  | 'unknown';

export interface OAuth2CredentialEntry {
  kind: 'oauth2';
  source: string;
  handle: string;
  token_url: string;
  client_id: string;
  client_secret?: string;
  refresh_token: string;
  access_token?: string;
  access_token_expires_at_ms?: number;
  scopes: string[];
  provenance: OAuthProvenance;
  exchange_via?: 'publisher_endpoint';
  updated_at_ms: number;
}

export interface TelegramSessionCredentialEntry {
  kind: 'telegram_session';
  source: 'telegram';
  handle: string;
  api_id: number;
  api_hash: string;
  session_sqlite_b64: string;
  updated_at_ms: number;
}

export interface WhatsAppSessionCredentialEntry {
  kind: 'whatsapp_session';
  source: 'whatsapp';
  handle: string;
  session_sqlite_b64: string;
  updated_at_ms: number;
}

export type CredentialEntry =
  | OAuth2CredentialEntry
  | TelegramSessionCredentialEntry
  | WhatsAppSessionCredentialEntry;

export interface CredentialsPayload {
  version: 2;
  updated_at_ms: number;
  accounts: Record<string, CredentialEntry>;
}

interface EncryptedEnvelope {
  version: 2;
  algorithm: 'aes-256-gcm';
  key_backend: CredentialKeyBackend;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface CredentialsStoreOptions {
  credentialsPath: string;
  keyFilePath?: string;
  env?: Record<string, string | undefined>;
}

export function writeFileAtomicSync(filePath: string, data: Buffer | string, mode = 0o600): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const fd = openSync(tmpPath, 'wx', mode);
  try {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    writeSync(fd, buf, 0, buf.length, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, filePath);
  try {
    const dirFd = openSync(dir, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best-effort on filesystems that disallow O_RDONLY on dirs.
  }
}

export class CredentialsEncStore {
  readonly credentialsPath: string;
  readonly keyFilePath: string;
  private readonly env: Record<string, string | undefined>;
  private readonly accountLocks = new Map<string, Promise<unknown>>();

  constructor(options: CredentialsStoreOptions) {
    this.credentialsPath = options.credentialsPath;
    this.keyFilePath = options.keyFilePath ?? join(dirname(options.credentialsPath), 'credentials.key');
    this.env = options.env ?? process.env;
  }

  private resolveKey(createIfMissing: boolean): { key: Buffer; backend: CredentialKeyBackend } {
    const credDir = this.env.CREDENTIALS_DIRECTORY?.trim();
    if (credDir) {
      const systemdKeyPath = join(credDir, 'olympus-credentials.key');
      if (existsSync(systemdKeyPath)) {
        const raw = Buffer.from(readFileSync(systemdKeyPath, 'utf8').trim(), 'base64');
        if (raw.length !== 32) throw new Error('credentials_key_invalid_length');
        return { key: raw, backend: 'systemd-cred' };
      }
    }

    if (!existsSync(this.keyFilePath)) {
      if (!createIfMissing) throw new Error('credentials_key_missing');
      const generated = randomBytes(32);
      writeFileAtomicSync(this.keyFilePath, generated.toString('base64') + '\n', 0o600);
      return { key: generated, backend: 'key-file' };
    }

    const raw = Buffer.from(readFileSync(this.keyFilePath, 'utf8').trim(), 'base64');
    if (raw.length !== 32) throw new Error('credentials_key_invalid_length');
    return { key: raw, backend: 'key-file' };
  }

  readAll(): CredentialsPayload {
    if (!existsSync(this.credentialsPath)) {
      return { version: 2, updated_at_ms: Date.now(), accounts: {} };
    }
    const envelope = JSON.parse(readFileSync(this.credentialsPath, 'utf8')) as EncryptedEnvelope;
    if (envelope.version !== 2 || envelope.algorithm !== 'aes-256-gcm') {
      throw new Error('credentials_envelope_unsupported');
    }
    const { key } = this.resolveKey(false);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const clear = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      const payload = JSON.parse(clear) as CredentialsPayload;
      if (payload.version !== 2 || !payload.accounts || typeof payload.accounts !== 'object') {
        throw new Error('credentials_payload_invalid');
      }
      return payload;
    } finally {
      key.fill(0);
    }
  }

  writeAll(payload: CredentialsPayload): void {
    const { key, backend } = this.resolveKey(true);
    const iv = randomBytes(12);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const plaintext = JSON.stringify({
        version: 2,
        updated_at_ms: Date.now(),
        accounts: payload.accounts,
      } satisfies CredentialsPayload);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const envelope: EncryptedEnvelope = {
        version: 2,
        algorithm: 'aes-256-gcm',
        key_backend: backend,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      };
      writeFileAtomicSync(this.credentialsPath, JSON.stringify(envelope, null, 2) + '\n', 0o600);
    } finally {
      key.fill(0);
    }
  }

  getAccount(accountKey: string): CredentialEntry | undefined {
    return this.readAll().accounts[accountKey];
  }

  setAccount(accountKey: string, entry: CredentialEntry): void {
    const payload = this.readAll();
    payload.accounts[accountKey] = entry;
    this.writeAll(payload);
  }

  /**
   * Serializes refreshes for a given accountKey so rotating refresh tokens
   * are persisted and fsynced before any caller uses the new access token.
   */
  async withAccountLock<T>(accountKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.accountLocks.get(accountKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.accountLocks.set(accountKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.accountLocks.get(accountKey) === tail) {
        this.accountLocks.delete(accountKey);
      }
    }
  }
}
