// Store lifecycle primitives: point-in-time SQLite snapshot (`VACUUM INTO`) and
// atomic per-source data deletion with automatic disk-debt triggers (M4, R43, R50).

import { isAbsolute } from 'node:path';
import type {
  DeleteSourceDataOptions,
  DeleteSourceDataResult,
  StoreJournalState,
} from '../contracts/store.ts';
import type { SqliteDatabase } from './driver.ts';
import { runWriteTx } from './write-path.ts';

export function snapshotStoreTo(db: SqliteDatabase, destPath: string): void {
  if (!destPath || !isAbsolute(destPath) || destPath.includes('\0')) {
    throw new Error('snapshotTo requires an absolute destination file path');
  }
  db.prepare('VACUUM INTO ?', 'store_snapshot_into').run(destPath);
}

export function deleteSourceDataTx(
  db: SqliteDatabase,
  source: string,
  options: DeleteSourceDataOptions | undefined,
  settle: () => StoreJournalState,
  readonly: boolean,
): DeleteSourceDataResult {
  if (readonly) throw new Error('Store is read-only');
  const trimmed = source.trim();
  if (!trimmed) throw new Error('deleteSourceData requires a non-empty source');
  const removeAccounts = Boolean(options?.removeAccounts);
  const accountId = options?.accountId?.trim() || null;

  const counts = runWriteTx(db, undefined, () => {
    const acctRows = accountId
      ? db
          .prepare('SELECT id FROM accounts WHERE source = ? AND id = ?', 'del_src_acct_one')
          .all<{ id: string }>(1, trimmed, accountId)
      : db
          .prepare('SELECT id FROM accounts WHERE source = ?', 'del_src_accts')
          .all<{ id: string }>(1_000, trimmed); // number-ok: bounded account scan per source
    const accountIds = acctRows.map((r) => r.id);

    // Delete owner rules scoped to items, folders, conversations, accounts, or the source itself.
    if (accountId) {
      db.prepare(
        `DELETE FROM owner_rules
         WHERE (target_kind = 'account' AND target_id = ?)
            OR (target_kind = 'folder' AND target_id IN (SELECT id FROM folders WHERE account_id = ?))
            OR (target_kind = 'conversation' AND target_id IN (SELECT id FROM conversations WHERE account_id = ?))
            OR (target_kind = 'item' AND target_id IN (SELECT id FROM items WHERE account_id = ?))`,
        'del_src_rules_acct',
      ).run(accountId, accountId, accountId, accountId);
    } else {
      db.prepare(
        `DELETE FROM owner_rules
         WHERE (target_kind = 'source' AND target_id = ?)
            OR (target_kind = 'account' AND target_id IN (SELECT id FROM accounts WHERE source = ?))
            OR (target_kind = 'folder' AND target_id IN (SELECT f.id FROM folders f JOIN accounts a ON a.id = f.account_id WHERE a.source = ?))
            OR (target_kind = 'conversation' AND target_id IN (SELECT c.id FROM conversations c JOIN accounts a ON a.id = c.account_id WHERE a.source = ?))
            OR (target_kind = 'item' AND target_id IN (SELECT id FROM items WHERE source = ?))`,
        'del_src_rules_all',
      ).run(trimmed, trimmed, trimmed, trimmed, trimmed);
    }

    // Delete items (cascades chunks, chunk_members, chunk_effective_levels, item_folders,
    // item_people, edges, work_failures, and fires originals_owed + media_owed + vec_bin triggers).
    const itemRes = accountId
      ? db
          .prepare('DELETE FROM items WHERE source = ? AND account_id = ?', 'del_src_items_acct')
          .run(trimmed, accountId)
      : db.prepare('DELETE FROM items WHERE source = ?', 'del_src_items_all').run(trimmed);

    // Clean up folders and conversations for matching accounts.
    if (accountId) {
      db.prepare('DELETE FROM folders WHERE account_id = ?', 'del_src_folders_acct').run(accountId);
      db.prepare('DELETE FROM conversations WHERE account_id = ?', 'del_src_convs_acct').run(
        accountId,
      );
    } else {
      db.prepare(
        'DELETE FROM folders WHERE account_id IN (SELECT id FROM accounts WHERE source = ?)',
        'del_src_folders_all',
      ).run(trimmed);
      db.prepare(
        'DELETE FROM conversations WHERE account_id IN (SELECT id FROM accounts WHERE source = ?)',
        'del_src_convs_all',
      ).run(trimmed);
    }

    let deletedAccounts = 0;
    if (removeAccounts) {
      const aRes = accountId
        ? db
            .prepare('DELETE FROM accounts WHERE source = ? AND id = ?', 'del_src_rm_acct_one')
            .run(trimmed, accountId)
        : db.prepare('DELETE FROM accounts WHERE source = ?', 'del_src_rm_acct_all').run(trimmed);
      deletedAccounts = aRes.changes;
    } else if (accountIds.length > 0) {
      const now = Date.now();
      if (accountId) {
        db.prepare(
          `UPDATE accounts
           SET cursor_json = NULL, last_success_at = NULL, last_error = NULL,
               status = 'disconnected', updated_at = ?
           WHERE source = ? AND id = ?`,
          'del_src_reset_acct_one',
        ).run(now, trimmed, accountId);
      } else {
        db.prepare(
          `UPDATE accounts
           SET cursor_json = NULL, last_success_at = NULL, last_error = NULL,
               status = 'disconnected', updated_at = ?
           WHERE source = ?`,
          'del_src_reset_acct_all',
        ).run(now, trimmed);
      }
    }

    // Mark journal WAL clear owed so freed pages are truncated on settle.
    db.prepare(
      `UPDATE journal_state
       SET clear_owed_since = COALESCE(clear_owed_since, ?)
       WHERE id = 1`,
      'del_src_mark_journal',
    ).run(Date.now());

    return {
      account_ids: accountIds,
      deleted_accounts: deletedAccounts,
      deleted_items: itemRes.changes,
    };
  });

  const journalState = settle();
  return {
    source: trimmed,
    account_ids: counts.account_ids,
    deleted_accounts: counts.deleted_accounts,
    deleted_items: counts.deleted_items,
    originals_owed: journalState.originals_owed,
    media_owed: journalState.media_owed,
    clear_owed_since: journalState.clear_owed_since,
  };
}
