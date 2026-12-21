// Encrypted credential store (`credentials.enc`) implementing L0's CredentialStore contract
// (Plan 3.3, R12). AES-256-GCM envelope with OS keyring (macOS Keychain via `security -i`,
// Linux Secret Service via `secret-tool`), systemd encrypted credential, and `0600` key-file
// fallback. Single-writer OS hold via `holdDataFolder`; in-process serialization via promise
// chains. Never prints, logs, or leaks secret/key values.

import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  CredentialMetadata,
  CredentialRecord,
  CredentialStore,
  Limits,
} from '@olympus/memory-core';
import { holdDataFolder } from './data-folder-hold.ts';

export type CredentialKeyBackend =
  | 'macos-keychain'
  | 'linux-secret-service'
  | 'systemd-cred'
  | 'key-file';

export type KeyringGetResult =
  | { readonly status: 'ok'; readonly value: string }
  | { readonly status: 'not_found' | 'unavailable' };

export type KeyringSetResult = 'ok' | 'unavailable';

export interface KeyringAdapter {
  readonly backend: 'macos-keychain' | 'linux-secret-service';
  get(service: string, account: string): KeyringGetResult;
  set(service: string, account: string, value: string): KeyringSetResult;
}

export interface CredentialFileIo {
  readonly openSync: (path: string, flags: string, mode?: number) => number;
  readonly writeSync: (
    fd: number,
    buf: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ) => number;
  readonly fsyncSync: (fd: number) => void;
  readonly closeSync: (fd: number) => void;
  readonly chmodSync: (path: string, mode: number) => void;
  readonly renameSync: (oldPath: string, newPath: string) => void;
  readonly unlinkSync: (path: string) => void;
}

export interface FileCredentialStoreOptions {
  readonly dataDir: string;
  readonly limits: Limits;
  readonly credentialsPath?: string;
  readonly keyFilePath?: string;
  readonly systemdCredentialsDir?: string;
  readonly keyBackend?: 'auto' | 'keyring' | 'systemd-cred' | 'key-file';
  readonly keyring?: KeyringAdapter;
  readonly keyringCommand?: string;
  readonly platform?: NodeJS.Platform;
  /** Optional hook invoked after temp-file fsync and before atomic rename (for crash tests). */
  readonly onBeforeAtomicRename?: (targetPath: string, tmpPath: string) => void;
  /** Optional filesystem I/O overrides for durability fault-injection tests. */
  readonly io?: Partial<CredentialFileIo>;
}

export type CredentialErrorCode =
  | 'credentials_invalid_key'
  | 'credentials_invalid_secret'
  | 'credentials_path_unsafe'
  | 'credentials_key_missing'
  | 'credentials_key_invalid'
  | 'credentials_key_backend_mismatch'
  | 'credentials_keyring_stalled'
  | 'credentials_envelope_invalid'
  | 'credentials_decrypt_failed'
  | 'credentials_write_failed';

export class CredentialStoreError extends Error {
  readonly code: CredentialErrorCode;
  constructor(code: CredentialErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'CredentialStoreError';
    this.code = code;
  }
}

interface StoredRecord {
  readonly secret: string;
  readonly updated_at: number;
  readonly metadata?: CredentialMetadata;
}

interface CredentialsPayload {
  readonly version: 2;
  readonly updated_at: number;
  readonly records: Record<string, StoredRecord>;
}

