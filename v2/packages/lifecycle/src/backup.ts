// Single-file AES-256-GCM encrypted backup & restore (M4, Plan §3.3, R43, R50).
// Never imports SQLite directly; live snapshots are delegated to Store.snapshotTo().

import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { openOwnedDir } from '@olympus/memory-core/owned-dir';
import { holdDataFolder } from './data-folder-hold.ts';

export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_SECRET_PURGE_NOTICE =
  'Backups taken before a Secret purge are not reached by later purges.';

const MAGIC = Buffer.from('OLYMPUS_BAK2', 'ascii');
const SALT_LEN = 32; // number-ok: scrypt 256-bit salt
const IV_LEN = 12; // number-ok: AES-GCM standard 96-bit nonce
const AUTH_TAG_LEN = 16; // number-ok: AES-256-GCM authentication tag length
const HEADER_LEN = 12 + 1 + SALT_LEN + IV_LEN; // number-ok: magic(12)+ver(1)+salt(32)+iv(12)
const KEY_LEN = 32; // number-ok: AES-256 key length
const SCRYPT_OPTS = { N: 16_384, r: 8, p: 1 } as const; // number-ok: RFC 7914 interactive scrypt params
const MIN_PASSPHRASE_LEN = 8; // number-ok: minimum backup passphrase length
const FILE_MODE = 0o600; // number-ok: owner-only POSIX file mode
const DIR_MODE = 0o700; // number-ok: owner-only POSIX directory mode
const ALLOWED_TOP_FILES = new Set([
  'olympus.db',
  'policy.json',
  'limits.yaml',
  'models.yaml',
  'credentials.enc',
]);
const MEDIA_CACHE_RE = /^media-cache\/[a-f0-9]{64}\.jpg$/;

export type BackupErrorCode =
  | 'backup_invalid_input'
  | 'backup_auth_failed'
  | 'backup_corrupt'
  | 'backup_target_exists';

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

export interface BackupEntryMeta {
  readonly rel_path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface BackupManifest {
  readonly format_version: number;
  readonly created_at: number;
  readonly secret_purge_notice: string;
  readonly entries: readonly BackupEntryMeta[];
}

export interface CreateBackupOptions {
  readonly dataDir: string;
  readonly outputPath: string;
  readonly passphrase: string;
  readonly snapshotDb?: (destPath: string) => Promise<void>;
  readonly includeCredentials?: boolean;
  readonly includeMedia?: boolean;
  readonly nowMs?: () => number;
}

export interface CreateBackupResult {
  readonly output_path: string;
  readonly bytes: number;
  readonly manifest: BackupManifest;
  readonly secret_purge_notice: string;
}

export interface RestoreBackupOptions {
  readonly backupPath: string;
  readonly targetDataDir: string;
  readonly passphrase: string;
  readonly force?: boolean;
}

export interface RestoreBackupResult {
  readonly target_data_dir: string;
  readonly restored_files: readonly string[];
  readonly manifest: BackupManifest;
  readonly secret_purge_notice: string;
}

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

function assertPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LEN) {
    throw new BackupError(
      'backup_invalid_input',
      `Backup passphrase must be at least ${MIN_PASSPHRASE_LEN} characters.`,
    );
  }
}

function assertAbsPath(p: string, name: string): void {
  if (!p || !isAbsolute(p)) {
    throw new BackupError('backup_invalid_input', `${name} must be an absolute path.`);
  }
}

function isAllowedRelPath(rel: string): boolean {
  if (!rel || rel.includes('\0') || rel.includes('..') || rel.startsWith('/')) return false;
  return ALLOWED_TOP_FILES.has(rel) || MEDIA_CACHE_RE.test(rel);
}

function writeAtomic0600(destPath: string, data: Buffer): void {
  mkdirSync(dirname(destPath), { recursive: true, mode: DIR_MODE });
  const tmp = `${destPath}.tmp-${randomBytes(8).toString('hex')}`; // number-ok: 8 random bytes for temp suffix
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: FILE_MODE });
    const fd = openSync(tmp, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, destPath);
    chmodSync(destPath, FILE_MODE);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort temp cleanup on failure.
    }
    throw err;
  }
}

