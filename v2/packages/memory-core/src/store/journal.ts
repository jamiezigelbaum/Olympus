// Wall 4 single home for WAL journal settlement, owed local-original / media-cache removal,
// and atomic local-original placement (P10, Amendments 16, 18, 32 & 37).
// Database triggers record debt atomically in `journal_state`, `originals_owed`, and `media_owed`.
// `clearJournal` holds the sole checkpoint call site and the sole unlink call site.

import { lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { accountHelperFolder, accountOriginalPath, mediaCachePath } from '../account-files.ts';
import type { StoreJournalState } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { LEVEL_SECRET } from '../types.ts';
import { walkKeysetPages, type SqliteDatabase } from './driver.ts';
import { originalKindFromRaw } from './helpers.ts';

interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

interface DebtSummary {
  readonly count: number;
  readonly minSince: number | null;
}

const OWNER_DIR_MODE = 0o700; // number-ok: POSIX owner-only directory permissions

export function readJournalOwedSince(db: SqliteDatabase): number | null {
  const row = db
    .prepare('SELECT clear_owed_since FROM journal_state WHERE id = 1', 'journal_read')
    .get<{ clear_owed_since: number | null }>();
  return row?.clear_owed_since ?? null;
}

function readDebtSummary(
  db: SqliteDatabase,
  table: 'originals_owed' | 'media_owed',
  stmtName: string,
): DebtSummary {
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt, MIN(owed_since) AS min_since FROM ${table}`, stmtName)
    .get<{ cnt: number; min_since: number | null }>();
  const count = Number(row?.cnt ?? 0);
  const minSince = row?.min_since == null ? null : Number(row.min_since);
  return { count, minSince };
}

function minTimestamp(...values: readonly (number | null)[]): number | null {
  let best: number | null = null;
  for (const v of values) {
    if (v !== null && (best === null || v < best)) best = v;
  }
  return best;
}

function readCombinedState(db: SqliteDatabase): StoreJournalState {
  const journalOwed = readJournalOwedSince(db);
  const orig = readDebtSummary(db, 'originals_owed', 'orig_owed_summary');
  const media = readDebtSummary(db, 'media_owed', 'media_owed_summary');
  return {
    clear_owed_since: minTimestamp(journalOwed, orig.minSince, media.minSince),
    originals_owed: orig.count,
    media_owed: media.count,
  };
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function isBusyError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : '';
  const msg = typeof e?.message === 'string' ? e.message : '';
  return (
    code.startsWith('SQLITE_BUSY') ||
    code.startsWith('SQLITE_LOCKED') ||
    /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
  );
}

function withNoWait<T>(db: SqliteDatabase, limits: Limits, wait: boolean, fn: () => T): T {
  if (!wait) db.pragma('busy_timeout = 0');
  try {
    return fn();
  } finally {
    if (!wait) db.pragma(`busy_timeout = ${limits.DB_BUSY_TIMEOUT_MS}`);
  }
}

type WalkResult =
  | { readonly ok: true; readonly fullPath: string }
  | { readonly ok: false; readonly notFound: boolean };

// Mirrors `memory-core/src/layout-walk.ts` (`walkPathUnderDataDir`) while `lane/l11` has not
// landed on `v2-m1`; swap to `import { walkPathUnderDataDir } from '../layout-walk.ts'` once merged.
function walkPathUnderDataDir(
  dataDir: string,
  targetPath: string,
  opts: { readonly createDirs: boolean; readonly leaf: 'dir' | 'file' },
): WalkResult {
  if (!isAbsolute(dataDir) || !isAbsolute(targetPath)) return { ok: false, notFound: false };
  const cleanBase = dataDir.length > 1 ? dataDir.replace(/\/+$/, '') : dataDir;
  let baseReal: string;
  try {
    const baseStat = lstatSync(cleanBase);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return { ok: false, notFound: false };
    baseReal = realpathSync(cleanBase);
  } catch {
    return { ok: false, notFound: false };
  }
  const rel = relative(cleanBase, targetPath);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    return { ok: false, notFound: false };
  }
  const segments = rel === '' ? [] : rel.split(sep);
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || seg.includes('\0')) {
      return { ok: false, notFound: false };
    }
  }
  if (segments.length === 0) {
    return opts.leaf === 'file' ? { ok: false, notFound: false } : { ok: true, fullPath: baseReal };
  }
  let cur = baseReal;
  for (let i = 0; i < segments.length; i += 1) {
    const mustBeDir = i < segments.length - 1 || opts.leaf === 'dir';
    cur = join(cur, segments[i]!);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (!isEnoent(err)) return { ok: false, notFound: false };
      if (!opts.createDirs || !mustBeDir) return { ok: false, notFound: true };
      try {
        mkdirSync(cur, { mode: OWNER_DIR_MODE });
      } catch (mkdirErr) {
        if ((mkdirErr as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
          return { ok: false, notFound: false };
        }
      }
      try {
        st = lstatSync(cur);
      } catch {
        return { ok: false, notFound: false };
      }
    }
    if (st.isSymbolicLink()) return { ok: false, notFound: false };
    if (mustBeDir ? !st.isDirectory() : !st.isFile()) return { ok: false, notFound: false };
    try {
      if (realpathSync(cur) !== cur) return { ok: false, notFound: false };
    } catch {
      return { ok: false, notFound: false };
    }
  }
  return { ok: true, fullPath: cur };
}

function isValidHelperRel(helperRel: string): boolean {
  if (helperRel.length === 0 || isAbsolute(helperRel)) return false;
  if (helperRel.includes('\0') || helperRel.includes('\\')) return false;
  for (const part of helperRel.split('/')) {
    if (part.length === 0 || part === '.' || part === '..') return false;
  }
  return true;
}

/** Sole unlink call site in `src/store`. Returns true when the debt is paid (missing or removed). */
function tryPayOwedPath(dataDir: string, buildPath: () => string): boolean {
  let expectedPath: string;
  try {
    expectedPath = buildPath();
  } catch {
    return false;
  }
  const check = walkPathUnderDataDir(dataDir, expectedPath, { createDirs: false, leaf: 'file' });
  if (!check.ok) return check.notFound;
  try {
    unlinkSync(check.fullPath);
    return true;
  } catch (err) {
    return isEnoent(err);
  }
}

/**
 * Pays owed local-original and media-cache removals under the store's write lock (`BEGIN IMMEDIATE`).
 */
function payOwedFiles(db: SqliteDatabase, dataDir: string, limits: Limits, wait: boolean): void {
  const origCount = readDebtSummary(db, 'originals_owed', 'orig_owed_summary').count;
  const mediaCount = readDebtSummary(db, 'media_owed', 'media_owed_summary').count;
  if (origCount === 0 && mediaCount === 0) return;
  try {
    withNoWait(db, limits, wait, () =>
      db.transaction(() => {
        if (origCount > 0) {
          const pageStmt = db.prepare(
            `SELECT account_id, item_id FROM originals_owed
             WHERE (? = 1 OR account_id > ? OR (account_id = ? AND item_id > ?))
             ORDER BY account_id ASC, item_id ASC LIMIT ?`,
            'orig_owed_rows',
          );
          const del = db.prepare(
            'DELETE FROM originals_owed WHERE account_id = ? AND item_id = ?',
            'orig_owed_paid',
          );
          walkKeysetPages<
            { account_id: string; item_id: string },
            readonly [number, string, string]
          >(
            pageStmt,
            limits.STORE_PAGE_ROWS,
            [1, '', ''],
            (last) => [0, last.account_id, last.item_id],
            ([first, acct, item], lim) => [first, acct, acct, item, lim],
            (rows) => {
              for (const r of rows) {
                if (
                  tryPayOwedPath(dataDir, () =>
                    accountOriginalPath(dataDir, r.account_id, r.item_id),
                  )
                ) {
                  del.run(r.account_id, r.item_id);
                }
              }
            },
          );
        }
        if (mediaCount > 0) {
          const pageStmt = db.prepare(
            `SELECT sha256 FROM media_owed
             WHERE (? = 1 OR sha256 > ?) ORDER BY sha256 ASC LIMIT ?`,
            'media_owed_rows',
          );
          const del = db.prepare('DELETE FROM media_owed WHERE sha256 = ?', 'media_owed_paid');
          walkKeysetPages<{ sha256: string }, readonly [number, string]>(
            pageStmt,
            limits.STORE_PAGE_ROWS,
            [1, ''],
            (last) => [0, last.sha256],
            ([first, sha], lim) => [first, sha, lim],
            (rows) => {
              for (const r of rows) {
                if (tryPayOwedPath(dataDir, () => mediaCachePath(dataDir, r.sha256))) {
                  del.run(r.sha256);
                }
              }
            },
          );
        }
      })(),
    );
  } catch (err) {
    if (!isBusyError(err)) throw err;
  }
}

/**
 * Places a committed item's local original under the store's write lock with no wait inside
 * (L0 Amendment 37). One rename or nothing; never throws for a file and never blocks a write.
 */
export function placeOriginalLocked(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  readonly: boolean,
  input: { readonly item_id: string; readonly helper_rel: string },
): 'placed' | 'not_wanted' | 'failed' {
  if (readonly || !isValidHelperRel(input.helper_rel)) return 'failed';
  try {
    return withNoWait(db, limits, false, () =>
      db.transaction<'placed' | 'not_wanted' | 'failed'>(() => {
        const row = db
          .prepare(
            'SELECT account_id, status, tier, original FROM items WHERE id = ?',
            'place_item',
          )
          .get<{ account_id: string; status: string; tier: number; original: string | null }>(
            input.item_id,
          );
        if (
          !row ||
          row.status !== 'live' ||
          Number(row.tier) === LEVEL_SECRET ||
          originalKindFromRaw(row.original) !== 'local'
        ) {
          return 'not_wanted';
        }
        let srcPath: string;
        let destPath: string;
        try {
          srcPath = join(accountHelperFolder(dataDir, row.account_id), input.helper_rel);
          destPath = accountOriginalPath(dataDir, row.account_id, input.item_id);
        } catch {
          return 'failed';
        }
        const src = walkPathUnderDataDir(dataDir, srcPath, { createDirs: false, leaf: 'file' });
        if (!src.ok) {
          if (!src.notFound) return 'failed';
          return walkPathUnderDataDir(dataDir, destPath, { createDirs: false, leaf: 'file' }).ok
            ? 'placed'
            : 'failed';
        }
        const dst = walkPathUnderDataDir(dataDir, destPath, { createDirs: false, leaf: 'file' });
        if (!dst.ok && !dst.notFound) return 'failed';
        const dstDir = walkPathUnderDataDir(dataDir, dirname(destPath), {
          createDirs: true,
          leaf: 'dir',
        });
        if (!dstDir.ok) return 'failed';
        try {
          renameSync(src.fullPath, join(dstDir.fullPath, basename(destPath)));
          return 'placed';
        } catch {
          return 'failed';
        }
      })(),
    );
  } catch {
    return 'failed';
  }
}

/** Sole journal-truncate and owed-file settlement function in `src/store`. */
export function clearJournal(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  wait: boolean,
): StoreJournalState {
  payOwedFiles(db, dataDir, limits, wait);
  const owed = readJournalOwedSince(db);
  if (owed !== null) {
    const res = withNoWait(
      db,
      limits,
      wait,
      () => db.pragma('wal_checkpoint(TRUNCATE)') as CheckpointRow[] | undefined,
    );
    const row = Array.isArray(res) ? res[0] : undefined;
    if (row !== undefined && Number(row.busy) === 0 && Number(row.log) === 0) {
      db.prepare(
        'UPDATE journal_state SET clear_owed_since = NULL WHERE id = 1 AND clear_owed_since = ?',
        'journal_clear',
      ).run(owed);
    }
  }
  return readCombinedState(db);
}

export interface JournalSettler {
  readonly afterWrite: () => void;
  readonly settle: () => StoreJournalState;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}

export function createJournalSettler(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  readonly: boolean,
): JournalSettler {
  let journalBlocked = false;
  let origBlocked = false;
  let mediaBlocked = false;
  const run = (wait: boolean): StoreJournalState => {
    if (readonly) return readCombinedState(db);
    const state = clearJournal(db, dataDir, limits, wait);
    journalBlocked = readJournalOwedSince(db) !== null;
    origBlocked = state.originals_owed > 0;
    mediaBlocked = state.media_owed > 0;
    return state;
  };
  return {
    afterWrite: () => {
      if (readonly) return;
      const journalOwed = readJournalOwedSince(db);
      const origCount = readDebtSummary(db, 'originals_owed', 'orig_owed_summary').count;
      const mediaCount = readDebtSummary(db, 'media_owed', 'media_owed_summary').count;
      if (journalOwed === null && origCount === 0 && mediaCount === 0) {
        journalBlocked = false;
        origBlocked = false;
        mediaBlocked = false;
        return;
      }
      const needWait =
        (journalOwed !== null && !journalBlocked) ||
        (origCount > 0 && !origBlocked) ||
        (mediaCount > 0 && !mediaBlocked);
      run(needWait);
    },
    settle: () => run(true),
    onOpen: () => {
      if (!readonly) run(true);
    },
    onClose: () => {
      if (!readonly) run(true);
    },
  };
}