interface EncryptedEnvelope {
  readonly version: 2;
  readonly algorithm: 'aes-256-gcm';
  readonly key_backend: CredentialKeyBackend;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

const KEY_BYTES = 32; // number-ok: AES-256 key length in bytes
const IV_BYTES = 12; // number-ok: AES-GCM standard 96-bit nonce length
const TAG_BYTES = 16; // number-ok: AES-GCM 128-bit auth tag length
const MODE_FILE_PRIVATE = 0o600; // number-ok: POSIX owner-read/write file mode
const MODE_DIR_PRIVATE = 0o700; // number-ok: POSIX owner-only directory mode
const MODE_GROUP_OTHER_MASK = 0o077; // number-ok: POSIX group/other permission bitmask
const MACOS_ERR_SEC_ITEM_NOT_FOUND = 44; // number-ok: macOS security CLI item-not-found exit code
const KEYRING_SERVICE = 'olympus-credentials';
const SYSTEMD_CRED_FILENAME = 'olympus-credentials.key';
const SYSTEMD_DEFAULT_DIR = '/run/credentials/olympus.service';
const VALID_BACKENDS: ReadonlySet<string> = new Set([
  'macos-keychain',
  'linux-secret-service',
  'systemd-cred',
  'key-file',
]);
const SAFE_KEY_RE = /^[A-Za-z0-9._:@/-]+$/;
const SAFE_LABEL_RE = /^[A-Za-z0-9._:-]+$/;

const DEFAULT_IO: CredentialFileIo = {
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  chmodSync,
  renameSync,
  unlinkSync,
};

const writeChains = new Map<string, Promise<void>>();
const refreshChains = new Map<string, Promise<void>>();

function fail(code: CredentialErrorCode, msg: string): never {
  throw new CredentialStoreError(code, msg);
}

async function serializeByKey<T>(
  chains: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const tail = prev.then(() => gate);
  chains.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (chains.get(key) === tail) chains.delete(key);
  }
}

function toNullProtoRecords(raw: Record<string, StoredRecord>): Record<string, StoredRecord> {
  const clean = Object.create(null) as Record<string, StoredRecord>;
  for (const key of Object.keys(raw)) {
    clean[key] = raw[key]!;
  }
  return clean;
}

function assertPrivateFile(filePath: string): void {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    fail('credentials_path_unsafe', 'must be a regular non-symlink file');
  }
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

function writeAllSync(io: CredentialFileIo, fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.length) {
    const written = io.writeSync(fd, buf, offset, buf.length - offset, offset);
    if (written <= 0) {
      fail('credentials_write_failed', 'short write to credential temp file');
    }
    offset += written;
  }
}

function safeUnlink(io: CredentialFileIo, filePath: string): void {
  try {
    io.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup of temp file after a write failure.
  }
}

function writeFileAtomicSync(
  filePath: string,
  data: string,
  io: CredentialFileIo,
  onBeforeRename?: (targetPath: string, tmpPath: string) => void,
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: MODE_DIR_PRIVATE });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  const fd = io.openSync(tmpPath, 'wx', MODE_FILE_PRIVATE);
  let closed = false;
  let renamed = false;
  try {
    const buf = Buffer.from(data, 'utf8');
    writeAllSync(io, fd, buf);
    io.fsyncSync(fd);
    io.closeSync(fd);
    closed = true;
    io.chmodSync(tmpPath, MODE_FILE_PRIVATE);
    if (onBeforeRename) onBeforeRename(filePath, tmpPath);
    io.renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!closed) {
      try {
        io.closeSync(fd);
      } catch {
        // Preserve original write/fsync failure.
      }
    }
    if (!renamed && !onBeforeRename) {
      safeUnlink(io, tmpPath);
    } else if (!renamed && onBeforeRename) {
      // Leave orphaned temp file only if onBeforeRename aborted; clean up earlier write failures.
      if (!closed) safeUnlink(io, tmpPath);
    }
  }
  const dirFd = io.openSync(dir, 'r');
  try {
    io.fsyncSync(dirFd);
  } finally {
    io.closeSync(dirFd);
  }
}

