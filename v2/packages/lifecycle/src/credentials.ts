// Encrypted credential store (`credentials.enc`) implementing L0's CredentialStore contract
// (Plan 3.3, R12). AES-256-GCM envelope with OS keyring (macOS Keychain via `security -i`,
// Linux Secret Service via `secret-tool`), systemd encrypted credential, and `0600` key-file
// fallback. Never prints, logs, or leaks secret/key values.

import { spawnSync } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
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
  watch,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  CredentialMetadata,
  CredentialRecord,
  CredentialStore,
  Limits,
} from '@olympus/memory-core';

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
const KEYRING_CMD_TIMEOUT_MS = 5_000; // number-ok: OS keyring CLI stall guard pending L0 limit row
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

const inProcessLockWaiters = new Map<string, Set<() => void>>();

function fail(code: CredentialErrorCode, msg: string): never {
  throw new CredentialStoreError(code, msg);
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function tryAcquireLockFile(lockPath: string): 'acquired' | 'busy' | 'empty' {
  try {
    const fd = openSync(lockPath, 'wx', MODE_FILE_PRIVATE);
    try {
      const buf = Buffer.from(`${process.pid}\n`, 'utf8');
      writeAllSync(DEFAULT_IO, fd, buf);
    } finally {
      closeSync(fd);
    }
    return 'acquired';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  let raw = '';
  try {
    raw = readFileSync(lockPath, 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'empty';
    return 'busy';
  }
  if (!raw) return 'empty';
  const pid = parseInt(raw, 10);
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isPidAlive(pid)) {
    const stalePath = `${lockPath}.stale.${randomUUID()}`;
    try {
      renameSync(lockPath, stalePath);
      safeUnlink(DEFAULT_IO, stalePath);
      return 'empty';
    } catch {
      return 'busy';
    }
  }
  return 'busy';
}

function notifyLockWaiters(lockPath: string): void {
  const waiters = inProcessLockWaiters.get(lockPath);
  if (!waiters) return;
  inProcessLockWaiters.delete(lockPath);
  for (const wake of waiters) {
    wake();
  }
}

function releaseLockFile(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  } finally {
    notifyLockWaiters(lockPath);
  }
}

function waitForLockRelease(lockPath: string, immediateRetry: boolean): Promise<void> {
  return new Promise<void>((resolveWait) => {
    let settled = false;
    let watcher: ReturnType<typeof watch> | null = null;
    const wake = (): void => {
      if (settled) return;
      settled = true;
      const set = inProcessLockWaiters.get(lockPath);
      if (set) {
        set.delete(wake);
        if (set.size === 0) inProcessLockWaiters.delete(lockPath);
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore close error on already-closed watcher.
        }
        watcher = null;
      }
      resolveWait();
    };
    let set = inProcessLockWaiters.get(lockPath);
    if (!set) {
      set = new Set();
      inProcessLockWaiters.set(lockPath, set);
    }
    set.add(wake);
    try {
      watcher = watch(dirname(lockPath), () => wake());
      watcher.on('error', () => wake());
    } catch {
      setImmediate(wake);
    }
    if (immediateRetry || !existsSync(lockPath)) {
      setImmediate(wake);
    }
  });
}

async function withFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true, mode: MODE_DIR_PRIVATE });
  while (true) {
    const state = tryAcquireLockFile(lockPath);
    if (state === 'acquired') break;
    await waitForLockRelease(lockPath, state === 'empty');
  }
  try {
    return await fn();
  } finally {
    releaseLockFile(lockPath);
  }
}

function runCli(
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
  input?: string,
) {
  return spawnSync(cmd, [...args], {
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });
}

function resolveDefaultKeyring(
  targetPlatform: NodeJS.Platform,
  timeoutMs: number,
): KeyringAdapter | null {
  if (targetPlatform === 'darwin') {
    return {
      backend: 'macos-keychain',
      get(service, account) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account)) {
          return { status: 'unavailable' };
        }
        const res = runCli(
          '/usr/bin/security',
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
        const res = runCli('/usr/bin/security', ['-i'], timeoutMs, stdin);
        return !res.error && res.status === 0 ? 'ok' : 'unavailable';
      },
    };
  }
  if (targetPlatform === 'linux') {
    return {
      backend: 'linux-secret-service',
      get(service, account) {
        if (!SAFE_LABEL_RE.test(service) || !SAFE_LABEL_RE.test(account)) {
          return { status: 'unavailable' };
        }
        const res = runCli(
          'secret-tool',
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
        const res = runCli(
          'secret-tool',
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
  private readonly limits: Limits;
  private readonly systemdKeyPath: string | null;
  private readonly keyBackendMode: 'auto' | 'keyring' | 'systemd-cred' | 'key-file';
  private readonly keyring: KeyringAdapter | null;
  private readonly keyringAccount: string;
  private readonly onBeforeAtomicRename?: (targetPath: string, tmpPath: string) => void;
  private readonly io: CredentialFileIo;
  private readonly writeLockPath: string;

  constructor(options: FileCredentialStoreOptions) {
    if (!options.limits || typeof options.limits !== 'object') {
      fail('credentials_key_invalid', 'merged limits object is required');
    }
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
    const skipKeyring =
      this.keyBackendMode === 'key-file' || this.keyBackendMode === 'systemd-cred';
    this.keyring =
      options.keyring ??
      (skipKeyring ? null : resolveDefaultKeyring(targetPlatform, KEYRING_CMD_TIMEOUT_MS));
    const pathHash = createHash('sha256').update(this.credentialsPath, 'utf8').digest('hex');
    this.keyringAccount = `store-${pathHash}`;
    this.onBeforeAtomicRename = options.onBeforeAtomicRename;
    this.io = options.io ? { ...DEFAULT_IO, ...options.io } : DEFAULT_IO;
    this.writeLockPath = `${this.credentialsPath}.write.lock`;
  }

  private refreshLockPath(accountId: string): string {
    const acctHash = createHash('sha256').update(accountId, 'utf8').digest('hex');
    return `${this.credentialsPath}.refresh.${acctHash}.lock`;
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
    if (backend === 'macos-keychain' || backend === 'linux-secret-service') {
      if (!this.keyring || this.keyring.backend !== backend) {
        fail('credentials_key_missing', 'OS keyring backend unavailable');
      }
      const res = this.keyring.get(KEYRING_SERVICE, this.keyringAccount);
      if (res.status !== 'ok') {
        fail('credentials_key_missing', 'wrapping key not found in OS keyring');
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
    return withFileLock(this.writeLockPath, async () => fn());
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
    return withFileLock(this.refreshLockPath(accountId), fn);
  }

  /** Exposed read-only view of the injected merged limits object. */
  getLimits(): Limits {
    return this.limits;
  }
}

export function createCredentialStore(options: FileCredentialStoreOptions): FileCredentialStore {
  return new FileCredentialStore(options);
}
