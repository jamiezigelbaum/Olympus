// Encrypted credential store (`credentials.enc`) implementing L0's CredentialStore contract
// (Plan 3.3, R12). Derived from M0 `credentials-enc.ts` (`m0-host`), extended with OS keyring
// (macOS Keychain via `security -i`, Linux Secret Service via `secret-tool`), systemd encrypted
// credential (`LoadCredentialEncrypted`), and `0600` owner-only key-file fallback.
// Never prints, logs, or includes secret/key values in error messages.

import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { CredentialMetadata, CredentialRecord, CredentialStore } from '@olympus/memory-core';

export type CredentialKeyBackend = 'macos-keychain' | 'linux-secret-service' | 'systemd-cred' | 'key-file';
export type KeyringGetResult = { readonly status: 'ok'; readonly value: string } | { readonly status: 'not_found' | 'unavailable' };
export type KeyringSetResult = 'ok' | 'unavailable';

export interface KeyringAdapter {
  readonly backend: 'macos-keychain' | 'linux-secret-service';
  get(service: string, account: string): KeyringGetResult;
  set(service: string, account: string, value: string): KeyringSetResult;
}

export interface FileCredentialStoreOptions {
  readonly dataDir: string;
  readonly credentialsPath?: string;
  readonly keyFilePath?: string;
  readonly systemdCredentialsDir?: string;
  readonly keyBackend?: 'auto' | 'keyring' | 'systemd-cred' | 'key-file';
  readonly keyring?: KeyringAdapter;
  readonly platform?: NodeJS.Platform;
  /** Optional hook invoked after temp-file fsync and before atomic rename (for crash tests). */
  readonly onBeforeAtomicRename?: (targetPath: string, tmpPath: string) => void;
}

export type CredentialErrorCode =
  | 'credentials_invalid_key' | 'credentials_invalid_secret' | 'credentials_path_unsafe'
  | 'credentials_key_missing' | 'credentials_key_invalid' | 'credentials_envelope_invalid' | 'credentials_decrypt_failed';

export class CredentialStoreError extends Error {
  readonly code: CredentialErrorCode;
  constructor(code: CredentialErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'CredentialStoreError';
    this.code = code;
  }
}

interface StoredRecord { readonly secret: string; readonly updated_at: number; readonly metadata?: CredentialMetadata; }
interface CredentialsPayload { readonly version: 2; readonly updated_at: number; readonly records: Record<string, StoredRecord>; }
interface EncryptedEnvelope {
  readonly version: 2; readonly algorithm: 'aes-256-gcm'; readonly key_backend: CredentialKeyBackend;
  readonly iv: string; readonly tag: string; readonly ciphertext: string;
}

const KEY_BYTES = 32; // number-ok: AES-256 key length in bytes
const IV_BYTES = 12; // number-ok: AES-GCM standard 96-bit nonce length
const TAG_BYTES = 16; // number-ok: AES-GCM 128-bit auth tag length
const TMP_RAND_BYTES = 6; // number-ok: random hex suffix bytes for atomic temp file
const ACCOUNT_HASH_HEX_LEN = 16; // number-ok: truncated SHA-256 hex length for keyring label
const MODE_FILE_PRIVATE = 0o600; // number-ok: POSIX owner-read/write file mode
const MODE_DIR_PRIVATE = 0o700; // number-ok: POSIX owner-only directory mode
const MODE_GROUP_OTHER_MASK = 0o077; // number-ok: POSIX group/other permission bitmask
const KEYRING_CMD_TIMEOUT_MS = 5_000; // number-ok: OS keyring CLI stall guard (ms)
const MACOS_ERR_SEC_ITEM_NOT_FOUND = 44; // number-ok: macOS security CLI item-not-found exit code
const KEYRING_SERVICE = 'olympus-credentials';
const SYSTEMD_CRED_FILENAME = 'olympus-credentials.key';
const SYSTEMD_DEFAULT_DIR = '/run/credentials/olympus.service';
const VALID_BACKENDS: ReadonlySet<string> = new Set(['macos-keychain', 'linux-secret-service', 'systemd-cred', 'key-file']);
const SAFE_KEY_RE = /^[A-Za-z0-9._:@/-]{1,200}$/;
const SAFE_LABEL_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code: CredentialErrorCode, msg: string): never { throw new CredentialStoreError(code, msg); }

function assertPrivateFile(filePath: string): void {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) fail('credentials_path_unsafe', 'must be a regular non-symlink file');
  const uid = process.getuid?.();
  if (uid !== undefined && (st.uid !== uid || (st.mode & MODE_GROUP_OTHER_MASK) !== 0)) {
    fail('credentials_path_unsafe', 'file must be owner-only (0600)');
  }
}

