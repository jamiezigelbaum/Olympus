// Pre-migration read-only backup of the v1 data root with SHA-256 manifest (Plan 12 step 1).
// Never opens or copies sign-in or session files; streams entries and bytes (Audit rule 8).

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  assertAbsolutePath,
  assertStageSpace,
  isInsideRealDir,
  resolveRealTarget,
} from '../read/v1-sql.ts';
import { deterministicId } from './people.ts';

const DIR_MODE = 0o700; // number-ok: POSIX owner-only directory mode
const FILE_MODE = 0o600; // number-ok: POSIX owner-only file mode
const COPY_BUF_BYTES = 65_536; // number-ok: 64 KiB fixed streaming copy buffer
const BACKUP_PREFIX = 'v1-pre-migrate-';
const BACKUP_FILES_DIR = 'files';
const MANIFEST_NAME = 'manifest.json';

const FORBIDDEN_BASENAMES = new Set([
  'secrets.enc',
  'secrets.key',
  'worker.env',
  'dashboard-session.secret',
  'handles.json',
  'handles.json.grant-epoch.json',
  'handles.json.unpaired',
  'backup-key.json',
  'zkapi-consult-state.json',
  'credential-broker-state.json',
  'remote-connections.sqlite',
  'install-key.pem',
  'relay-secret',
  'session.db',
  'qr.txt',
  'qr.png',
]);

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:session|connect-relay|pending-oauth)(?:\/|$)/i,
  /(?:^|\/)(?:session\.db|remote-connections\.sqlite)(?:-journal|-wal|-shm)?$/i,
  /(?:^|\/)telegram[^/]*\.session(?:-journal|-wal|-shm)?$/i,
  /(?:^|\/)messaging-capture\.(?!whatsapp\.json$)[^/]+\.json$/i,
  /(?:^|\/)(?:secrets\.enc|handles\.json)\.lock\.db/i,
  /(?:^|\/)(?:credential-broker-state\.json|zkapi-consult-state\.json)\.lock\.db/i,
];

function pathsOverlap(a: string, b: string): boolean {
  return isInsideRealDir(a, b) || isInsideRealDir(b, a);
}

export function validateMigrationFolders(params: {
  readonly root: string;
  readonly dataDir: string;
  readonly workDir: string;
  readonly backupDir: string;
  readonly verifyOnly: boolean;
}): 'overlapping_data_dir' | 'overlapping_work_dir' | 'overlapping_backup_dir' | null {
  const realRoot = resolveRealTarget(assertAbsolutePath(params.root, 'root'));
  const realData = resolveRealTarget(assertAbsolutePath(params.dataDir, 'dataDir'));
  const realWork = resolveRealTarget(assertAbsolutePath(params.workDir, 'workDir'));
  if (pathsOverlap(realData, realRoot)) return 'overlapping_data_dir';
  if (pathsOverlap(realWork, realRoot) || pathsOverlap(realWork, realData)) {
    return 'overlapping_work_dir';
  }
  if (!params.verifyOnly) {
    const realBackup = resolveRealTarget(assertAbsolutePath(params.backupDir, 'backupDir'));
    if (
      pathsOverlap(realBackup, realRoot) ||
      pathsOverlap(realBackup, realData) ||
      pathsOverlap(realBackup, realWork)
    ) {
      return 'overlapping_backup_dir';
    }
  }
  return null;
}

function rootBackupTag(root: string): string {
  const realRoot = realpathSync(root);
  const st = lstatSync(realRoot);
  return deterministicId('root', realRoot, String(st.dev), String(st.ino));
}

function isExcludedPath(relPosix: string): boolean {
  const base = basename(relPosix).toLowerCase();
  return FORBIDDEN_BASENAMES.has(base) || FORBIDDEN_PATTERNS.some((re) => re.test(relPosix));
}

function hasCompletedBackup(backupDir: string, rootTag: string): boolean {
  const suffix = `-${rootTag}`;
  const dir = opendirSync(backupDir);
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (!entry.name.startsWith(BACKUP_PREFIX) || !entry.name.endsWith(suffix)) continue;
      const candidate = join(backupDir, entry.name);
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (
        st &&
        !st.isSymbolicLink() &&
        st.isDirectory() &&
        existsSync(join(candidate, MANIFEST_NAME))
      ) {
        return true;
      }
    }
  } finally {
    dir.closeSync();
  }
  return false;
}