function encodeBundle(
  manifest: BackupManifest,
  entries: readonly { meta: BackupEntryMeta; bytes: Buffer }[],
): Buffer {
  const headerJson = Buffer.from(JSON.stringify(manifest), 'utf8');
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4); // number-ok: uint32 big-endian length prefix
    b.writeUInt32BE(n, 0);
    return b;
  };
  const parts: Buffer[] = [u32(headerJson.length), headerJson];
  for (const e of entries) parts.push(u32(e.bytes.length), e.bytes);
  return Buffer.concat(parts);
}

function decodeBundle(raw: Buffer): { manifest: BackupManifest; files: Map<string, Buffer> } {
  if (raw.length < 4) throw new BackupError('backup_corrupt', 'Backup payload is truncated.'); // number-ok: uint32 length prefix
  const hdrLen = raw.readUInt32BE(0);
  let pos = 4; // number-ok: advance past uint32 header length
  if (pos + hdrLen > raw.length) {
    throw new BackupError('backup_corrupt', 'Backup manifest length exceeds payload.');
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(raw.subarray(pos, pos + hdrLen).toString('utf8')) as BackupManifest;
  } catch {
    throw new BackupError('backup_corrupt', 'Backup manifest is not valid JSON.');
  }
  pos += hdrLen;
  if (manifest?.format_version !== BACKUP_FORMAT_VERSION || !Array.isArray(manifest.entries)) {
    throw new BackupError('backup_corrupt', 'Unsupported or damaged backup manifest.');
  }
  const files = new Map<string, Buffer>();
  for (const entry of manifest.entries) {
    if (!isAllowedRelPath(entry.rel_path) || pos + 4 > raw.length) {
      throw new BackupError('backup_corrupt', `Invalid backup entry: ${String(entry?.rel_path)}`);
    }
    const sz = raw.readUInt32BE(pos);
    pos += 4; // number-ok: advance past uint32 entry length
    if (sz !== entry.size || pos + sz > raw.length) {
      throw new BackupError('backup_corrupt', `Truncated backup entry: ${entry.rel_path}`);
    }
    const bytes = raw.subarray(pos, pos + sz);
    pos += sz;
    if (sha256Hex(bytes) !== entry.sha256) {
      throw new BackupError('backup_corrupt', `Checksum mismatch for ${entry.rel_path}.`);
    }
    files.set(entry.rel_path, bytes);
  }
  return { manifest, files };
}

function decryptArchive(archive: Buffer, passphrase: string): Buffer {
  if (archive.length < HEADER_LEN + AUTH_TAG_LEN) {
    throw new BackupError('backup_corrupt', 'Backup file is too small.');
  }
  if (Buffer.compare(archive.subarray(0, MAGIC.length), MAGIC) !== 0) {
    throw new BackupError('backup_corrupt', 'Not an Olympus 2.0 encrypted backup file.');
  }
  if (archive[MAGIC.length] !== BACKUP_FORMAT_VERSION) {
    throw new BackupError(
      'backup_corrupt',
      `Unsupported backup version: ${String(archive[MAGIC.length])}.`,
    );
  }
  const saltStart = MAGIC.length + 1;
  const ivStart = saltStart + SALT_LEN;
  const header = archive.subarray(0, HEADER_LEN);
  const key = scryptSync(passphrase, archive.subarray(saltStart, ivStart), KEY_LEN, SCRYPT_OPTS);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, archive.subarray(ivStart, HEADER_LEN));
    decipher.setAAD(header);
    decipher.setAuthTag(archive.subarray(HEADER_LEN, HEADER_LEN + AUTH_TAG_LEN));
    return gunzipSync(
      Buffer.concat([
        decipher.update(archive.subarray(HEADER_LEN + AUTH_TAG_LEN)),
        decipher.final(),
      ]),
    );
  } catch {
    throw new BackupError(
      'backup_auth_failed',
      'Wrong passphrase or tampered encrypted backup file.',
    );
  }
}

