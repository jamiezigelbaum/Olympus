// Safe, bounded pruning of junk files and skipped-folder items.
// Extracted from ingestion.ts to keep each store module cohesive and under size ceilings.

import { classifyJunkFilePath, classifyJunkFilename } from '../connectors/ingest-filter.ts';
import type {
  PruneFilteredItemsInput,
  PruneFilteredItemsResult,
  StoreJournalState,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { LEVEL_SECRET } from '../types.ts';
import { walkKeysetPages, type SqliteDatabase, type SqlParam } from './driver.ts';
import { placeholders } from './filters.ts';
import { parseItemOriginal, parseJsonObject } from './helpers.ts';
import { runWriteTx } from './write-path.ts';

const PRUNE_MAX_ITEMS_DEFAULT = 5_000; // number-ok: bounded default per prune pass to keep engine responsive
const PRUNE_MAX_ITEMS_CAP = 50_000; // number-ok: hard cap per prune transaction to bound SQLite lock time
const PRUNE_PAGE_SIZE = 2_000; // number-ok: keyset scan page size for pruneFilteredItems
const PRUNE_DELETE_CHUNK = 500; // number-ok: bound parameter chunk size for DELETE IN (...)
const PRUNE_FOLDER_CHUNK = 200; // number-ok: folder_id IN (...) chunk size for indexed item_folders lookups

const SKIPPED_FOLDERS_CTE = `
WITH RECURSIVE skipped_folders(id) AS (
  SELECT id FROM folders WHERE sync_mode = 'skip'
  UNION ALL
  SELECT c.id FROM folders c
    JOIN skipped_folders s ON c.parent_folder_id = s.id
   WHERE c.sync_mode IS NULL
)
`;

export function pruneFilteredItemsTx(
  db: SqliteDatabase,
  _limits: Limits,
  input: PruneFilteredItemsInput | undefined,
  settle: () => StoreJournalState,
  readonly: boolean,
): PruneFilteredItemsResult {
  const dryRun = input?.dry_run === true;
  if (!dryRun && readonly) throw new Error('Store is read-only');
  const includeJunk = input?.include_junk !== false;
  const includeSkippedFolders = input?.include_skipped_folders !== false;
  const source = input?.source?.trim() || null;
  const accountId = input?.account_id?.trim() || null;
  const folderId = input?.folder_id?.trim() || null;
  const maxItems = Math.max(
    1,
    Math.min(Math.trunc(input?.max_items ?? PRUNE_MAX_ITEMS_DEFAULT), PRUNE_MAX_ITEMS_CAP),
  );

  // Resolve target folder subtree once if folder_id filter is specified.
  let targetFolderSet: Set<string> | null = null;
  if (folderId) {
    const subRows = db
      .prepare(
        `WITH RECURSIVE sub(id) AS (
           SELECT ?
           UNION ALL
           SELECT c.id FROM folders c JOIN sub s ON c.parent_folder_id = s.id
         )
         SELECT id FROM sub`,
        'prune_target_subtree',
      )
      .all<{ id: string }>(200_000, folderId); // number-ok: bounded folder subtree cap
    targetFolderSet = new Set(subRows.map((r) => r.id));
  }

  const scopeClauses: string[] = ["i.status = 'live'", 'i.tier != ?'];
  const scopeParams: SqlParam[] = [LEVEL_SECRET];
  if (source) {
    scopeClauses.push('i.source = ?');
    scopeParams.push(source);
  }
  if (accountId) {
    scopeClauses.push('i.account_id = ?');
    scopeParams.push(accountId);
  }
  const scopeSql = scopeClauses.join(' AND ');

  const matchedIds = new Set<string>();
  let matchedSkippedFolderItems = 0;
  let matchedJunkItems = 0;
  let hasMore = false;

  const collectFolderItems = (
    folderIds: readonly string[],
    kind: 'skipped_folder' | 'junk',
  ): void => {
    const filtered = targetFolderSet
      ? folderIds.filter((id) => targetFolderSet!.has(id))
      : folderIds;
    for (let i = 0; i < filtered.length && !hasMore; i += PRUNE_FOLDER_CHUNK) {
      const chunk = filtered.slice(i, i + PRUNE_FOLDER_CHUNK);
      const remaining = maxItems - matchedIds.size;
      if (remaining <= 0) {
        hasMore = true;
        break;
      }
      const rows = db
        .prepare(
          `SELECT DISTINCT ifd.item_id AS id
             FROM item_folders ifd
             JOIN items i ON i.id = ifd.item_id
            WHERE ifd.folder_id IN (${placeholders(chunk.length)})
              AND ${scopeSql}
              ${kind === 'junk' ? "AND i.media_kind != 'email' AND i.conversation_id IS NULL" : ''}
            LIMIT ?`,
          kind === 'skipped_folder' ? 'prune_skipped_folder_items' : 'prune_junk_folder_items',
        )
        .all<{ id: string }>(remaining + 1, ...chunk, ...scopeParams, remaining + 1);
      for (const row of rows) {
        if (matchedIds.has(row.id)) continue;
        if (matchedIds.size >= maxItems) {
          hasMore = true;
          break;
        }
        matchedIds.add(row.id);
        if (kind === 'skipped_folder') matchedSkippedFolderItems += 1;
        else matchedJunkItems += 1;
      }
    }
  };

  if (includeSkippedFolders) {
    const sfRows = db
      .prepare(
        `${SKIPPED_FOLDERS_CTE} SELECT id FROM skipped_folders`,
        'prune_list_skipped_folders',
      )
      .all<{ id: string }>(200_000); // number-ok: bounded skipped folders scan
    if (sfRows.length > 0) {
      collectFolderItems(
        sfRows.map((r) => r.id),
        'skipped_folder',
      );
    }
  }

  if (includeJunk && !hasMore) {
    // 1. Fast path: find all junk directories (node_modules, .git, *.lrdata, etc.) in folders table,
    // then collect their items via idx_item_folders_folder without touching unrelated rows.
    const junkFolderIds: string[] = [];
    const folderStmt = db.prepare(
      'SELECT id, path, name FROM folders WHERE id > ? ORDER BY id ASC LIMIT ?',
      'prune_scan_junk_folders',
    );
    walkKeysetPages<{ id: string; path: string | null; name: string }, string>(
      folderStmt,
      PRUNE_PAGE_SIZE,
      '',
      (last) => last.id,
      (cursor, limit) => [cursor, limit],
      (rows) => {
        for (const r of rows) {
          if (classifyJunkFilePath(r.path ?? r.name, { isDirectory: true }) !== null) {
            junkFolderIds.push(r.id);
          }
        }
      },
    );
    if (junkFolderIds.length > 0) {
      collectFolderItems(junkFolderIds, 'junk');
    }

    // 2. Junk filenames (.DS_Store, Thumbs.db, ._*, ~$*, *.lrprev, *.tmp, etc.) on non-email items.
    if (!hasMore) {
      const folderClause = targetFolderSet
        ? `AND EXISTS (
             SELECT 1 FROM item_folders ifd
              WHERE ifd.item_id = i.id AND ifd.folder_id IN (${placeholders(Math.min(targetFolderSet.size, 500))})
           )`
        : '';
      const folderParams: SqlParam[] = targetFolderSet ? [...targetFolderSet].slice(0, 500) : [];
      const stmt = db.prepare(
        `SELECT i.id, i.conversation_id, i.parent_item_id, i.title, i.metadata_json, i.original
           FROM items i
          WHERE ${scopeSql}
            ${folderClause}
            AND i.id > ?
            AND i.media_kind != 'email'
            AND (i.conversation_id IS NULL OR i.parent_item_id IS NOT NULL)
          ORDER BY i.id ASC
          LIMIT ?`,
        'prune_scan_junk_files',
      );
      walkKeysetPages<
        {
          id: string;
          conversation_id: string | null;
          parent_item_id: string | null;
          title: string | null;
          metadata_json: string | null;
          original: string | null;
        },
        string
      >(
        stmt,
        PRUNE_PAGE_SIZE,
        '',
        (last) => last.id,
        (cursor, limit) => [...scopeParams, ...folderParams, cursor, limit],
        (rows) => {
          for (const row of rows) {
            if (matchedIds.has(row.id)) continue;
            let isJunk = false;
            if (row.parent_item_id !== null) {
              const orig = parseItemOriginal(row.original);
              const reason = classifyJunkFilename(orig?.filename ?? row.title);
              isJunk = reason === 'os_junk' || reason === 'lock_file';
            } else if (row.conversation_id === null) {
              const meta = parseJsonObject(row.metadata_json ?? undefined);
              const metaPath = typeof meta.path === 'string' ? meta.path : null;
              const orig = parseItemOriginal(row.original);
              const candidate = metaPath ?? row.title ?? orig?.filename ?? null;
              isJunk = classifyJunkFilePath(candidate) !== null;
            }
            if (!isJunk) continue;
            if (matchedIds.size >= maxItems) {
              hasMore = true;
              return false;
            }
            matchedIds.add(row.id);
            matchedJunkItems += 1;
          }
        },
      );
    }
  }

  let deletedItems = 0;
  if (!dryRun && matchedIds.size > 0) {
    const ids = [...matchedIds];
    deletedItems = runWriteTx(db, undefined, () => {
      let total = 0;
      for (let i = 0; i < ids.length; i += PRUNE_DELETE_CHUNK) {
        const chunk = ids.slice(i, i + PRUNE_DELETE_CHUNK);
        const ph = placeholders(chunk.length);
        db.prepare(
          `DELETE FROM owner_rules WHERE target_kind = 'item' AND target_id IN (${ph})`,
          'prune_del_item_rules',
        ).run(...chunk);
        const res = db
          .prepare(`DELETE FROM items WHERE id IN (${ph}) AND tier != ?`, 'prune_del_items')
          .run(...chunk, LEVEL_SECRET);
        total += res.changes;
      }
      db.prepare(
        `UPDATE journal_state
            SET clear_owed_since = COALESCE(clear_owed_since, ?)
          WHERE id = 1`,
        'prune_mark_journal',
      ).run(Date.now());
      return total;
    });
  }

  const journalState =
    !dryRun && deletedItems > 0
      ? settle()
      : (() => {
          const js = db
            .prepare('SELECT clear_owed_since FROM journal_state WHERE id = 1', 'prune_get_journal')
            .get<{ clear_owed_since: number | null }>();
          const orig = db
            .prepare('SELECT COUNT(*) AS n FROM originals_owed', 'prune_cnt_orig')
            .get<{ n: number }>();
          const media = db
            .prepare('SELECT COUNT(*) AS n FROM media_owed', 'prune_cnt_media')
            .get<{ n: number }>();
          return {
            clear_owed_since: js?.clear_owed_since ?? null,
            originals_owed: orig?.n ?? 0,
            media_owed: media?.n ?? 0,
          };
        })();

  return {
    dry_run: dryRun,
    matched_junk_items: matchedJunkItems,
    matched_skipped_folder_items: matchedSkippedFolderItems,
    deleted_items: deletedItems,
    has_more: hasMore,
    originals_owed: journalState.originals_owed,
    media_owed: journalState.media_owed,
    clear_owed_since: journalState.clear_owed_since,
  };
}