function parseKeyMaterial(raw: Buffer): Buffer {
  if (raw.length === KEY_BYTES) return Buffer.from(raw);
  const text = raw.toString('utf8').trim();
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    const decoded = Buffer.from(text, 'base64');
    if (decoded.length === KEY_BYTES) return decoded;
    decoded.fill(0);
  }
  return fail('credentials_key_invalid', 'wrapping key must be 32 bytes');
}

function writeFileAtomicSync(filePath: string, data: string, onBeforeRename?: (targetPath: string, tmpPath: string) => void): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: MODE_DIR_PRIVATE });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(TMP_RAND_BYTES).toString('hex')}`;
  const fd = openSync(tmpPath, 'wx', MODE_FILE_PRIVATE);
  let wroteOk = false;
  try {
    const buf = Buffer.from(data, 'utf8');
    writeSync(fd, buf, 0, buf.length, 0);
    fsyncSync(fd);
    wroteOk = true;
  } finally {
    closeSync(fd);
    if (!wroteOk) { try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ } }
  }
  chmodSync(tmpPath, MODE_FILE_PRIVATE);
  if (onBeforeRename) onBeforeRename(filePath, tmpPath);
  renameSync(tmpPath, filePath);
  try { const dirFd = openSync(dir, 'r'); try { fsyncSync(dirFd); } finally { closeSync(dirFd); } }
  catch { /* Directory fsync is best-effort on filesystems disallowing O_RDONLY on dirs. */ }
}

const runCli = (cmd: string, args: readonly string[], input?: string) =>
  spawnSync(cmd, [...args], { input, encoding: 'utf8', timeout: KEYRING_CMD_TIMEOUT_MS, killSignal: 'SIGKILL' });

function resolveDefaultKeyring(targetPlatform: NodeJS.Platform): KeyringAdapter | null {
  if (targetPlatform === 'darwin') {
    return {
      backend: 'macos-keychain',
      get(service, account) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account)) return { status: 'unavailable' };
        const res = runCli('/usr/bin/security', ['find-generic-password', '-a', account, '-s', service, '-w']);
        if (res.error) return { status: 'unavailable' };
        if (res.status === 0) return (res.stdout ?? '').trim() ? { status: 'ok', value: res.stdout.trim() } : { status: 'not_found' };
        return res.status === MACOS_ERR_SEC_ITEM_NOT_FOUND ? { status: 'not_found' } : { status: 'unavailable' };
      },
      set(service, account, value) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account) || !/^[A-Za-z0-9+/=]+$/.test(value)) return 'unavailable';
        // Pass secret via `security -i` stdin so the wrapping key never appears in process argv.
        const res = runCli('/usr/bin/security', ['-i'], `add-generic-password -U -a ${account} -s ${service} -w ${value}\n`);
        return !res.error && res.status === 0 ? 'ok' : 'unavailable';
      },
    };
  }
  if (targetPlatform === 'linux') {
    return {
      backend: 'linux-secret-service',
      get(service, account) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account)) return { status: 'unavailable' };
        const res = runCli('secret-tool', ['lookup', 'service', service, 'account', account]);
        if (res.error) return { status: 'unavailable' };
        if (res.status === 0) return (res.stdout ?? '').trim() ? { status: 'ok', value: res.stdout.trim() } : { status: 'not_found' };
        return res.status === 1 && !(res.stderr ?? '').trim() ? { status: 'not_found' } : { status: 'unavailable' };
      },
      set(service, account, value) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account)) return 'unavailable';
        // `secret-tool store` reads the secret exclusively from stdin (never argv).
        const res = runCli('secret-tool', ['store', '--label=Olympus Credentials Key', 'service', service, 'account', account], value);
        return !res.error && res.status === 0 ? 'ok' : 'unavailable';
      },
    };
  }
  return null;
}

function sanitizeMetadata(meta?: CredentialMetadata): CredentialMetadata | undefined {
  if (!meta) return undefined;
  const entries = (['provenance', 'client_id', 'expires_at', 'account_id'] as const)
    .filter((k) => meta[k] !== undefined)
    .map((k) => [k, meta[k]] as const);
  return entries.length > 0 ? (Object.fromEntries(entries) as CredentialMetadata) : undefined;
}

export class FileCredentialStore implements CredentialStore {
  readonly credentialsPath: string;
  readonly keyFilePath: string;
  private readonly systemdKeyPath: string | null;
  private readonly keyBackendMode: 'auto' | 'keyring' | 'systemd-cred' | 'key-file';
  private readonly keyring: KeyringAdapter | null;
  private readonly keyringAccount: string;
  private readonly onBeforeAtomicRename?: (targetPath: string, tmpPath: string) => void;
  private readonly refreshLocks = new Map<string, Promise<unknown>>();
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: FileCredentialStoreOptions) {
    const absDir = resolve(options.dataDir);
    const targetPlatform = options.platform ?? process.platform;
    this.credentialsPath = resolve(options.credentialsPath ?? join(absDir, 'credentials.enc'));
    this.keyFilePath = resolve(options.keyFilePath ?? join(dirname(this.credentialsPath), 'credentials.key'));
    const sdDir = options.systemdCredentialsDir ?? (targetPlatform === 'linux' ? SYSTEMD_DEFAULT_DIR : undefined);
    this.systemdKeyPath = sdDir ? join(resolve(sdDir), SYSTEMD_CRED_FILENAME) : null;
    this.keyBackendMode = options.keyBackend ?? 'auto';
    this.keyring = options.keyring ?? (this.keyBackendMode === 'key-file' || this.keyBackendMode === 'systemd-cred' ? null : resolveDefaultKeyring(targetPlatform));
    const hash = createHash('sha256').update(this.credentialsPath, 'utf8').digest('hex').slice(0, ACCOUNT_HASH_HEX_LEN);
    this.keyringAccount = `store-${hash}`;
    this.onBeforeAtomicRename = options.onBeforeAtomicRename;
  }

  private readSystemdKey(): Buffer | null {
    if (!this.systemdKeyPath || !existsSync(this.systemdKeyPath)) return null;
    const st = lstatSync(this.systemdKeyPath);
    if (st.isSymbolicLink() || !st.isFile()) fail('credentials_path_unsafe', 'systemd credential must be a regular file');
    return parseKeyMaterial(readFileSync(this.systemdKeyPath));
  }

  private resolveKeyForBackend(backend: CredentialKeyBackend): Buffer {
    if (backend === 'macos-keychain' || backend === 'linux-secret-service') {
      if (!this.keyring || this.keyring.backend !== backend) fail('credentials_key_missing', 'OS keyring backend unavailable');
      const res = this.keyring.get(KEYRING_SERVICE, this.keyringAccount);
      if (res.status !== 'ok') fail('credentials_key_missing', 'wrapping key not found in OS keyring');
      return parseKeyMaterial(Buffer.from(res.value, 'utf8'));
    }
    if (backend === 'systemd-cred') return this.readSystemdKey() ?? fail('credentials_key_missing', 'systemd encrypted credential missing');
    if (!existsSync(this.keyFilePath)) fail('credentials_key_missing', 'wrapping key file missing');
    assertPrivateFile(this.keyFilePath);
    return parseKeyMaterial(readFileSync(this.keyFilePath));
  }

  private provisionKeyForNewStore(): { readonly key: Buffer; readonly backend: CredentialKeyBackend } {
    if ((this.keyBackendMode === 'auto' || this.keyBackendMode === 'keyring') && this.keyring) {
      const existing = this.keyring.get(KEYRING_SERVICE, this.keyringAccount);
      if (existing.status === 'ok') return { key: parseKeyMaterial(Buffer.from(existing.value, 'utf8')), backend: this.keyring.backend };
      if (existing.status === 'not_found') {
        const generated = randomBytes(KEY_BYTES);
        if (this.keyring.set(KEYRING_SERVICE, this.keyringAccount, generated.toString('base64')) === 'ok') {
          return { key: generated, backend: this.keyring.backend };
        }
        generated.fill(0);
      }
      if (this.keyBackendMode === 'keyring') fail('credentials_key_missing', 'OS keyring backend unavailable');
    }
    if (this.keyBackendMode === 'auto' || this.keyBackendMode === 'systemd-cred') {
      const sdKey = this.readSystemdKey();
      if (sdKey) return { key: sdKey, backend: 'systemd-cred' };
      if (this.keyBackendMode === 'systemd-cred') fail('credentials_key_missing', 'systemd encrypted credential unavailable');
    }
    if (existsSync(this.keyFilePath)) {
      assertPrivateFile(this.keyFilePath);
      return { key: parseKeyMaterial(readFileSync(this.keyFilePath)), backend: 'key-file' };
    }
    const generated = randomBytes(KEY_BYTES);
    writeFileAtomicSync(this.keyFilePath, `${generated.toString('base64')}\n`);
    return { key: generated, backend: 'key-file' };
  }

  private readExisting(): { readonly payload: CredentialsPayload; readonly backend: CredentialKeyBackend } | null {
    if (!existsSync(this.credentialsPath)) return null;
    assertPrivateFile(this.credentialsPath);
    let env: EncryptedEnvelope;
    try { env = JSON.parse(readFileSync(this.credentialsPath, 'utf8')) as EncryptedEnvelope; }
    catch { return fail('credentials_envelope_invalid', 'credentials envelope is not valid JSON'); }
    if (!env || env.version !== 2 || env.algorithm !== 'aes-256-gcm' || !VALID_BACKENDS.has(env.key_backend) ||
        typeof env.iv !== 'string' || typeof env.tag !== 'string' || typeof env.ciphertext !== 'string') {
      fail('credentials_envelope_invalid', 'unsupported or malformed credentials envelope');
    }
    const iv = Buffer.from(env.iv, 'base64');
    const tag = Buffer.from(env.tag, 'base64');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) fail('credentials_envelope_invalid', 'invalid AES-GCM IV or tag');
    const key = this.resolveKeyForBackend(env.key_backend);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(`olympus-credentials:v2:${env.key_backend}`, 'utf8'));
      decipher.setAuthTag(tag);
      const clear = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, 'base64')), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(clear) as CredentialsPayload;
      if (!parsed || parsed.version !== 2 || !parsed.records || typeof parsed.records !== 'object') {
        fail('credentials_envelope_invalid', 'invalid credentials payload structure');
      }
      return { payload: parsed, backend: env.key_backend };
    } catch (err) {
      if (err instanceof CredentialStoreError) throw err;
      return fail('credentials_decrypt_failed', 'credentials authentication or decryption failed');
    } finally { key.fill(0); }
  }

  private writePayload(records: Record<string, StoredRecord>, existingBackend: CredentialKeyBackend | null): void {
    const { key, backend } = existingBackend
      ? { key: this.resolveKeyForBackend(existingBackend), backend: existingBackend }
      : this.provisionKeyForNewStore();
    const iv = randomBytes(IV_BYTES);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(`olympus-credentials:v2:${backend}`, 'utf8'));
      const sorted = Object.fromEntries(Object.entries(records).sort(([a], [b]) => a.localeCompare(b)));
      const plaintext = JSON.stringify({ version: 2, updated_at: Date.now(), records: sorted } satisfies CredentialsPayload);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const envelope: EncryptedEnvelope = {
        version: 2, algorithm: 'aes-256-gcm', key_backend: backend,
        iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
      };
      writeFileAtomicSync(this.credentialsPath, `${JSON.stringify(envelope, null, 2)}\n`, this.onBeforeAtomicRename);
    } finally { key.fill(0); }
  }

  private serializeWrite<T>(fn: () => T): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async get(key: string): Promise<CredentialRecord | null> {
    if (!SAFE_KEY_RE.test(key)) fail('credentials_invalid_key', 'invalid credential key');
    const rec = this.readExisting()?.payload.records[key];
    return rec ? { key, secret: rec.secret, updated_at: rec.updated_at, ...(rec.metadata ? { metadata: { ...rec.metadata } } : {}) } : null;
  }

  async set(key: string, secret: string, metadata?: CredentialMetadata): Promise<void> {
    if (!SAFE_KEY_RE.test(key)) fail('credentials_invalid_key', 'invalid credential key');
    if (!secret) fail('credentials_invalid_secret', 'credential secret must be non-empty');
    await this.serializeWrite(() => {
      const existing = this.readExisting();
      const records: Record<string, StoredRecord> = existing ? { ...existing.payload.records } : {};
      const cleanMeta = sanitizeMetadata(metadata);
      records[key] = { secret, updated_at: Date.now(), ...(cleanMeta ? { metadata: cleanMeta } : {}) };
      this.writePayload(records, existing?.backend ?? null);
    });
  }

  async delete(key: string): Promise<boolean> {
    if (!SAFE_KEY_RE.test(key)) fail('credentials_invalid_key', 'invalid credential key');
    return this.serializeWrite(() => {
      const existing = this.readExisting();
      if (!existing || !(key in existing.payload.records)) return false;
      const records: Record<string, StoredRecord> = { ...existing.payload.records };
      delete records[key];
      this.writePayload(records, existing.backend);
      return true;
    });
  }

  async listKeys(prefix?: string): Promise<readonly string[]> {
    const existing = this.readExisting();
    if (!existing) return [];
    const keys = Object.keys(existing.payload.records).sort();
    return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
  }

  async withRefreshLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    if (!accountId.trim()) fail('credentials_invalid_key', 'accountId must be non-empty');
    const prev = this.refreshLocks.get(accountId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const tail = prev.then(() => gate, () => gate);
    this.refreshLocks.set(accountId, tail);
    await prev.catch(() => undefined);
    try { return await fn(); }
    finally { release(); if (this.refreshLocks.get(accountId) === tail) this.refreshLocks.delete(accountId); }
  }
}

export const createCredentialStore = (options: FileCredentialStoreOptions): FileCredentialStore => new FileCredentialStore(options);
