// Scoped SQL read operations and scoped vector search
// (Plan 3.1, 3.2, 5.1, R7, R10, R15, freeze review D & L, Amendments 4 & 9).
// Every reader asserts a runtime-minted ReadScope and enforces scope directly in SQL.

import type {
  ItemAttachmentInfo,
  ScopedEdge,
  ScopedItem,
  StoreCoverageStats,
  StoreFtsHit,
  StoreFtsQuery,
  StoreFtsResult,
  StoreListConversationsQuery,
  StoreListFoldersQuery,
  StoreListItemsQuery,
  StoreListItemsResult,
  StoreVectorHit,
  StoreVectorQuery,
  StoreVectorResult,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  assertMintedReadScope,
  type AttachmentSummary,
  type Chunk,
  type ConversationCard,
  type CountBucket,
  type DisambiguationCandidate,
  type ExtractStatus,
  type FolderCard,
  type ItemFilter,
  type Level,
  type ListGroupBy,
  type ListSort,
  type MediaKind,
  type ReadScope,
  type StaleAccountRef,
} from '../types.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import {
  buildFtsQuery,
  buildItemFilterSql,
  buildTrigramQuery,
  escapeLike,
  expandSearchNameKinds,
  hasItemLevelFilter,
  placeholders,
  pushInFilter,
} from './filters.ts';
import {
  decodeCursor,
  encodeCursor,
  formatTotalMatching,
  mapChunk,
  mapScopedItem,
} from './helpers.ts';
import type { ExactFloat32VectorIndex } from './vectors.ts';

const SCOPED_ITEM_SELECT =
  'SELECT i.id, i.account_id, i.source, i.part, i.external_id, i.parent_item_id, ' +
  'i.conversation_id, i.media_kind, i.message_kind, i.title, i.sender_identity_id, ' +
  'i.is_from_me, i.forwarded_from, i.quoted_author, i.canonical_url, ' +
  'CASE WHEN i.tier <= ? THEN i.body_text ELSE NULL END AS body_text, ' +
  'i.body_hash, i.authored_at, i.saved_at, i.saved_at_estimated, i.updated_at, i.status, ' +
  'i.superseded_by, i.deleted_at, i.tier, i.tier_source, i.tier_model, i.judge_version, ' +
  'i.judged_hash, i.judged_at, i.screened_hash, i.extract_status, i.extract_partial, ' +
  'i.extract_model, i.extract_error, i.metadata_json, ' +
  'CASE WHEN i.tier > ? THEN 1 ELSE 0 END AS content_withheld, ' +
  'c.title AS conversation_title, sid.person_id AS sender_person_id, ' +
  'sid.display_name AS sender_identity_name, sid.name_source AS sender_name_source, ' +
  'sid.value_norm AS sender_value_norm, sp.display_name AS sender_person_name ' +
  'FROM items i ' +
  'LEFT JOIN conversations c ON c.id = i.conversation_id ' +
  'LEFT JOIN identities sid ON sid.id = i.sender_identity_id ' +
  'LEFT JOIN people sp ON sp.id = sid.person_id';

const ONE_SECOND = 1;
const MS_PER_SECOND = ONE_SECOND * 1_000;

function toCandidateKind(entityKind: string): DisambiguationCandidate['kind'] {
  switch (entityKind) {
    case 'conversation':
      return 'conversation';
    case 'folder':
      return 'folder';
    case 'item':
      return 'item';
    default:
      return 'person';
  }
}

function hydrate(db: SqliteDatabase, rows: readonly Record<string, unknown>[]): ScopedItem[] {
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
  return rows.map((r) => mapScopedItem(r, folderMap.get(String(r.id)) ?? []));
}

