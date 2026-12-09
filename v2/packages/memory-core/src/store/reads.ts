// Scoped SQL read operations (Plan 3.1, 3.2, 5.1, R7, R10, R15, freeze review D & L,
// Amendments 4, 9 & 24). Every reader asserts a runtime-minted ReadScope and applies the
// single withholding predicate (`isContentWithheld`) using level read in the same statement.

import type {
  ScopedItem,
  StoreListConversationsQuery,
  StoreListConversationsResult,
  StoreListFoldersQuery,
  StoreListFoldersResult,
  StoreListItemsQuery,
  StoreListItemsResult,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_SECRET,
  assertMintedReadScope,
  type Chunk,
  type ConversationCard,
  type CountBucket,
  type FolderCard,
  type ItemFilter,
  type Level,
  type ListGroupBy,
  type ListSort,
  type ReadScope,
} from '../types.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import {
  buildItemFilterSql,
  escapeLike,
  hasItemLevelFilter,
  placeholders,
  pushInFilter,
} from './filters.ts';
import {
  decodeCursor,
  encodeCursor,
  formatTotalMatching,
  isContentWithheld,
  mapChunk,
  mapScopedItem,
  sqlMaxLevelForScope,
} from './helpers.ts';
import { createStoreSearchReaders } from './reads-search.ts';
import type { ExactFloat32VectorIndex } from './vectors.ts';

const SCOPED_ITEM_SELECT =
  'SELECT i.id, i.account_id, i.source, i.part, i.external_id, i.parent_item_id, ' +
  'i.conversation_id, i.media_kind, i.message_kind, i.title, i.sender_identity_id, ' +
  'i.is_from_me, i.forwarded_from, i.quoted_author, i.canonical_url, ' +
  'CASE WHEN i.tier <= ? THEN i.body_text ELSE NULL END AS body_text, ' +
  "CASE WHEN i.body_text IS NOT NULL AND i.body_text != '' THEN 1 ELSE 0 END AS _has_body_text, " +
  'i.body_hash, i.authored_at, i.saved_at, i.saved_at_estimated, i.updated_at, i.status, ' +
  'i.superseded_by, i.deleted_at, i.tier, i.tier_source, i.tier_model, i.judge_version, ' +
  'i.judged_hash, i.judged_at, i.screened_hash, i.extract_status, i.extract_partial, ' +
  'i.extract_model, i.extract_error, i.metadata_json, ' +
  'c.title AS conversation_title, sid.person_id AS sender_person_id, ' +
  'sid.display_name AS sender_identity_name, sid.name_source AS sender_name_source, ' +
  'sid.value_norm AS sender_value_norm, sp.display_name AS sender_person_name ' +
  'FROM items i ' +
  'LEFT JOIN conversations c ON c.id = i.conversation_id ' +
  'LEFT JOIN identities sid ON sid.id = i.sender_identity_id ' +
  'LEFT JOIN people sp ON sp.id = sid.person_id';

const ONE_SECOND = 1;
const MS_PER_SECOND = ONE_SECOND * 1_000;

function hydrate(
  db: SqliteDatabase,
  rows: readonly Record<string, unknown>[],
  scope: ReadScope,
  limits: Limits,
): ScopedItem[] {
  if (!rows.length) return [];
  const ids = rows.map((r) => String(r.id));
  const folderMap = new Map<string, string[]>();
  const folderRows = db
    .prepare(
      `SELECT ifd.item_id, f.name FROM item_folders ifd
       JOIN folders f ON f.id = ifd.folder_id
       WHERE ifd.item_id IN (${placeholders(ids.length)}) ORDER BY f.name ASC`,
      'read_folders',
    )
    .all<{ item_id: string; name: string }>(...ids);
  for (const r of folderRows) {
    const arr = folderMap.get(r.item_id);
    if (arr) arr.push(r.name);
    else folderMap.set(r.item_id, [r.name]);
  }
  const textlessIds = rows.filter((r) => Number(r._has_body_text) === 0).map((r) => String(r.id));
  const namesOnlySet = new Set<string>();
  if (textlessIds.length > 0) {
    const modeRows = db
      .prepare(
        `WITH RECURSIVE anc(item_id, folder_id, parent_folder_id, sync_mode, depth) AS (
           SELECT ifd.item_id, f.id, f.parent_folder_id, f.sync_mode, 0
           FROM item_folders ifd
           JOIN folders f ON f.id = ifd.folder_id
           WHERE ifd.item_id IN (${placeholders(textlessIds.length)})
           UNION ALL
           SELECT a.item_id, p.id, p.parent_folder_id, p.sync_mode, a.depth + 1
           FROM anc a
           JOIN folders p ON p.id = a.parent_folder_id
           WHERE a.sync_mode IS NULL AND a.depth < ?
         )
         SELECT DISTINCT item_id FROM anc WHERE sync_mode = 'names_only'`,
        'read_names_only',
      )
      .all<{ item_id: string }>(...textlessIds, limits.LIST_MAX_LIMIT);
    for (const r of modeRows) namesOnlySet.add(r.item_id);
  }
  return rows.map((r) => {
    const id = String(r.id);
    return mapScopedItem(r, folderMap.get(id) ?? [], namesOnlySet.has(id), scope);
  });
}

