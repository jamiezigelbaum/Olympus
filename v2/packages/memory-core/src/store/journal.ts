// Wall 4 single home for WAL journal settlement and owed local-original removal
// (P10, Amendments 16 & 18).
// Database triggers record debt atomically in `journal_state` and `originals_owed`.
// `clearJournal` holds the sole checkpoint call site and the sole original unlink call site.

import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { accountOriginalPath } from '../account-files.ts';
import type { StoreJournalState } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { walkKeysetPages, type SqliteDatabase } from './driver.ts';

interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

interface OriginalsSummary {
  readonly count: number;
  readonly minSince: number | null;
}

export function readJournalOwedSince(db: SqliteDatabase): number | null {
  const row = db
    .prepare('SELECT clear_owed_since FROM journal_state WHERE id = 1', 'journal_read')
    .get<{ clear_owed_since: number | null }>();
  return row?.clear_owed_since ?? null;
}

function readOriginalsSummary(db: SqliteDatabase): OriginalsSummary {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS cnt, MIN(owed_since) AS min_since FROM originals_owed',
      'orig_owed_summary',
    )
    .get<{ cnt: number; min_since: number | null }>();
  const count = Number(row?.cnt ?? 0);
  const minSince = row?.min_since == null ? null : Number(row.min_since);
  return { count, minSince };
}

function readCombinedState(db: SqliteDatabase): StoreJournalState {
  const journalOwed = readJournalOwedSince(db);
  const orig = readOriginalsSummary(db);
  const clearOwedSince =
    journalOwed !== null && orig.minSince !== null
      ? Math.min(journalOwed, orig.minSince)
      : (journalOwed ?? orig.minSince);
  return { clear_owed_since: clearOwedSince, originals_owed: orig.count };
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

function resolveSafeOriginalLeaf(
  dataDir: string,
  accountId: string,
  itemId: string,
):
  | { readonly status: 'regular'; readonly path: string }
  | { readonly status: 'missing' | 'blocked' } {
  const expectedPath = accountOriginalPath(dataDir, accountId, itemId);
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

/**
 * Pays owed local-original removals under the store's write lock (`BEGIN IMMEDIATE`).
 * Sole unlink call site in `src/store`. Checks every component under `dataDir` with `lstatSync`
 * and `realpathSync` before unlinking only regular files at `accountOriginalPath`; missing files
 * count as paid; any symlink, directory, or unremovable path stays owed without throwing.
 */
function payOwedOriginals(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  wait: boolean,
): void {
  const summary = readOriginalsSummary(db);
  if (summary.count === 0) return;
  if (!wait) db.pragma('busy_timeout = 0');
  try {
    db.transaction(() => {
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
            const check = resolveSafeOriginalLeaf(dataDir, row.account_id, row.item_id);
            if (check.status === 'missing') {
              del.run(row.account_id, row.item_id);
              continue;
            }
            if (check.status !== 'regular') continue;
            try {
              unlinkSync(check.path);
              del.run(row.account_id, row.item_id);
            } catch (err) {
              if (isEnoent(err)) del.run(row.account_id, row.item_id);
            }
          }
        },
      );
    })();
  } catch (err) {
    if (!isBusyError(err)) throw err;
  } finally {
    if (!wait) db.pragma(`busy_timeout = ${limits.DB_BUSY_TIMEOUT_MS}`);
  }
}

/**
 * Sole journal-truncate and owed-original settlement function in `src/store`.
 * WAL clear is paid only when SQLite reports the truncate was not blocked (`busy === 0`) and
 * the log is empty (`log === 0`). `clear_owed_since` is null only when both WAL and originals
 * are clear.
 */
export function clearJournal(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  wait: boolean,
): StoreJournalState {
  payOwedOriginals(db, dataDir, limits, wait);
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
  const run = (wait: boolean): StoreJournalState => {
    if (readonly) return readCombinedState(db);
    const state = clearJournal(db, dataDir, limits, wait);
    journalBlocked = readJournalOwedSince(db) !== null;
    origBlocked = state.originals_owed > 0;
    return state;
  };
  return {
    afterWrite: () => {
      if (readonly) return;
      const journalOwed = readJournalOwedSince(db);
      const origCount = readOriginalsSummary(db).count;
      if (journalOwed === null && origCount === 0) {
        journalBlocked = false;
        origBlocked = false;
        return;
      }
      const needWait = (journalOwed !== null && !journalBlocked) || (origCount > 0 && !origBlocked);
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
