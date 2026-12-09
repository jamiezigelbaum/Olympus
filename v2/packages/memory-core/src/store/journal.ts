// Wall 4 single home for WAL journal settlement after Secret purges (P10, Amendment 16).
// Database trigger `trg_items_secret_journal_au` records debt in `journal_state` atomically
// with any transition to Secret; `clearJournal` is the sole checkpoint site in `src/store`.

import type { StoreJournalState } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import type { SqliteDatabase } from './driver.ts';

interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export function hasJournalStateTable(db: SqliteDatabase): boolean {
  const has = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'journal_state'",
      'journal_has_tbl',
    )
    .get<{ ok: number }>();
  return has !== undefined;
}

export function readJournalOwedSince(db: SqliteDatabase, checkedTable = false): number | null {
  if (!checkedTable && !hasJournalStateTable(db)) return null;
  const row = db
    .prepare('SELECT clear_owed_since FROM journal_state WHERE id = 1', 'journal_read')
    .get<{ clear_owed_since: number | null }>();
  return row?.clear_owed_since ?? null;
}

/**
 * Sole journal-truncate call site in `src/store`.
 * Paid only when SQLite reports the truncate was not blocked (`busy === 0`) and the log is empty
 * (`log === 0`). Nothing is caught and dropped.
 */
export function clearJournal(
  db: SqliteDatabase,
  limits: Limits,
  wait: boolean,
  checkedTable = false,
): StoreJournalState {
  const owed = readJournalOwedSince(db, checkedTable);
  if (owed === null) return { clear_owed_since: null };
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
    return { clear_owed_since: readJournalOwedSince(db, true) };
  }
  return { clear_owed_since: owed };
}

export interface JournalSettler {
  readonly afterWrite: () => void;
  readonly settle: () => StoreJournalState;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}

export function createJournalSettler(
  db: SqliteDatabase,
  limits: Limits,
  readonly: boolean,
): JournalSettler {
  const hasTable = hasJournalStateTable(db);
  let blocked = false;
  const run = (wait: boolean): StoreJournalState => {
    if (!hasTable) return { clear_owed_since: null };
    if (readonly) return { clear_owed_since: readJournalOwedSince(db, true) };
    const state = clearJournal(db, limits, wait, true);
    blocked = state.clear_owed_since !== null;
    return state;
  };
  return {
    afterWrite: () => {
      if (readonly || !hasTable) return;
      if (readJournalOwedSince(db, true) === null) {
        blocked = false;
        return;
      }
      run(!blocked);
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