function walkV1Files(
  root: string,
  relPrefix: string,
  onFile: (absPath: string, relPosix: string, size: number) => void,
): void {
  const current = relPrefix ? join(root, relPrefix) : root;
  const dir = opendirSync(current);
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (isExcludedPath(relPosix)) continue;
      const absPath = join(current, entry.name);
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walkV1Files(root, relPosix, onFile);
      else if (st.isFile()) onFile(absPath, relPosix, st.size);
    }
  } finally {
    dir.closeSync();
  }
}

function copyAndHashFile(srcPath: string, dstPath: string, buf: Buffer): string {
  mkdirSync(dirname(dstPath), { recursive: true, mode: DIR_MODE });
  const hash = createHash('sha256');
  const inFd = openSync(srcPath, 'r');
  let outFd: number | null = null;
  try {
    outFd = openSync(dstPath, 'wx', FILE_MODE);
    for (;;) {
      const n = readSync(inFd, buf, 0, buf.length, null);
      if (n === 0) break;
      const slice = n === buf.length ? buf : buf.subarray(0, n);
      hash.update(slice);
      writeSync(outFd, slice);
    }
  } finally {
    closeSync(inFd);
    if (outFd !== null) closeSync(outFd);
  }
  return hash.digest('hex');
}

export type BackupOutcome =
  | { readonly ok: true; readonly skipped: boolean; readonly backupPath: string | null }
  | { readonly ok: false; readonly code: 'insufficient_space' | 'overlapping_backup_dir' };

export function backupV1Root(params: {
  readonly root: string;
  readonly backupDir: string;
  readonly freeBytes?: (path: string) => number;
  readonly onV1Open?: (path: string) => void;
}): BackupOutcome {
  if (pathsOverlap(resolveRealTarget(params.backupDir), resolveRealTarget(params.root))) {
    return { ok: false, code: 'overlapping_backup_dir' };
  }
  const rootTag = rootBackupTag(params.root);
  if (hasCompletedBackup(params.backupDir, rootTag)) {
    return { ok: true, skipped: true, backupPath: null };
  }

  let bytesNeeded = 0;
  walkV1Files(params.root, '', (_abs, _rel, size) => {
    bytesNeeded += size;
  });

  if (params.freeBytes) {
    if (params.freeBytes(params.backupDir) < bytesNeeded) {
      return { ok: false, code: 'insufficient_space' };
    }
  } else {
    try {
      assertStageSpace(params.backupDir, bytesNeeded);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('v1_stage_insufficient_space')) {
        return { ok: false, code: 'insufficient_space' };
      }
      throw err;
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const targetDir = join(params.backupDir, `${BACKUP_PREFIX}${stamp}-${rootTag}`);
  mkdirSync(targetDir, { mode: DIR_MODE });
  const filesDir = join(targetDir, BACKUP_FILES_DIR);
  mkdirSync(filesDir, { mode: DIR_MODE });
  const tmpManifest = join(targetDir, `${MANIFEST_NAME}.tmp`);
  const copyBuf = Buffer.allocUnsafe(COPY_BUF_BYTES);
  const manifestFd = openSync(tmpManifest, 'wx', FILE_MODE);
  let first = true;
  try {
    writeSync(manifestFd, '{');
    walkV1Files(params.root, '', (absPath, relPosix) => {
      params.onV1Open?.(absPath);
      const sha = copyAndHashFile(absPath, join(filesDir, relPosix), copyBuf);
      writeSync(
        manifestFd,
        `${first ? '' : ','}${JSON.stringify(relPosix)}:${JSON.stringify(sha)}`,
      );
      first = false;
    });
    writeSync(manifestFd, '}\n');
  } finally {
    closeSync(manifestFd);
  }
  renameSync(tmpManifest, join(targetDir, MANIFEST_NAME));
  return { ok: true, skipped: false, backupPath: targetDir };
}