function runKeyringCli(
  backend: 'macos-keychain' | 'linux-secret-service',
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
  input?: string,
) {
  const res = spawnSync(cmd, [...args], {
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === 'ETIMEDOUT' || (res.status === null && res.signal === 'SIGKILL')) {
    fail(
      'credentials_keyring_stalled',
      `OS keyring (${backend}) did not answer within ${timeoutMs}ms (KEYRING_COMMAND_STALL_MS)`,
    );
  }
  return res;
}

function resolveDefaultKeyring(
  targetPlatform: NodeJS.Platform,
  timeoutMs: number,
  commandOverride?: string,
): KeyringAdapter | null {
  if (targetPlatform === 'darwin') {
    const bin = commandOverride ?? '/usr/bin/security';
    return {
      backend: 'macos-keychain',
      get(service, account) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account)) {
          return { status: 'unavailable' };
        }
        const res = runKeyringCli(
          'macos-keychain',
          bin,
          ['find-generic-password', '-a', account, '-s', service, '-w'],
          timeoutMs,
        );
        if (res.error) return { status: 'unavailable' };
        if (res.status === 0) {
          const val = (res.stdout ?? '').trim();
          return val ? { status: 'ok', value: val } : { status: 'not_found' };
        }
        return res.status === MACOS_ERR_SEC_ITEM_NOT_FOUND
          ? { status: 'not_found' }
          : { status: 'unavailable' };
      },
      set(service, account, value) {
        if (
          !SAFE_LABEL_RE.test(service) ||
          !SAFE_LABEL_RE.test(account) ||
          !/^[A-Za-z0-9+/=]+$/.test(value)
        ) {
          return 'unavailable';
        }
        // Pass secret via `security -i` stdin so the wrapping key never appears in process argv.
        const stdin = `add-generic-password -U -a ${account} -s ${service} -w ${value}\n`;
        const res = runKeyringCli('macos-keychain', bin, ['-i'], timeoutMs, stdin);
        return !res.error && res.status === 0 ? 'ok' : 'unavailable';
      },
    };
  }
  if (targetPlatform === 'linux') {
    const bin = commandOverride ?? 'secret-tool';
    return {
      backend: 'linux-secret-service',
      get(service, account) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account)) {
          return { status: 'unavailable' };
        }
        const res = runKeyringCli(
          'linux-secret-service',
          bin,
          ['lookup', 'service', service, 'account', account],
          timeoutMs,
        );
        if (res.error) return { status: 'unavailable' };
        if (res.status === 0) {
          const val = (res.stdout ?? '').trim();
          return val ? { status: 'ok', value: val } : { status: 'not_found' };
        }
        return res.status === 1 && !(res.stderr ?? '').trim()
          ? { status: 'not_found' }
          : { status: 'unavailable' };
      },
      set(service, account, value) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account)) {
          return 'unavailable';
        }
        // `secret-tool store` reads the secret exclusively from stdin (never argv).
        const res = runKeyringCli(
          'linux-secret-service',
          bin,
          ['store', '--label=Olympus Credentials Key', 'service', service, 'account', account],
          timeoutMs,
          value,
        );
        return !res.error && res.status === 0 ? 'ok' : 'unavailable';
      },
    };
  }
  return null;
}

