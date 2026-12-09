// Kernel-enforced exclusive data-folder lock (Wall 3: one process writes a data folder).
// Holds an advisory OS flock(2) on an open descriptor for `<dataDir>/.olympus.lock` for the
// life of the process. No PID file, no file content, nothing to clean after a crash: the
// kernel drops the lock immediately when the process exits or is killed with SIGKILL.

import { dlopen } from 'bun:ffi';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const LOCK_FILENAME = '.olympus.lock';
const MODE_DIR_PRIVATE = 0o700; // number-ok: POSIX owner-only directory mode
const MODE_FILE_PRIVATE = 0o600; // number-ok: POSIX owner-only file mode
const LOCK_EX = 2; // number-ok: POSIX/BSD/Linux flock(2) exclusive lock
const LOCK_NB = 4; // number-ok: POSIX/BSD/Linux flock(2) non-blocking flag
const LOCK_UN = 8; // number-ok: POSIX/BSD/Linux flock(2) unlock flag

type FlockFn = (fd: number, operation: number) => number;

let cachedFlock: FlockFn | null = null;

function loadFlock(): FlockFn {
  if (cachedFlock) return cachedFlock;
  const candidates =
    process.platform === 'darwin'
      ? ['/usr/lib/libSystem.B.dylib', 'libSystem.B.dylib']
      : ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1', 'libc.so'];
  const errors: string[] = [];
  for (const libPath of candidates) {
    try {
      const lib = dlopen<{ readonly flock: FlockFn }>(libPath, {
        flock: { args: ['i32', 'i32'], returns: 'i32' },
      });
      cachedFlock = lib.symbols.flock;
      return cachedFlock;
    } catch (err) {
      errors.push(`${libPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`Unable to load OS flock(2) via bun:ffi: ${errors.join('; ')}`);
}

export class DataFolderLockedError extends Error {
  readonly code = 'data_folder_locked' as const;
  readonly dataDir: string;

  constructor(dataDir: string) {
    super(`data_folder_locked: data folder "${dataDir}" is already held by another process`);
    this.name = 'DataFolderLockedError';
    this.dataDir = dataDir;
  }
}

export interface DataFolderHold {
  readonly dataDir: string;
  readonly canonicalDir: string;
  readonly lockPath: string;
  readonly released: boolean;
  release(): void;
}

interface ActiveHoldEntry {
  readonly hold: DataFolderHold;
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
}

const activeHolds = new Map<string, ActiveHoldEntry>();

function isSameInode(entry: ActiveHoldEntry): boolean {
  try {
    const fdStat = fstatSync(entry.fd);
    const pathStat = lstatSync(entry.hold.lockPath);
    return (
      !pathStat.isSymbolicLink() &&
      pathStat.isFile() &&
      fdStat.dev === entry.dev &&
      fdStat.ino === entry.ino &&
      pathStat.dev === entry.dev &&
      pathStat.ino === entry.ino
    );
  } catch {
    return false;
  }
}

export function holdDataFolder(dataDir: string): DataFolderHold {
  const absDir = resolve(dataDir);
  mkdirSync(absDir, { recursive: true, mode: MODE_DIR_PRIVATE });
  const canonicalDir = realpathSync(absDir);

  const existing = activeHolds.get(canonicalDir);
  if (existing && !existing.hold.released) {
    if (isSameInode(existing)) return existing.hold;
    existing.hold.release();
  }

  const lockPath = join(canonicalDir, LOCK_FILENAME);
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW;
  const fd = openSync(lockPath, flags, MODE_FILE_PRIVATE);
  const flock = loadFlock();
  const rc = flock(fd, LOCK_EX | LOCK_NB);
  if (rc !== 0) {
    closeSync(fd);
    throw new DataFolderLockedError(dataDir);
  }

  const st = fstatSync(fd);
  let released = false;
  const hold: DataFolderHold = {
    dataDir,
    canonicalDir,
    lockPath,
    get released() {
      return released;
    },
    release() {
      if (released) return;
      released = true;
      const current = activeHolds.get(canonicalDir);
      if (current?.hold === hold) activeHolds.delete(canonicalDir);
      try {
        flock(fd, LOCK_UN);
      } finally {
        closeSync(fd);
      }
    },
  };

  activeHolds.set(canonicalDir, { hold, fd, dev: st.dev, ino: st.ino });
  return hold;
}