export function createStoreReaders(
  db: SqliteDatabase,
  limits: Limits,
  vectors: ExactFloat32VectorIndex,
) {
  return {
    async getItem(scope: ReadScope, itemId: string): Promise<ScopedItem | null> {
      assertMintedReadScope(scope);
      const row = db
        .prepare(
          `${SCOPED_ITEM_SELECT} WHERE i.id = ? AND i.status = 'live' AND i.tier != ?`,
          'read_get_item',
        )
        .get<Record<string, unknown>>(scope.maxLevel, scope.maxLevel, itemId, LEVEL_SECRET);
      return row ? (hydrate(db, [row])[0] ?? null) : null;
    },

    async getItems(scope: ReadScope, itemIds: readonly string[]): Promise<readonly ScopedItem[]> {
      assertMintedReadScope(scope);
      if (!itemIds.length) return [];
      const rows = db
        .prepare(
          `${SCOPED_ITEM_SELECT} WHERE i.id IN (${placeholders(itemIds.length)}) AND i.status = 'live' AND i.tier != ?`,
          'read_get_items',
        )
        .all<Record<string, unknown>>(scope.maxLevel, scope.maxLevel, ...itemIds, LEVEL_SECRET);
      const byId = new Map(hydrate(db, rows).map((it) => [it.id, it]));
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
      const pageP: SqlParam[] = [scope.maxLevel, scope.maxLevel, ...baseP];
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
      const items = hydrate(db, hasMore ? rows.slice(0, limit) : rows);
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

    async listMatchingItemIds(scope: ReadScope, filter?: ItemFilter): Promise<ReadonlySet<string>> {
      assertMintedReadScope(scope);
      const b = buildItemFilterSql(filter, 'i');
      const where = ["i.status = 'live'", 'i.tier != ?', ...b.clauses].join(' AND ');
      const rows = db
        .prepare(`SELECT i.id FROM items i WHERE ${where}`, 'read_match_ids')
        .all<{ id: string }>(LEVEL_SECRET, ...b.params);
      return new Set(rows.map((r) => r.id));
    },

    async listConversations(
      scope: ReadScope,
      query: StoreListConversationsQuery,
    ): Promise<readonly ConversationCard[]> {
      assertMintedReadScope(scope);
      const c: string[] = [];
      const p: SqlParam[] = [];
      pushInFilter(c, p, 'a.source', query.filter?.source);
      if (query.filter?.account_id !== undefined) {
        c.push('c.account_id = ?');
        p.push(query.filter.account_id);
      }
      if (query.filter?.conversation_id !== undefined) {
        c.push('c.id = ?');
        p.push(query.filter.conversation_id);
      }
      if (query.filter?.conversation_query?.trim()) {
        c.push("LOWER(c.title) LIKE ? ESCAPE '\\'");
        p.push(`%${escapeLike(query.filter.conversation_query.trim().toLowerCase())}%`);
      }
      if (query.cursor) {
        const cur = decodeCursor<{ t?: number; id?: string }>(query.cursor);
        if (typeof cur.t !== 'number' || typeof cur.id !== 'string') {
          throw new Error('Invalid conversation cursor');
        }
        c.push(
          '(COALESCE(c.last_item_at, 0) < ? OR (COALESCE(c.last_item_at, 0) = ? AND c.id > ?))',
        );
        p.push(cur.t, cur.t, cur.id);
      }
      const whereSql = c.length > 0 ? `WHERE ${c.join(' AND ')}` : '';
      return db
        .prepare(
          `SELECT c.id AS conversation_id, c.account_id, a.source, c.kind, c.title,
             c.parent_conversation_id, c.last_item_at,
             (SELECT COUNT(*) FROM items i WHERE i.conversation_id = c.id AND i.status = 'live' AND i.tier != ?) AS item_count
           FROM conversations c JOIN accounts a ON a.id = c.account_id
           ${whereSql}
           ORDER BY COALESCE(c.last_item_at, 0) DESC, c.id ASC LIMIT ?`,
          'read_list_convs',
        )
        .all<ConversationCard>(
          LEVEL_SECRET,
          ...p,
          Math.max(1, Math.min(query.limit, limits.LIST_MAX_LIMIT)),
        );
    },

    async listFolders(
      scope: ReadScope,
      query: StoreListFoldersQuery,
    ): Promise<readonly FolderCard[]> {
      assertMintedReadScope(scope);
      const f = query.filter;
      const c: string[] = [];
      const p: SqlParam[] = [];
      pushInFilter(c, p, 'a.source', f?.source);
      if (f?.account_id !== undefined) {
        c.push('fld.account_id = ?');
        p.push(f.account_id);
      }
      if (f?.folder !== undefined) {
        c.push(
          "(fld.id = ? OR LOWER(fld.name) = LOWER(?) OR LOWER(COALESCE(fld.path, '')) = LOWER(?))",
        );
        p.push(f.folder, f.folder, f.folder);
      }
      if (query.cursor) {
        const cur = decodeCursor<{ n?: string; id?: string }>(query.cursor);
        if (typeof cur.n !== 'string' || typeof cur.id !== 'string') {
          throw new Error('Invalid folder cursor');
        }
        c.push('(LOWER(fld.name) > ? OR (LOWER(fld.name) = ? AND fld.id > ?))');
        p.push(cur.n, cur.n, cur.id);
      }
      const bounded = Math.max(1, Math.min(query.limit, limits.LIST_MAX_LIMIT));
      if (hasItemLevelFilter(f)) {
        const ib = buildItemFilterSql(f, 'i');
        const allC = ["i.status = 'live'", 'i.tier != ?', ...ib.clauses, ...c];
        return db
          .prepare(
            `SELECT fld.id AS folder_id, fld.account_id, a.source, fld.grouping_kind, fld.name,
               fld.path, fld.parent_folder_id, fld.sync_mode,
               COUNT(DISTINCT i.id) AS item_count
             FROM folders fld
             JOIN accounts a ON a.id = fld.account_id
             JOIN item_folders ifd ON ifd.folder_id = fld.id
             JOIN items i ON i.id = ifd.item_id
             WHERE ${allC.join(' AND ')}
             GROUP BY fld.id
             ORDER BY LOWER(fld.name) ASC, fld.id ASC LIMIT ?`,
            'read_list_folders_filtered',
          )
          .all<FolderCard>(LEVEL_SECRET, ...ib.params, ...p, bounded);
      }
      const whereSql = c.length > 0 ? `WHERE ${c.join(' AND ')}` : '';
      return db
        .prepare(
          `SELECT fld.id AS folder_id, fld.account_id, a.source, fld.grouping_kind, fld.name,
             fld.path, fld.parent_folder_id, fld.sync_mode,
             (SELECT COUNT(*) FROM item_folders ifd JOIN items i ON i.id = ifd.item_id
              WHERE ifd.folder_id = fld.id AND i.status = 'live' AND i.tier != ?) AS item_count
           FROM folders fld JOIN accounts a ON a.id = fld.account_id
           ${whereSql}
           ORDER BY LOWER(fld.name) ASC, fld.id ASC LIMIT ?`,
          'read_list_folders',
        )
        .all<FolderCard>(LEVEL_SECRET, ...p, bounded);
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
      const p: SqlParam[] = [scope.maxLevel, scope.maxLevel, conversationId, LEVEL_SECRET];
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
      return hydrate(db, rows);
    },

    async getChunksForItem(scope: ReadScope, itemId: string): Promise<readonly Chunk[]> {
      assertMintedReadScope(scope);
      return db
        .prepare(
          `SELECT c.* FROM chunks c
           JOIN chunk_effective_levels cel ON cel.chunk_id = c.id
           WHERE c.item_id = ? AND cel.is_live = 1 AND cel.effective_tier != ? AND cel.effective_tier <= ?
           ORDER BY c.chunk_index ASC`,
          'read_chunks',
        )
        .all<Record<string, unknown>>(itemId, LEVEL_SECRET, scope.maxLevel)
        .map(mapChunk);
    },

    async searchFts(scope: ReadScope, query: StoreFtsQuery): Promise<StoreFtsResult> {
      assertMintedReadScope(scope);
      const ftsExpr = buildFtsQuery(query.query);
      if (!ftsExpr) return { hits: [] };
      const sort = query.sort ?? 'relevance';
      const limit = Math.max(1, Math.min(query.limit, limits.SEARCH_FTS_CANDIDATES));
      const b = buildItemFilterSql(query.filter, 'i');
      const inC = [
        'chunks_fts MATCH ?',
        'cel.is_live = 1',
        'cel.effective_tier != ?',
        ...b.clauses,
      ];
      const inP: SqlParam[] = [
        scope.maxLevel,
        scope.maxLevel,
        scope.maxLevel,
        ftsExpr,
        LEVEL_SECRET,
        ...b.params,
      ];
      let outW = '';
      const outP: SqlParam[] = [];
      if (query.cursor) {
        const cur = decodeCursor<{ s?: string; t?: number; r?: number; id?: string }>(query.cursor);
        if (
          sort === 'newest' &&
          cur.s === 'n' &&
          typeof cur.t === 'number' &&
          typeof cur.id === 'string'
        ) {
          outW = 'WHERE (sort_ts < ? OR (sort_ts = ? AND chunk_id < ?))';
          outP.push(cur.t, cur.t, cur.id);
        } else if (
          sort === 'relevance' &&
          cur.s === 'r' &&
          typeof cur.r === 'number' &&
          typeof cur.id === 'string'
        ) {
          outW = 'WHERE (bm25_score > ? OR (bm25_score = ? AND chunk_id > ?))';
          outP.push(cur.r, cur.r, cur.id);
        } else {
          throw new Error('Invalid FTS cursor');
        }
      }
      const ord =
        sort === 'newest'
          ? 'ORDER BY sort_ts DESC, chunk_id DESC'
          : 'ORDER BY bm25_score ASC, chunk_id ASC';
      const rows = db
        .prepare(
          `WITH scored AS (
             SELECT c.item_id, c.id AS chunk_id, bm25(chunks_fts) AS bm25_score,
               COALESCE(i.authored_at, i.saved_at) AS sort_ts, c.start_char, c.end_char,
               CASE WHEN cel.effective_tier <= ? THEN c.heading ELSE NULL END AS heading,
               cel.effective_tier AS tier,
               CASE WHEN cel.effective_tier > ? THEN 1 ELSE 0 END AS content_withheld,
               CASE WHEN cel.effective_tier <= ? THEN c.text ELSE NULL END AS snippet
             FROM chunks_fts
             JOIN chunks c ON c.rowid = chunks_fts.rowid
             JOIN chunk_effective_levels cel ON cel.chunk_id = c.id
             JOIN items i ON i.id = c.item_id
             WHERE ${inC.join(' AND ')}
           ) SELECT * FROM scored ${outW} ${ord} LIMIT ?`,
          'read_fts',
        )
        .all<Record<string, unknown>>(...inP, ...outP, limit + 1);

      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const hits: StoreFtsHit[] = slice.map((r) => ({
        item_id: String(r.item_id),
        chunk_id: String(r.chunk_id),
        rank: -Number(r.bm25_score),
        start_char: Number(r.start_char),
        end_char: Number(r.end_char),
        heading: r.heading === null ? null : String(r.heading),
        tier: Number(r.tier) as Level,
        content_withheld: Number(r.content_withheld) === 1,
        snippet: r.snippet === null ? null : String(r.snippet),
      }));
      const last = hasMore ? slice[slice.length - 1] : undefined;
      if (!last) return { hits };
      const nextCursor =
        sort === 'newest'
          ? encodeCursor({ s: 'n', t: Number(last.sort_ts), id: String(last.chunk_id) })
          : encodeCursor({ s: 'r', r: Number(last.bm25_score), id: String(last.chunk_id) });
      return { hits, next_cursor: nextCursor };
    },

    async searchVectors(scope: ReadScope, query: StoreVectorQuery): Promise<StoreVectorResult> {
      assertMintedReadScope(scope);
      if (query.limit <= 0) return { hits: [] };
      const limit = Math.min(query.limit, limits.SEARCH_VECTOR_CANDIDATES);
      const b = buildItemFilterSql(query.filter, 'i');
      let allowedItemIds: ReadonlySet<string> | undefined;
      if (b.clauses.length > 0) {
        const where = ["i.status = 'live'", 'i.tier != ?', ...b.clauses].join(' AND ');
        const rows = db
          .prepare(`SELECT i.id FROM items i WHERE ${where}`, 'read_vec_filter')
          .all<{ id: string }>(LEVEL_SECRET, ...b.params);
        if (rows.length === 0) return { hits: [] };
        allowedItemIds = new Set(rows.map((r) => r.id));
      }
      const ranked = vectors.searchSync(query.vector, limit, {
        allowed_item_ids: allowedItemIds,
        index_version: query.index_version,
      });
      if (ranked.length === 0) return { hits: [] };

      const chunkIds = ranked.map((h) => h.chunk_id);
      const levelRows = db
        .prepare(
          `SELECT cel.chunk_id, cel.is_live, cel.effective_tier
           FROM chunk_effective_levels cel
           WHERE cel.chunk_id IN (${placeholders(chunkIds.length)})`,
          'read_vec_levels',
        )
        .all<{ chunk_id: string; is_live: number; effective_tier: number }>(...chunkIds);
      const levelByChunk = new Map(levelRows.map((r) => [r.chunk_id, r]));

      const hits: StoreVectorHit[] = [];
      for (const hit of ranked) {
        const meta = levelByChunk.get(hit.chunk_id);
        if (!meta || meta.is_live !== 1 || Number(meta.effective_tier) === LEVEL_SECRET) continue;
        const tier = Number(meta.effective_tier) as Level;
        hits.push({
          item_id: hit.item_id,
          chunk_id: hit.chunk_id,
          score: hit.score,
          tier,
          content_withheld: tier > scope.maxLevel,
        });
      }
      return { hits };
    },

    async searchNames(
      scope: ReadScope,
      query: string,
      limit = limits.LIST_DEFAULT_LIMIT,
      kinds?: readonly DisambiguationCandidate['kind'][],
    ): Promise<readonly DisambiguationCandidate[]> {
      assertMintedReadScope(scope);
      const trimmed = query.trim();
      if (!trimmed) return [];
      const entityKinds = expandSearchNameKinds(kinds);
      if (entityKinds && entityKinds.length === 0) return [];
      const bounded = Math.max(1, Math.min(limit, limits.LIST_MAX_LIMIT));
      const tri = buildTrigramQuery(trimmed);
      const kindSql = entityKinds
        ? `AND ne.entity_kind IN (${placeholders(entityKinds.length)})`
        : '';
      const kindParams: SqlParam[] = entityKinds ?? [];
      const rows = tri
        ? db
            .prepare(
              `SELECT ne.entity_kind, ne.target_id, ne.name, ne.source, ne.detail
               FROM names_trigram_fts nf
               JOIN names_fts_entries ne ON ne.rowid = nf.rowid
               WHERE names_trigram_fts MATCH ? ${kindSql} LIMIT ?`,
              'read_names_tri',
            )
            .all<{
              entity_kind: string;
              target_id: string;
              name: string;
              source: string;
              detail: string | null;
            }>(tri, ...kindParams, bounded * 2)
        : db
            .prepare(
              `SELECT ne.entity_kind, ne.target_id, ne.name, ne.source, ne.detail
               FROM names_fts_entries ne
               WHERE LOWER(ne.name) LIKE ? ESCAPE '\\' ${kindSql} LIMIT ?`,
              'read_names_like',
            )
            .all<{
              entity_kind: string;
              target_id: string;
              name: string;
              source: string;
              detail: string | null;
            }>(`%${escapeLike(trimmed.toLowerCase())}%`, ...kindParams, bounded * 2);

      const seen = new Set<string>();
      const raw: {
        kind: DisambiguationCandidate['kind'];
        id: string;
        title: string;
        source?: string;
        detail?: string;
      }[] = [];
      const perCnt = new Map<string, number>();
      for (const r of rows) {
        const kind = toCandidateKind(r.entity_kind);
        if (seen.has(`${kind}:${r.target_id}`)) continue;
        seen.add(`${kind}:${r.target_id}`);
        if (kind === 'person') {
          const lower = r.name.toLowerCase();
          perCnt.set(lower, (perCnt.get(lower) ?? 0) + 1);
        }
        raw.push({
          kind,
          id: r.target_id,
          title: r.name,
          source: r.source || undefined,
          detail: r.detail ?? undefined,
        });
        if (raw.length >= bounded) break;
      }
      return raw.map((c) => ({
        ...c,
        possibly_same:
          c.kind === 'person' && (perCnt.get(c.title.toLowerCase()) ?? 0) > 1 ? true : undefined,
      }));
    },

    async getReplyEdges(
      scope: ReadScope,
      itemIds: readonly string[],
    ): Promise<readonly ScopedEdge[]> {
      assertMintedReadScope(scope);
      if (!itemIds.length) return [];
      const ph = placeholders(itemIds.length);
      return db
        .prepare(
          `SELECT e.src_id, e.dst_id, e.kind, MAX(src.tier, dst.tier) AS effective_tier,
             CASE WHEN MAX(src.tier, dst.tier) > ? THEN 1 ELSE 0 END AS content_withheld
           FROM edges e
           JOIN items src ON src.id = e.src_id
           JOIN items dst ON dst.id = e.dst_id
           WHERE (e.src_id IN (${ph}) OR e.dst_id IN (${ph}))
             AND e.dst_id IS NOT NULL
             AND src.status = 'live' AND dst.status = 'live'
             AND src.tier != ? AND dst.tier != ?`,
          'read_reply_edges',
        )
        .all<{
          src_id: string;
          dst_id: string;
          kind: 'replies_to';
          effective_tier: Level;
          content_withheld: number;
        }>(scope.maxLevel, ...itemIds, ...itemIds, LEVEL_SECRET, LEVEL_SECRET)
        .map((r) => ({ ...r, content_withheld: Number(r.content_withheld) === 1 }));
    },

    async getItemAttachments(
      scope: ReadScope,
      itemIds: readonly string[],
    ): Promise<ReadonlyMap<string, ItemAttachmentInfo>> {
      assertMintedReadScope(scope);
      const out = new Map<
        string,
        {
          item_id: string;
          parent_item_id: string | null;
          parent_title: string | null;
          attachment_count: number;
          attachments: AttachmentSummary[];
        }
      >();
      if (!itemIds.length) return out;
      const uniq = [...new Set(itemIds)];
      const rows = db
        .prepare(
          `SELECT i.id AS item_id, i.parent_item_id,
             CASE WHEN p.id IS NOT NULL AND p.status = 'live' AND p.tier != ? THEN p.title ELSE NULL END AS parent_title,
             c.id AS child_id, c.title AS child_title, c.media_kind AS child_media_kind,
             c.extract_status AS child_extract_status, c.tier AS child_tier
           FROM items i
           LEFT JOIN items p ON p.id = i.parent_item_id
           LEFT JOIN items c ON c.parent_item_id = i.id AND c.status = 'live' AND c.tier != ?
           WHERE i.id IN (${placeholders(uniq.length)}) AND i.status = 'live' AND i.tier != ?
           ORDER BY i.id ASC, COALESCE(c.authored_at, c.saved_at) ASC, c.id ASC`,
          'read_item_attachments',
        )
        .all<{
          item_id: string;
          parent_item_id: string | null;
          parent_title: string | null;
          child_id: string | null;
          child_title: string | null;
          child_media_kind: MediaKind | null;
          child_extract_status: ExtractStatus | null;
          child_tier: number | null;
        }>(LEVEL_SECRET, LEVEL_SECRET, ...uniq, LEVEL_SECRET);
      for (const r of rows) {
        let entry = out.get(r.item_id);
        if (!entry) {
          entry = {
            item_id: r.item_id,
            parent_item_id: r.parent_item_id,
            parent_title: r.parent_title,
            attachment_count: 0,
            attachments: [],
          };
          out.set(r.item_id, entry);
        }
        if (r.child_id !== null) {
          entry.attachments.push({
            item_id: r.child_id,
            title: r.child_title,
            media_kind: r.child_media_kind!,
            extract_status: r.child_extract_status!,
            secure: Number(r.child_tier) > LEVEL_PRIVATE,
          });
          entry.attachment_count = entry.attachments.length;
        }
      }
      return out;
    },

    async getCoverageStats(scope: ReadScope, filter?: ItemFilter): Promise<StoreCoverageStats> {
      assertMintedReadScope(scope);
      const b = buildItemFilterSql(filter, 'i');
      const w = ["i.status = 'live'", 'i.tier != ?', ...b.clauses].join(' AND ');
      const p: SqlParam[] = [LEVEL_SECRET, ...b.params];
      const srcs = db
        .prepare(
          `SELECT DISTINCT i.source FROM items i WHERE ${w} ORDER BY i.source ASC`,
          'read_cov_src',
        )
        .all<{ source: string }>(...p);
      const cnt = db
        .prepare(
          `SELECT SUM(i.extract_status = 'pending') AS pe,
             SUM(i.extract_status = 'ready' AND i.screened_hash = i.body_hash AND i.tier_source = 'pending') AS pj,
             SUM(i.extract_status = 'failed') AS un,
             SUM(i.extract_partial = 1) AS pt
           FROM items i WHERE ${w}`,
          'read_cov_cnt',
        )
        .get<{ pe: number | null; pj: number | null; un: number | null; pt: number | null }>(...p);
      const parked = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM work_failures wf JOIN items i ON i.id = wf.item_id WHERE wf.parked = 1 AND ${w}`,
          'read_cov_park',
        )
        .get<{ cnt: number }>(...p);
      const ac: string[] = [
        "status IN ('stale','auth_error','error','needs_owner','rate_limited')",
      ];
      const ap: SqlParam[] = [];
      pushInFilter(ac, ap, 'source', filter?.source);
      if (filter?.account_id !== undefined) {
        ac.push('id = ?');
        ap.push(filter.account_id);
      }
      const stale = db
        .prepare(
          `SELECT id AS account_id, source, display_name, status, last_success_at
           FROM accounts WHERE ${ac.join(' AND ')} ORDER BY source, display_name`,
          'read_cov_stale',
        )
        .all<StaleAccountRef>(...ap);
      return {
        searched_sources: srcs.map((r) => r.source),
        pending_extract_count: Number(cnt?.pe ?? 0),
        pending_judge_count: Number(cnt?.pj ?? 0),
        parked_failure_count: Number(parked?.cnt ?? 0),
        unreadable_count: Number(cnt?.un ?? 0),
        partial_extract_count: Number(cnt?.pt ?? 0),
        stale_accounts: stale,
      };
    },
  };
}