export async function createEncryptedBackup(
  options: CreateBackupOptions,
): Promise<CreateBackupResult> {
  assertPassphrase(options.passphrase);
  assertAbsPath(options.dataDir, 'dataDir');
  assertAbsPath(options.outputPath, 'outputPath');
  const dataDir = resolve(options.dataDir);
  if (!options.snapshotDb) holdDataFolder(dataDir);
  const workDir = openOwnedDir({
    parent: dataDir,
    name: 'lifecycle-work',
    owner: '@olympus/lifecycle',
  });
  const leaf = workDir.makeLeaf('bak');
  try {
    const packed: { meta: BackupEntryMeta; bytes: Buffer }[] = [];
    const addFile = (relPath: string, fullPath: string): void => {
      const st = lstatSync(fullPath, { throwIfNoEntry: false });
      if (!st?.isFile()) return;
      const bytes = readFileSync(fullPath);
      packed.push({
        meta: { rel_path: relPath, size: bytes.length, sha256: sha256Hex(bytes) },
        bytes,
      });
    };
    const snapPath = join(leaf, 'olympus.db');
    if (options.snapshotDb) {
      await options.snapshotDb(snapPath);
      addFile('olympus.db', snapPath);
    } else {
      addFile('olympus.db', join(dataDir, 'olympus.db'));
    }
    for (const name of ['policy.json', 'limits.yaml', 'models.yaml'])
      addFile(name, join(dataDir, name));
    if (options.includeCredentials !== false)
      addFile('credentials.enc', join(dataDir, 'credentials.enc'));
    if (options.includeMedia) {
      const mediaDir = join(dataDir, 'media-cache');
      if (lstatSync(mediaDir, { throwIfNoEntry: false })?.isDirectory()) {
        for (const name of readdirSync(mediaDir).sort()) {
          const rel = `media-cache/${name}`;
          if (MEDIA_CACHE_RE.test(rel)) addFile(rel, join(mediaDir, name));
        }
      }
    }
    const manifest: BackupManifest = {
      format_version: BACKUP_FORMAT_VERSION,
      created_at: (options.nowMs ?? Date.now)(),
      secret_purge_notice: BACKUP_SECRET_PURGE_NOTICE,
      entries: packed.map((p) => p.meta),
    };
    const salt = randomBytes(SALT_LEN);
    const iv = randomBytes(IV_LEN);
    const header = Buffer.concat([MAGIC, Buffer.from([BACKUP_FORMAT_VERSION]), salt, iv]);
    const cipher = createCipheriv(
      'aes-256-gcm',
      scryptSync(options.passphrase, salt, KEY_LEN, SCRYPT_OPTS),
      iv,
    );
    cipher.setAAD(header);
    const ciphertext = Buffer.concat([
      cipher.update(gzipSync(encodeBundle(manifest, packed))),
      cipher.final(),
    ]);
    const archive = Buffer.concat([header, cipher.getAuthTag(), ciphertext]);
    writeAtomic0600(options.outputPath, archive);
    return {
      output_path: options.outputPath,
      bytes: archive.length,
      manifest,
      secret_purge_notice: BACKUP_SECRET_PURGE_NOTICE,
    };
  } finally {
    workDir.removeLeafTree(leaf);
  }
}

export function inspectEncryptedBackup(backupPath: string, passphrase: string): BackupManifest {
  assertPassphrase(passphrase);
  assertAbsPath(backupPath, 'backupPath');
  return decodeBundle(decryptArchive(readFileSync(backupPath), passphrase)).manifest;
}

export function restoreEncryptedBackup(options: RestoreBackupOptions): RestoreBackupResult {
  assertPassphrase(options.passphrase);
  assertAbsPath(options.backupPath, 'backupPath');
  assertAbsPath(options.targetDataDir, 'targetDataDir');
  const { manifest, files } = decodeBundle(
    decryptArchive(readFileSync(options.backupPath), options.passphrase),
  );
  const targetDir = resolve(options.targetDataDir);
  mkdirSync(targetDir, { recursive: true, mode: DIR_MODE });
  holdDataFolder(targetDir);
  if (!options.force && existsSync(join(targetDir, 'olympus.db'))) {
    throw new BackupError(
      'backup_target_exists',
      `Target data folder already has olympus.db (${targetDir}); pass force: true to overwrite.`,
    );
  }
  if (files.has('olympus.db')) {
    for (const sidecar of ['olympus.db-wal', 'olympus.db-shm']) {
      const p = join(targetDir, sidecar);
      if (lstatSync(p, { throwIfNoEntry: false })?.isFile()) unlinkSync(p);
    }
  }
  const restored: string[] = [];
  for (const [rel, bytes] of files.entries()) {
    writeAtomic0600(join(targetDir, rel), bytes);
    restored.push(rel);
  }
  return {
    target_data_dir: targetDir,
    restored_files: restored,
    manifest,
    secret_purge_notice: manifest.secret_purge_notice || BACKUP_SECRET_PURGE_NOTICE,
  };
}
