// Single synchronous path walk under dataDir (rulings-1405 §§1–2, L0 Amendment 37).
// Checks dataDir's last component is a real directory (not a link), resolves its real path once
// at the top, and walks every component below with lstatSync + realpathSync comparison only.

import { lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ConnectorLocalFailure } from './contracts/connector.ts';

export const OWNER_DIR_MODE = 0o700; // number-ok: POSIX owner-only directory permissions

export function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

export type SafePathResult =
  | { readonly ok: true; readonly fullPath: string; readonly stat: Stats | null }
  | { readonly ok: false; readonly notFound: boolean; readonly failure: ConnectorLocalFailure };

export interface WalkPathOptions {
  readonly createDirs: boolean;
  readonly leaf: 'dir' | 'file' | 'dir-or-missing';
}

const badPath = (message: string): SafePathResult => ({
  ok: false,
  notFound: false,
  failure: { outcome: 'item_bad', message },
});

function fsFail(err: unknown, missingMsg: string, otherMsg: string): SafePathResult {
  const missing = errnoCode(err) === 'ENOENT';
  return {
    ok: false,
    notFound: missing,
    failure: {
      outcome: missing ? 'item_bad' : 'transient',
      message: missing ? missingMsg : otherMsg,
    },
  };
}

/**
 * The ONE synchronous function that walks any path under `dataDir`, one component at a time:
 * checks `dataDir`'s own last component is a directory and not a link, takes its real path once
 * at the top, creates missing directories singly with owner-only mode when `createDirs` is true,
 * and below `dataDir` compares `realpathSync` without ever adopting it.
 */
export function walkPathUnderDataDir(
  dataDir: string,
  targetPath: string,
  opts: WalkPathOptions,
): SafePathResult {
  if (!isAbsolute(dataDir)) return badPath('data directory must be absolute');
  if (!isAbsolute(targetPath)) return badPath('target path must be absolute');

  const cleanBase = dataDir.length > 1 ? dataDir.replace(/\/+$/, '') : dataDir;
  let baseStat: Stats;
  try {
    baseStat = lstatSync(cleanBase);
  } catch (e) {
    if (errnoCode(e) === 'ENOENT') return badPath('data directory not found');
    return fsFail(e, 'data directory not found', 'cannot stat data directory');
  }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    return badPath('data directory is not a real directory');
  }
  let baseReal: string;
  try {
    baseReal = realpathSync(cleanBase);
  } catch (e) {
    return fsFail(e, 'cannot resolve data directory', 'cannot resolve data directory');
  }

  const rel = relative(cleanBase, targetPath);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    return badPath('path escapes data directory');
  }
  const segments = rel === '' ? [] : rel.split(sep);
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || seg.includes('\0')) {
      return badPath('invalid path component under data directory');
    }
  }
  if (segments.length === 0) {
    if (opts.leaf === 'file') return badPath('not a regular file');
    return { ok: true, fullPath: baseReal, stat: baseStat };
  }

  let current = baseReal;
  let lastStat: Stats | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    const isLast = i === segments.length - 1;
    const mustBeDir = !isLast || opts.leaf === 'dir' || opts.leaf === 'dir-or-missing';
    current = join(current, segments[i]!);
    let st: Stats;
    try {
      st = lstatSync(current);
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') return fsFail(e, 'local path not found', 'cannot stat path');
      if (opts.leaf === 'dir-or-missing') {
        return { ok: true, fullPath: current, stat: null };
      }
      if (!opts.createDirs || !mustBeDir) {
        return fsFail(e, 'local path not found', 'cannot stat path');
      }
      try {
        mkdirSync(current, { mode: OWNER_DIR_MODE });
      } catch (mkdirErr) {
        if (errnoCode(mkdirErr) !== 'EEXIST') {
          return fsFail(mkdirErr, 'cannot create directory', 'cannot create directory');
        }
      }
      try {
        st = lstatSync(current);
      } catch (statErr) {
        return fsFail(statErr, 'local path not found', 'cannot stat created directory');
      }
    }
    if (st.isSymbolicLink()) return badPath('symbolic links are not allowed');
    if (mustBeDir) {
      if (!st.isDirectory()) return badPath('local path component is not a directory');
    } else if (!st.isFile()) {
      return badPath('not a regular file');
    }
    let actualReal: string;
    try {
      actualReal = realpathSync(current);
    } catch (e) {
      return fsFail(e, 'cannot resolve local path', 'cannot resolve local path');
    }
    if (actualReal !== current) return badPath('local path realpath mismatch');
    lastStat = st;
  }
  return { ok: true, fullPath: current, stat: lastStat };
}
