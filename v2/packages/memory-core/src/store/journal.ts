// Wall 4 single home for WAL journal settlement and owed local-original / media-cache removal
// (P10, Amendments 16, 18 & 32).
// Database triggers record debt atomically in `journal_state`, `originals_owed`, and `media_owed`.
// `clearJournal` holds the sole checkpoint call site and the sole unlink call site.

import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { accountOriginalPath, mediaCachePath } from '../account-files.ts';
import type { StoreJournalState } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { walkKeysetPages, type SqliteDatabase } from './driver.ts';

interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

interface DebtSummary {
  readonly count: number;
  readonly minSince: number | null;
}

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

function resolveSafeLeaf(
  dataDir: string,
  expectedPath: string,
):
  | { readonly status: 'regular'; readonly path: string }
  | { readonly status: 'missing' | 'blocked' } {
  const rel = relative(dataDir, expectedPath);
  if (isAbsolute(rel) || rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`)) {
    return { status: 'blocked' };
  }
  let dataDirReal: string;
  try {
    dataDirReal = realpathSync(dataDir);
  } catch (err) {
    return isEnoent(err) ? { status: 'missing' } : { status: 'blocked' };
  }
  const segments = rel.split(sep).filter((s) => s.length > 0);
  if (segments.length === 0) return { status: 'blocked' };
  const prefix = dataDirReal.endsWith(sep) ? dataDirReal : `${dataDirReal}${sep}`;
  let cur = dataDirReal;
  for (let i = 0; i < segments.length; i += 1) {
    cur = join(cur, segments[i]!);
    const isLeaf = i === segments.length - 1;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      return isEnoent(err) ? { status: 'missing' } : { status: 'blocked' };
    }
    if (st.isSymbolicLink()) return { status: 'blocked' };
    if (isLeaf ? !st.isFile() : !st.isDirectory()) return { status: 'blocked' };
    let realCur: string;
    try {
      realCur = realpathSync(cur);
    } catch (err) {
      return isEnoent(err) ? { status: 'missing' } : { status: 'blocked' };
    }
    if (realCur !== cur || !realCur.startsWith(prefix)) {
      return { status: 'blocked' };
    }
  }
  return { status: 'regular', path: cur };
}

/** Sole unlink call site in `src/store`. Returns true when the debt is paid (missing or removed). */
function tryPayOwedPath(dataDir: string, buildPath: () => string): boolean {
  let expectedPath: string;
  try {
    expectedPath = buildPath();
  } catch {
    return false;
  }
  const check = resolveSafeLeaf(dataDir, expectedPath);
  if (check.status === 'missing') return true;
  if (check.status !== 'regular') return false;
  try {
    unlinkSync(check.path);
    return true;
  } catch (err) {
    return isEnoent(err);
  }
}

/**
 * Pays owed local-original and media-cache removals under the store's write lock (`BEGIN IMMEDIATE`).
 * Checks every path component under `dataDir` with `lstatSync` and `realpathSync` before unlinking
 * regular files at `accountOriginalPath` or `mediaCachePath` only.
 */
function payOwedFiles(db: SqliteDatabase, dataDir: string, limits: Limits, wait: boolean): void {
  const origCount = readDebtSummary(db, 'originals_owed', 'orig_owed_summary').count;
  const mediaCount = readDebtSummary(db, 'media_owed', 'media_owed_summary').count;
  if (origCount === 0 && mediaCount === 0) return;
  if (!wait) db.pragma('busy_timeout = 0');
  try {
    db.transaction(() => {
      if (origCount > 0) {
        const pageStmt = db.prepare(
          `SELECT account_id, item_id FROM originals_owed
           WHERE (? = 1 OR account_id > ? OR (account_id = ? AND item_id > ?))
           ORDER BY account_id ASC, item_id ASC
           LIMIT ?`,
          'orig_owed_rows',
        );
        const del = db.prepare(
          'DELETE FROM originals_owed WHERE account_id = ? AND item_id = ?',
          'orig_owed_paid',
        );
        walkKeysetPages<{ account_id: string; item_id: string }, readonly [number, string, string]>(
          pageStmt,
          limits.STORE_PAGE_ROWS,
          [1, '', ''],
          (last) => [0, last.account_id, last.item_id],
          ([first, acct, item], lim) => [first, acct, acct, item, lim],
          (rows) => {
            for (const row of rows) {
              if (
                tryPayOwedPath(dataDir, () =>
                  accountOriginalPath(dataDir, row.account_id, row.item_id),
                )
              ) {
                del.run(row.account_id, row.item_id);
              }
            }
          },
        );
      }
      if (mediaCount > 0) {
        const pageStmt = db.prepare(
          `SELECT sha256 FROM media_owed
           WHERE (? = 1 OR sha256 > ?)
           ORDER BY sha256 ASC
           LIMIT ?`,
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
            for (const row of rows) {
              if (tryPayOwedPath(dataDir, () => mediaCachePath(dataDir, row.sha256))) {
                del.run(row.sha256);
              }
            }
          },
        );
      }
    })();
  } catch (err) {
    if (!isBusyError(err)) throw err;
  } finally {
    if (!wait) db.pragma(`busy_timeout = ${limits.DB_BUSY_TIMEOUT_MS}`);
  }
}

/**
 * Sole journal-truncate and owed-file settlement function in `src/store`.
 * WAL clear is paid only when SQLite reports the truncate was not blocked (`busy === 0`) and
 * the log is empty (`log === 0`). `clear_owed_since` is null only when WAL, originals, and media
 * are all clear.
 */
export function clearJournal(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  wait: boolean,
): StoreJournalState {
  payOwedFiles(db, dataDir, limits, wait);
  const owed = readJournalOwedSince(db);
  if (owed !== null) {
    let row: CheckpointRow | undefined;
    if (!wait) db.pragma('busy_timeout = 0');
    try {
      const res = db.pragma('wal_checkpoint(TRUNCATE)') as CheckpointRow[] | undefined;
      row = Array.isArray(res) ? res[0] : undefined;
    } finally {
      if (!wait) db.pragma(`busy_timeout = ${limits.DB_BUSY_TIMEOUT_MS}`);
    }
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