export function createStoreReaders(
  db: SqliteDatabase,
  limits: Limits,
  vectors: ExactFloat32VectorIndex,
) {
  return {
    ...createStoreSearchReaders(db, limits, vectors),

    async getItem(scope: ReadScope, itemId: string): Promise<ScopedItem | null> {
      assertMintedReadScope(scope);
      const row = db
        .prepare(
          `${SCOPED_ITEM_SELECT} WHERE i.id = ? AND i.status = 'live' AND i.tier != ?`,
          'read_get_item',
        )
        .get<Record<string, unknown>>(sqlMaxLevelForScope(scope), itemId, LEVEL_SECRET);
      return row ? (hydrate(db, [row], scope, limits)[0] ?? null) : null;
    },

    async getItems(scope: ReadScope, itemIds: readonly string[]): Promise<readonly ScopedItem[]> {
      assertMintedReadScope(scope);
      if (!itemIds.length) return [];
      const rows = db
        .prepare(
          `${SCOPED_ITEM_SELECT} WHERE i.id IN (${placeholders(itemIds.length)}) AND i.status = 'live' AND i.tier != ?`,
          'read_get_items',
        )
        .all<Record<string, unknown>>(sqlMaxLevelForScope(scope), ...itemIds, LEVEL_SECRET);
      const byId = new Map(hydrate(db, rows, scope, limits).map((it) => [it.id, it]));
      return itemIds.map((id) => byId.get(id)).filter((x): x is ScopedItem => x !== undefined);
    },

    async listItems(scope: ReadScope, query: StoreListItemsQuery): Promise<StoreListItemsResult> {
      assertMintedReadScope(scope);
      const sort: ListSort = query.sort ?? 'newest_saved';
      const limit = Math.max(1, Math.min(query.limit, limits.LIST_MAX_LIMIT));
      const built = buildItemFilterSql(query.filter, 'i');
      const base = ["i.status = 'live'", 'i.tier != ?', ...built.clauses];
      const baseP: SqlParam[] = [LEVEL_SECRET, ...built.params];
      const cntRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM items i WHERE ${base.join(' AND ')} LIMIT ?)`,
          'read_list_cnt',
        )
        .get<{ cnt: number }>(...baseP, limits.TOTAL_MATCHING_CAP + 1);
      const cnt = Number(cntRow?.cnt ?? 0);
      const sortExpr =
        sort === 'newest_saved' ? 'i.saved_at' : 'COALESCE(i.authored_at, i.saved_at)';
      const asc = sort === 'oldest_authored';
      const dir = asc ? 'ASC' : 'DESC';
      const op = asc ? '>' : '<';
      const pageC = [...base];
      const pageP: SqlParam[] = [sqlMaxLevelForScope(scope), ...baseP];
      if (query.cursor) {
        const cur = decodeCursor<{ s?: string; k?: number; id?: string }>(query.cursor);
        if (cur.s !== sort || typeof cur.k !== 'number' || typeof cur.id !== 'string') {
          throw new Error('Invalid listItems cursor');
        }
        pageC.push(`(${sortExpr} ${op} ? OR (${sortExpr} = ? AND i.id ${op} ?))`);
        pageP.push(cur.k, cur.k, cur.id);
      }
      const rows = db
        .prepare(
          `${SCOPED_ITEM_SELECT} WHERE ${pageC.join(' AND ')} ORDER BY ${sortExpr} ${dir}, i.id ${dir} LIMIT ?`,
          'read_list_items',
        )
        .all<Record<string, unknown>>(...pageP, limit + 1);
      const hasMore = rows.length > limit;
      const items = hydrate(db, hasMore ? rows.slice(0, limit) : rows, scope, limits);
      const last = hasMore ? items[items.length - 1] : undefined;
      return {
        items,
        total_matching: formatTotalMatching(cnt, limits.TOTAL_MATCHING_CAP),
        next_cursor: last
          ? encodeCursor({
              s: sort,
              k: sort === 'newest_saved' ? last.saved_at : (last.authored_at ?? last.saved_at),
              id: last.id,
            })
          : null,
        omitted_secure_count: items.reduce((n, it) => n + (it.content_withheld ? 1 : 0), 0),
      };
    },

    async listConversations(
      scope: ReadScope,
      query: StoreListConversationsQuery,
    ): Promise<StoreListConversationsResult> {
      assertMintedReadScope(scope);
      const baseC: string[] = [];
      const baseP: SqlParam[] = [];
      pushInFilter(baseC, baseP, 'a.source', query.filter?.source);
      if (query.filter?.account_id !== undefined) {
        baseC.push('c.account_id = ?');
        baseP.push(query.filter.account_id);
      }
      if (query.filter?.conversation_id !== undefined) {
        baseC.push('c.id = ?');
        baseP.push(query.filter.conversation_id);
      }
      if (query.filter?.conversation_query?.trim()) {
        baseC.push("LOWER(c.title) LIKE ? ESCAPE '\\'");
        baseP.push(`%${escapeLike(query.filter.conversation_query.trim().toLowerCase())}%`);
      }
      const baseWhere = baseC.length > 0 ? `WHERE ${baseC.join(' AND ')}` : '';
      const cntRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM conversations c JOIN accounts a ON a.id = c.account_id ${baseWhere} LIMIT ?)`,
          'read_list_convs_cnt',
        )
        .get<{ cnt: number }>(...baseP, limits.TOTAL_MATCHING_CAP + 1);
      const cnt = Number(cntRow?.cnt ?? 0);

      const pageC = [...baseC];
      const pageP: SqlParam[] = [...baseP];
      if (query.cursor) {
        const cur = decodeCursor<{ t?: number; id?: string }>(query.cursor);
        if (typeof cur.t !== 'number' || typeof cur.id !== 'string') {
          throw new Error('Invalid conversation cursor');
        }
        pageC.push(
          '(COALESCE(c.last_item_at, 0) < ? OR (COALESCE(c.last_item_at, 0) = ? AND c.id > ?))',
        );
        pageP.push(cur.t, cur.t, cur.id);
      }
      const bounded = Math.max(1, Math.min(query.limit, limits.LIST_MAX_LIMIT));
      const pageWhere = pageC.length > 0 ? `WHERE ${pageC.join(' AND ')}` : '';
      const rows = db
        .prepare(
          `SELECT c.id AS conversation_id, c.account_id, a.source, c.kind, c.title,
             c.parent_conversation_id, c.last_item_at,
             (SELECT COUNT(*) FROM items i WHERE i.conversation_id = c.id AND i.status = 'live' AND i.tier != ?) AS item_count
           FROM conversations c JOIN accounts a ON a.id = c.account_id
           ${pageWhere}
           ORDER BY COALESCE(c.last_item_at, 0) DESC, c.id ASC LIMIT ?`,
          'read_list_convs',
        )
        .all<ConversationCard>(LEVEL_SECRET, ...pageP, bounded + 1);
      const hasMore = rows.length > bounded;
      const conversations = hasMore ? rows.slice(0, bounded) : rows;
      const last = hasMore ? conversations[conversations.length - 1] : undefined;
      return {
        conversations,
        total_matching: formatTotalMatching(cnt, limits.TOTAL_MATCHING_CAP),
        next_cursor: last
          ? encodeCursor({ t: last.last_item_at ?? 0, id: last.conversation_id })
          : null,
      };
    },

    async listFolders(
      scope: ReadScope,
      query: StoreListFoldersQuery,
    ): Promise<StoreListFoldersResult> {
      assertMintedReadScope(scope);
      const f = query.filter;
      const baseC: string[] = [];
      const baseP: SqlParam[] = [];
      pushInFilter(baseC, baseP, 'a.source', f?.source);
      if (f?.account_id !== undefined) {
        baseC.push('fld.account_id = ?');
        baseP.push(f.account_id);
      }
      if (f?.folder !== undefined) {
        baseC.push(
          "(fld.id = ? OR LOWER(fld.name) = LOWER(?) OR LOWER(COALESCE(fld.path, '')) = LOWER(?))",
        );
        baseP.push(f.folder, f.folder, f.folder);
      }
      const pageC = [...baseC];
      const pageP: SqlParam[] = [...baseP];
      if (query.cursor) {
        const cur = decodeCursor<{ n?: string; id?: string }>(query.cursor);
        if (typeof cur.n !== 'string' || typeof cur.id !== 'string') {
          throw new Error('Invalid folder cursor');
        }
        pageC.push('(LOWER(fld.name) > ? OR (LOWER(fld.name) = ? AND fld.id > ?))');
        pageP.push(cur.n, cur.n, cur.id);
      }
      const bounded = Math.max(1, Math.min(query.limit, limits.LIST_MAX_LIMIT));
      type FolderCardRow = FolderCard & { readonly _sort_name: string };
      let cnt: number;
      let rows: FolderCardRow[];
      if (hasItemLevelFilter(f)) {
        const ib = buildItemFilterSql(f, 'i');
        const baseAllC = ["i.status = 'live'", 'i.tier != ?', ...ib.clauses, ...baseC];
        const cntRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM (
               SELECT 1 FROM folders fld
               JOIN accounts a ON a.id = fld.account_id
               JOIN item_folders ifd ON ifd.folder_id = fld.id
               JOIN items i ON i.id = ifd.item_id
               WHERE ${baseAllC.join(' AND ')}
               GROUP BY fld.id
               LIMIT ?
             )`,
            'read_list_folders_filtered_cnt',
          )
          .get<{ cnt: number }>(
            LEVEL_SECRET,
            ...ib.params,
            ...baseP,
            limits.TOTAL_MATCHING_CAP + 1,
          );
        cnt = Number(cntRow?.cnt ?? 0);
        const pageAllC = ["i.status = 'live'", 'i.tier != ?', ...ib.clauses, ...pageC];
        rows = db
          .prepare(
            `SELECT fld.id AS folder_id, fld.account_id, a.source, fld.grouping_kind, fld.name,
               fld.path, fld.parent_folder_id, fld.sync_mode, LOWER(fld.name) AS _sort_name,
               COUNT(DISTINCT i.id) AS item_count
             FROM folders fld
             JOIN accounts a ON a.id = fld.account_id
             JOIN item_folders ifd ON ifd.folder_id = fld.id
             JOIN items i ON i.id = ifd.item_id
             WHERE ${pageAllC.join(' AND ')}
             GROUP BY fld.id
             ORDER BY LOWER(fld.name) ASC, fld.id ASC LIMIT ?`,
            'read_list_folders_filtered',
          )
          .all<FolderCardRow>(LEVEL_SECRET, ...ib.params, ...pageP, bounded + 1);
      } else {
        const baseWhere = baseC.length > 0 ? `WHERE ${baseC.join(' AND ')}` : '';
        const cntRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM folders fld JOIN accounts a ON a.id = fld.account_id ${baseWhere} LIMIT ?)`,
            'read_list_folders_cnt',
          )
          .get<{ cnt: number }>(...baseP, limits.TOTAL_MATCHING_CAP + 1);
        cnt = Number(cntRow?.cnt ?? 0);
        const pageWhere = pageC.length > 0 ? `WHERE ${pageC.join(' AND ')}` : '';
        rows = db
          .prepare(
            `SELECT fld.id AS folder_id, fld.account_id, a.source, fld.grouping_kind, fld.name,
               fld.path, fld.parent_folder_id, fld.sync_mode, LOWER(fld.name) AS _sort_name,
               (SELECT COUNT(*) FROM item_folders ifd JOIN items i ON i.id = ifd.item_id
                WHERE ifd.folder_id = fld.id AND i.status = 'live' AND i.tier != ?) AS item_count
             FROM folders fld JOIN accounts a ON a.id = fld.account_id
             ${pageWhere}
             ORDER BY LOWER(fld.name) ASC, fld.id ASC LIMIT ?`,
            'read_list_folders',
          )
          .all<FolderCardRow>(LEVEL_SECRET, ...pageP, bounded + 1);
      }
      const hasMore = rows.length > bounded;
      const sliced = hasMore ? rows.slice(0, bounded) : rows;
      const last = hasMore ? sliced[sliced.length - 1] : undefined;
      const folders: FolderCard[] = sliced.map(({ _sort_name: _, ...card }) => card);
      return {
        folders,
        total_matching: formatTotalMatching(cnt, limits.TOTAL_MATCHING_CAP),
        next_cursor: last ? encodeCursor({ n: last._sort_name, id: last.folder_id }) : null,
      };
    },

    async countItems(
      scope: ReadScope,
      filter: ItemFilter,
      groupBy?: ListGroupBy,
    ): Promise<{ readonly exact_count: number; readonly buckets: readonly CountBucket[] }> {
      assertMintedReadScope(scope);
      const b = buildItemFilterSql(filter, 'i');
      const w = ["i.status = 'live'", 'i.tier != ?', ...b.clauses].join(' AND ');
      const p: SqlParam[] = [LEVEL_SECRET, ...b.params];
      const exactRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM items i WHERE ${w}`, 'read_count')
        .get<{ cnt: number }>(...p);
      const exact_count = Number(exactRow?.cnt ?? 0);
      if (!groupBy) return { exact_count, buckets: [] };
      if (groupBy === 'year') {
        const sql =
          `SELECT strftime('%Y', COALESCE(i.authored_at, i.saved_at) / ?, 'unixepoch') AS key, ` +
          `strftime('%Y', COALESCE(i.authored_at, i.saved_at) / ?, 'unixepoch') AS label, ` +
          `COUNT(*) AS count FROM items i WHERE ${w} GROUP BY key ORDER BY key DESC`;
        return {
          exact_count,
          buckets: db
            .prepare(sql, 'read_count_yr')
            .all<CountBucket>(MS_PER_SECOND, MS_PER_SECOND, ...p),
        };
      }
      const sqlBy: Record<Exclude<ListGroupBy, 'year'>, string> = {
        source: `SELECT i.source AS key, i.source AS label, COUNT(*) AS count FROM items i WHERE ${w} GROUP BY i.source ORDER BY count DESC, key ASC`,
        folder: `SELECT f.id AS key, f.name AS label, COUNT(*) AS count FROM items i JOIN item_folders ifd ON ifd.item_id = i.id JOIN folders f ON f.id = ifd.folder_id WHERE ${w} GROUP BY f.id, f.name ORDER BY count DESC, key ASC`,
        chat: `SELECT c.id AS key, c.title AS label, COUNT(*) AS count FROM items i JOIN conversations c ON c.id = i.conversation_id WHERE ${w} GROUP BY c.id, c.title ORDER BY count DESC, key ASC`,
        person: `SELECT p.id AS key, p.display_name AS label, COUNT(DISTINCT i.id) AS count FROM items i JOIN item_people ip ON ip.item_id = i.id JOIN people p ON p.id = ip.person_id WHERE ${w} GROUP BY p.id, p.display_name ORDER BY count DESC, key ASC`,
      };
      return {
        exact_count,
        buckets: db.prepare(sqlBy[groupBy], 'read_count_grp').all<CountBucket>(...p),
      };
    },

    async getConversationWindow(
      scope: ReadScope,
      conversationId: string,
      limit: number,
      beforeTimestampMs?: number,
    ): Promise<readonly ScopedItem[]> {
      assertMintedReadScope(scope);
      const p: SqlParam[] = [sqlMaxLevelForScope(scope), conversationId, LEVEL_SECRET];
      let before = '';
      if (beforeTimestampMs !== undefined) {
        p.push(beforeTimestampMs);
        before = 'AND COALESCE(i.authored_at, i.saved_at) < ?';
      }
      const rows = db
        .prepare(
          `SELECT * FROM (${SCOPED_ITEM_SELECT}
             WHERE i.conversation_id = ? AND i.status = 'live' AND i.tier != ? ${before}
             ORDER BY COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC LIMIT ?) w
           ORDER BY COALESCE(w.authored_at, w.saved_at) ASC, w.id ASC`,
          'read_conv_window',
        )
        .all<Record<string, unknown>>(
          ...p,
          Math.max(1, Math.min(limit, limits.READ_MAX_WINDOW_MESSAGES)),
        );
      return hydrate(db, rows, scope, limits);
    },

    async getChunksForItem(scope: ReadScope, itemId: string): Promise<readonly Chunk[]> {
      assertMintedReadScope(scope);
      const rows = db
        .prepare(
          `SELECT c.*, cel.effective_tier AS _effective_tier, i.conversation_id AS _conversation_id
           FROM chunks c
           JOIN chunk_effective_levels cel ON cel.chunk_id = c.id
           JOIN items i ON i.id = c.item_id
           WHERE c.item_id = ? AND cel.is_live = 1 AND cel.effective_tier != ? AND cel.effective_tier <= ?
           ORDER BY c.chunk_index ASC`,
          'read_chunks',
        )
        .all<Record<string, unknown>>(itemId, LEVEL_SECRET, sqlMaxLevelForScope(scope));
      const out: Chunk[] = [];
      for (const row of rows) {
        const { _effective_tier, _conversation_id, ...chunkRow } = row;
        const withheld = isContentWithheld(scope, Number(_effective_tier) as Level, {
          id: String(chunkRow.item_id),
          conversation_id: _conversation_id == null ? null : String(_conversation_id),
        });
        if (!withheld) out.push(mapChunk(chunkRow));
      }
      return out;
    },
  };
}