function matchesRequestedMode(
  mode: 'auto' | 'keyring' | 'systemd-cred' | 'key-file',
  backend: CredentialKeyBackend,
): boolean {
  if (mode === 'auto') return true;
  if (mode === 'keyring') {
    return backend === 'macos-keychain' || backend === 'linux-secret-service';
  }
  return mode === backend;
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
  private readonly dataDir: string;
  private readonly limits: Limits;
  private readonly systemdKeyPath: string | null;
  private readonly keyBackendMode: 'auto' | 'keyring' | 'systemd-cred' | 'key-file';
  private readonly targetPlatform: NodeJS.Platform;
  private readonly keyringCommand?: string;
  private readonly keyring: KeyringAdapter | null;
  private readonly keyringAccount: string;
  private readonly onBeforeAtomicRename?: (targetPath: string, tmpPath: string) => void;
  private readonly io: CredentialFileIo;

  constructor(options: FileCredentialStoreOptions) {
    if (
      !options.limits ||
      typeof options.limits !== 'object' ||
      typeof options.limits.KEYRING_COMMAND_STALL_MS !== 'number'
    ) {
      fail(
        'credentials_key_invalid',
        'merged limits object with KEYRING_COMMAND_STALL_MS is required',
      );
    }
    this.dataDir = options.dataDir;
    this.limits = options.limits;
    const absDir = resolve(options.dataDir);
    const targetPlatform = options.platform ?? process.platform;
    this.credentialsPath = resolve(options.credentialsPath ?? join(absDir, 'credentials.enc'));
    this.keyFilePath = resolve(
      options.keyFilePath ?? join(dirname(this.credentialsPath), 'credentials.key'),
    );
    const sdDir =
      options.systemdCredentialsDir ??
      (targetPlatform === 'linux' ? SYSTEMD_DEFAULT_DIR : undefined);
    this.systemdKeyPath = sdDir ? join(resolve(sdDir), SYSTEMD_CRED_FILENAME) : null;
    this.keyBackendMode = options.keyBackend ?? 'auto';
    this.targetPlatform = targetPlatform;
    this.keyringCommand = options.keyringCommand;
    const skipKeyring =
      this.keyBackendMode === 'key-file' || this.keyBackendMode === 'systemd-cred';
    this.keyring =
      options.keyring ??
      (skipKeyring
        ? null
        : resolveDefaultKeyring(
            targetPlatform,
            this.limits.KEYRING_COMMAND_STALL_MS,
            options.keyringCommand,
          ));
    const pathHash = createHash('sha256').update(this.credentialsPath, 'utf8').digest('hex');
    this.keyringAccount = `store-${pathHash}`;
    this.onBeforeAtomicRename = options.onBeforeAtomicRename;
    this.io = options.io ? { ...DEFAULT_IO, ...options.io } : DEFAULT_IO;
  }

  private readSystemdKey(): Buffer | null {
    if (!this.systemdKeyPath || !existsSync(this.systemdKeyPath)) return null;
    const st = lstatSync(this.systemdKeyPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      fail('credentials_path_unsafe', 'systemd credential must be a regular file');
    }
    return parseKeyMaterial(readFileSync(this.systemdKeyPath));
  }

  private resolveKeyForBackend(backend: CredentialKeyBackend): Buffer {
    if (!matchesRequestedMode(this.keyBackendMode, backend)) {
      fail(
        'credentials_key_backend_mismatch',
        `existing credentials file requires key backend "${backend}", refusing "${this.keyBackendMode}"`,
      );
    }
    if (backend === 'macos-keychain' || backend === 'linux-secret-service') {
      if (!this.keyring || this.keyring.backend !== backend) {
        fail('credentials_key_missing', `OS keyring backend "${backend}" unavailable`);
      }
      const res = this.keyring.get(KEYRING_SERVICE, this.keyringAccount);
      if (res.status !== 'ok') {
        fail('credentials_key_missing', `wrapping key not found in OS keyring "${backend}"`);
      }
      return parseKeyMaterial(Buffer.from(res.value, 'utf8'));
    }
    if (backend === 'systemd-cred') {
      return (
        this.readSystemdKey() ??
        fail('credentials_key_missing', 'systemd encrypted credential missing')
      );
    }
    if (!existsSync(this.keyFilePath)) {
      fail('credentials_key_missing', 'wrapping key file missing');
    }
    assertPrivateFile(this.keyFilePath);
    return parseKeyMaterial(readFileSync(this.keyFilePath));
  }

  private provisionKeyForNewStore(): {
    readonly key: Buffer;
    readonly backend: CredentialKeyBackend;
  } {
    if ((this.keyBackendMode === 'auto' || this.keyBackendMode === 'keyring') && this.keyring) {
      const existing = this.keyring.get(KEYRING_SERVICE, this.keyringAccount);
      if (existing.status === 'ok') {
        return {
          key: parseKeyMaterial(Buffer.from(existing.value, 'utf8')),
          backend: this.keyring.backend,
        };
      }
      if (existing.status === 'not_found') {
        const generated = randomBytes(KEY_BYTES);
        const stored = this.keyring.set(
          KEYRING_SERVICE,
          this.keyringAccount,
          generated.toString('base64'),
        );
        if (stored === 'ok') {
          return { key: generated, backend: this.keyring.backend };
        }
        generated.fill(0);
      }
      if (this.keyBackendMode === 'keyring') {
        fail('credentials_key_missing', 'OS keyring backend unavailable');
      }
    }
    if (this.keyBackendMode === 'auto' || this.keyBackendMode === 'systemd-cred') {
      const sdKey = this.readSystemdKey();
      if (sdKey) return { key: sdKey, backend: 'systemd-cred' };
      if (this.keyBackendMode === 'systemd-cred') {
        fail('credentials_key_missing', 'systemd encrypted credential unavailable');
      }
    }
    if (existsSync(this.keyFilePath)) {
      assertPrivateFile(this.keyFilePath);
      return { key: parseKeyMaterial(readFileSync(this.keyFilePath)), backend: 'key-file' };
    }
    const generated = randomBytes(KEY_BYTES);
    writeFileAtomicSync(this.keyFilePath, `${generated.toString('base64')}\n`, this.io);
    return { key: generated, backend: 'key-file' };
  }

  private readExisting(): {
    readonly payload: CredentialsPayload;
    readonly backend: CredentialKeyBackend;
  } | null {
    if (!existsSync(this.credentialsPath)) return null;
    assertPrivateFile(this.credentialsPath);
    let env: EncryptedEnvelope;
    try {
      env = JSON.parse(readFileSync(this.credentialsPath, 'utf8')) as EncryptedEnvelope;
    } catch {
      return fail('credentials_envelope_invalid', 'credentials envelope is not valid JSON');
    }
    if (
      !env ||
      env.version !== 2 ||
      env.algorithm !== 'aes-256-gcm' ||
      !VALID_BACKENDS.has(env.key_backend) ||
      typeof env.iv !== 'string' ||
      typeof env.tag !== 'string' ||
      typeof env.ciphertext !== 'string'
    ) {
      fail('credentials_envelope_invalid', 'unsupported or malformed credentials envelope');
    }
    const iv = Buffer.from(env.iv, 'base64');
    const tag = Buffer.from(env.tag, 'base64');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      fail('credentials_envelope_invalid', 'invalid AES-GCM IV or tag');
    }
    const key = this.resolveKeyForBackend(env.key_backend);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(`olympus-credentials:v2:${env.key_backend}`, 'utf8'));
      decipher.setAuthTag(tag);
      const clear = Buffer.concat([
        decipher.update(Buffer.from(env.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      const parsed = JSON.parse(clear) as CredentialsPayload;
      if (
        !parsed ||
        parsed.version !== 2 ||
        !parsed.records ||
        typeof parsed.records !== 'object' ||
        Array.isArray(parsed.records)
      ) {
        fail('credentials_envelope_invalid', 'invalid credentials payload structure');
      }
      return {
        payload: {
          version: 2,
          updated_at: parsed.updated_at,
          records: toNullProtoRecords(parsed.records),
        },
        backend: env.key_backend,
      };
    } catch (err) {
      if (err instanceof CredentialStoreError) throw err;
      return fail('credentials_decrypt_failed', 'credentials authentication or decryption failed');
    } finally {
      key.fill(0);
    }
  }

  private writePayload(
    records: Record<string, StoredRecord>,
    existingBackend: CredentialKeyBackend | null,
  ): void {
    const { key, backend } = existingBackend
      ? { key: this.resolveKeyForBackend(existingBackend), backend: existingBackend }
      : this.provisionKeyForNewStore();
    const iv = randomBytes(IV_BYTES);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(`olympus-credentials:v2:${backend}`, 'utf8'));
      const sorted = Object.create(null) as Record<string, StoredRecord>;
      for (const k of Object.keys(records).sort((a, b) => a.localeCompare(b))) {
        sorted[k] = records[k]!;
      }
      const payload: CredentialsPayload = {
        version: 2,
        updated_at: Date.now(),
        records: sorted,
      };
      const plaintext = JSON.stringify(payload);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const envelope: EncryptedEnvelope = {
        version: 2,
        algorithm: 'aes-256-gcm',
        key_backend: backend,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      };
      writeFileAtomicSync(
        this.credentialsPath,
        `${JSON.stringify(envelope, null, 2)}\n`,
        this.io,
        this.onBeforeAtomicRename,
      );
    } finally {
      key.fill(0);
    }
  }

  private serializeWrite<T>(fn: () => T): Promise<T> {
    return serializeByKey(writeChains, this.credentialsPath, fn);
  }

  async get(key: string): Promise<CredentialRecord | null> {
    if (!SAFE_KEY_RE.test(key)) fail('credentials_invalid_key', 'invalid credential key');
    const existing = this.readExisting();
    if (!existing || !Object.hasOwn(existing.payload.records, key)) return null;
    const rec = existing.payload.records[key]!;
    return {
      key,
      secret: rec.secret,
      updated_at: rec.updated_at,
      ...(rec.metadata ? { metadata: { ...rec.metadata } } : {}),
    };
  }

  async set(key: string, secret: string, metadata?: CredentialMetadata): Promise<void> {
    if (!SAFE_KEY_RE.test(key)) fail('credentials_invalid_key', 'invalid credential key');
    if (!secret) fail('credentials_invalid_secret', 'credential secret must be non-empty');
    holdDataFolder(this.dataDir);
    await this.serializeWrite(() => {
      const existing = this.readExisting();
      const records = existing
        ? toNullProtoRecords(existing.payload.records)
        : (Object.create(null) as Record<string, StoredRecord>);
      const cleanMeta = sanitizeMetadata(metadata);
      records[key] = {
        secret,
        updated_at: Date.now(),
        ...(cleanMeta ? { metadata: cleanMeta } : {}),
      };
      this.writePayload(records, existing?.backend ?? null);
    });
  }

  async delete(key: string): Promise<boolean> {
    if (!SAFE_KEY_RE.test(key)) fail('credentials_invalid_key', 'invalid credential key');
    holdDataFolder(this.dataDir);
    return this.serializeWrite(() => {
      const existing = this.readExisting();
      if (!existing || !Object.hasOwn(existing.payload.records, key)) return false;
      const records = toNullProtoRecords(existing.payload.records);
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
    holdDataFolder(this.dataDir);
    return serializeByKey(refreshChains, `${this.credentialsPath}\0${accountId}`, fn);
  }

  /** Exposed read-only view of the injected merged limits object. */
  getLimits(): Limits {
    return this.limits;
  }

  /**
   * Re-encrypts `credentials.enc` under a new key backend while preserving every stored secret.
   * Caller must stop the engine first (`holdDataFolder` rejects concurrent engine writers).
   */
  async rekeyTo(
    target: 'keyring' | 'systemd-cred' | 'key-file',
  ): Promise<RekeyCredentialStoreResult> {
    holdDataFolder(this.dataDir);
    return this.serializeWrite(() => {
      const existing = this.readExisting();
      const records = existing
        ? toNullProtoRecords(existing.payload.records)
        : (Object.create(null) as Record<string, StoredRecord>);
      const recordCount = Object.keys(records).length;
      if (existing && matchesRequestedMode(target, existing.backend)) {
        return {
          previous_backend: existing.backend,
          new_backend: existing.backend,
          record_count: recordCount,
          changed: false,
        };
      }
      const targetStore = new FileCredentialStore({
        dataDir: this.dataDir,
        limits: this.limits,
        credentialsPath: this.credentialsPath,
        keyFilePath: this.keyFilePath,
        ...(this.systemdKeyPath ? { systemdCredentialsDir: dirname(this.systemdKeyPath) } : {}),
        keyBackend: target,
        platform: this.targetPlatform,
        ...(this.keyringCommand ? { keyringCommand: this.keyringCommand } : {}),
        ...(this.keyring ? { keyring: this.keyring } : {}),
        onBeforeAtomicRename: this.onBeforeAtomicRename,
        io: this.io,
      });
      targetStore.writePayload(records, null);
      const written = targetStore.readExisting();
      const newBackend: CredentialKeyBackend =
        written?.backend ??
        (target === 'key-file'
          ? 'key-file'
          : target === 'systemd-cred'
            ? 'systemd-cred'
            : 'macos-keychain');
      return {
        previous_backend: existing?.backend ?? null,
        new_backend: newBackend,
        record_count: recordCount,
        changed: true,
      };
    });
  }
}

export interface RekeyCredentialStoreOptions
  extends Omit<FileCredentialStoreOptions, 'keyBackend'> {
  readonly toBackend: 'keyring' | 'systemd-cred' | 'key-file';
}

export interface RekeyCredentialStoreResult {
  readonly previous_backend: CredentialKeyBackend | null;
  readonly new_backend: CredentialKeyBackend;
  readonly record_count: number;
  readonly changed: boolean;
}

export function createCredentialStore(options: FileCredentialStoreOptions): FileCredentialStore {
  return new FileCredentialStore(options);
}

export function rekeyCredentialStore(
  options: RekeyCredentialStoreOptions,
): Promise<RekeyCredentialStoreResult> {
  const { toBackend, ...storeOpts } = options;
  const store = new FileCredentialStore({ ...storeOpts, keyBackend: 'auto' });
  return store.rekeyTo(toBackend);
}
