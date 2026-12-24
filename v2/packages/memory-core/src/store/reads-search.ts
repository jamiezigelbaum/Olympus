// Scoped search, reply-edge, attachment, and coverage read operations
// (split from reads.ts to stay well under the 800-line per-file ceiling).

import type {
  ItemAttachmentInfo,
  ScopedEdge,
  StoreCoverageStats,
  StoreFtsHit,
  StoreFtsQuery,
  StoreFtsResult,
  StoreSearchCount,
  StoreSearchCountQuery,
  StoreTitleQuery,
  StoreTitleResult,
  StoreVectorHit,
  StoreVectorQuery,
  StoreVectorResult,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  assertMintedReadScope,
  type AccountStatus,
  type AttachmentSummary,
  type DisambiguationCandidate,
  type ExtractStatus,
  type ItemFilter,
  type Level,
  type MediaKind,
  type ReadScope,
  type SearchFacetBucket,
  type StaleAccountRef,
} from '../types.ts';
import { walkKeysetPages, type SqliteDatabase, type SqlParam } from './driver.ts';
import {
  buildAccountReachFilterSql,
  buildFtsQuery,
  buildItemFilterSql,
  buildSearchMatchParts,
  buildTrigramQuery,
  escapeLike,
  expandSearchNameKinds,
  foldSearchText,
  placeholders,
  type BuiltFilter,
} from './filters.ts';
import {
  MS_PER_SECOND,
  assertWithinLimit,
  decodeCursor,
  encodeCursor,
  formatTotalMatching,
  isContentWithheld,
  parseProtectedMembers,
  sqlMaxLevelForScope,
  type VerifiedReadAccess,
} from './helpers.ts';
import { scanVectorsPaged } from './vectors.ts';

/** The one list of account statuses treated as stale in coverage (L0 Amendment 60). */
const STALE_ACCOUNT_STATUSES: readonly AccountStatus[] = [
  'stale',
  'auth_error',
  'error',
  'needs_owner',
  'rate_limited',
];
const STALE_ACCOUNT_STATUS_SQL = `a.status IN (${placeholders(STALE_ACCOUNT_STATUSES.length)})`;

type CoverageIndexMode = 'all' | 'source_judge' | 'none';

const FTS_TOP_PROBE_MIN = 1024; // number-ok: bounded FTS5 BM25 pre-rank probe cap (<= STORE_PAGE_ROWS)

function readCoverageStats(
  db: SqliteDatabase,
  limits: Limits,
  itemSel: BuiltFilter,
  accountSel: BuiltFilter | 'selected_items',
  covIdxMode: CoverageIndexMode,
): StoreCoverageStats {
  const w = ["i.status = 'live'", `i.tier != ${LEVEL_SECRET}`, ...itemSel.clauses].join(' AND ');
  const p: SqlParam[] = [...itemSel.params];
  const srcStmt = db.prepare(
    `SELECT DISTINCT a.source FROM accounts a
     WHERE EXISTS (SELECT 1 FROM items i WHERE i.account_id = a.id AND ${w})
       AND (? = 1 OR a.source > ?)
     ORDER BY a.source ASC LIMIT ?`,
    'read_cov_src',
  );
  const searchedSources: string[] = [];
  walkKeysetPages<{ source: string }, readonly [number, string]>(
    srcStmt,
    limits.STORE_PAGE_ROWS,
    [1, ''],
    (last) => [0, last.source],
    ([first, src], lim) => [...p, first, src, lim],
    (rows) => {
      for (const r of rows) searchedSources.push(r.source);
    },
  );
  const countWhere = (extra: string, tag: string, indexName?: string): number => {
    const idxClause = indexName ? ` INDEXED BY ${indexName}` : '';
    return Number(
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM items i${idxClause} WHERE ${w} AND ${extra}`, tag)
        .get<{ cnt: number }>(...p)?.cnt ?? 0,
    );
  };
  const usePartial = covIdxMode !== 'none';
  const pe = countWhere(
    "i.extract_status = 'pending'",
    'read_cov_pe',
    usePartial ? 'idx_items_pending_extract' : undefined,
  );
  const pj = countWhere(
    "i.extract_status = 'ready' AND i.tier_source = 'pending' AND i.screened_hash = i.body_hash",
    'read_cov_pj',
    covIdxMode === 'source_judge'
      ? 'idx_items_judge_source_lane'
      : covIdxMode === 'all'
        ? 'idx_items_pending_judge'
        : undefined,
  );
  const un = countWhere(
    "i.extract_status = 'failed'",
    'read_cov_un',
    usePartial ? 'idx_items_failed_extract' : undefined,
  );
  const pt = countWhere(
    'i.extract_partial = 1',
    'read_cov_pt',
    usePartial ? 'idx_items_partial_extract' : undefined,
  );
  const parked = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM work_failures wf CROSS JOIN items i ON i.id = wf.item_id WHERE wf.parked = 1 AND ${w}`,
      'read_cov_park',
    )
    .get<{ cnt: number }>(...p);
  const ac: string[] = [STALE_ACCOUNT_STATUS_SQL];
  const ap: SqlParam[] = [...STALE_ACCOUNT_STATUSES];
  if (accountSel === 'selected_items') {
    ac.push(`EXISTS (SELECT 1 FROM items i WHERE i.account_id = a.id AND ${w})`);
    ap.push(...p);
  } else {
    ac.push(...accountSel.clauses);
    ap.push(...accountSel.params);
  }
  const staleStmt = db.prepare(
    `SELECT a.id AS account_id, a.source, a.display_name, a.status, a.last_success_at
     FROM accounts a
     WHERE ${ac.join(' AND ')}
       AND (? = 1 OR a.source > ? OR (a.source = ? AND a.display_name > ?)
         OR (a.source = ? AND a.display_name = ? AND a.id > ?))
     ORDER BY a.source ASC, a.display_name ASC, a.id ASC LIMIT ?`,
    'read_cov_stale',
  );
  const stale: StaleAccountRef[] = [];
  walkKeysetPages<StaleAccountRef, readonly [number, string, string, string]>(
    staleStmt,
    limits.STORE_PAGE_ROWS,
    [1, '', '', ''],
    (last) => [0, last.source, last.display_name, last.account_id],
    ([first, src, name, id], lim) => [...ap, first, src, src, name, src, name, id, lim],
    (rows) => {
      stale.push(...rows);
    },
  );
  return {
    searched_sources: searchedSources,
    pending_extract_count: pe,
    pending_judge_count: pj,
    parked_failure_count: Number(parked?.cnt ?? 0),
    unreadable_count: un,
    partial_extract_count: pt,
    stale_accounts: stale,
  };
}

interface NameRow {
  readonly entity_kind: string;
  readonly target_id: string;
  readonly name: string;
  readonly source: string;
  readonly detail: string | null;
}

function scopedChunkTextCols(meta: boolean): string {
  return meta
    ? 'NULL AS heading, NULL AS snippet'
    : 'CASE WHEN cel.effective_tier <= ? THEN c.heading ELSE NULL END AS heading, ' +
        'CASE WHEN cel.effective_tier <= ? THEN c.text ELSE NULL END AS snippet';
}

function edgeSideCte(side: 'src' | 'dst', ph: string): string {
  const key = side === 'src' ? 'src_id' : 'dst_id';
  const other = side === 'src' ? 'dst' : 'src';
  return `SELECT e.src_id, e.dst_id, e.kind,
    src.tier AS src_tier, src.conversation_id AS src_conversation_id,
    dst.tier AS dst_tier, dst.conversation_id AS dst_conversation_id,
    MAX(src.tier, dst.tier) AS effective_tier,
    COALESCE(${other}.authored_at, ${other}.saved_at) AS _ord_ts, ${other}.id AS _ord_id,
    ROW_NUMBER() OVER (
      PARTITION BY e.${key}
      ORDER BY COALESCE(${other}.authored_at, ${other}.saved_at) ASC, ${other}.id ASC
    ) AS rn
  FROM edges e
  JOIN items src ON src.id = e.src_id
  JOIN items dst ON dst.id = e.dst_id
  WHERE e.${key} IN (${ph}) AND e.dst_id IS NOT NULL
    AND src.status = 'live' AND dst.status = 'live'
    AND src.tier != ? AND dst.tier != ?`;
}

function projectChunkHit(
  scope: VerifiedReadAccess,
  tierRaw: unknown,
  protectedMembersRaw: unknown,
  r: {
    readonly start_char: unknown;
    readonly end_char: unknown;
    readonly heading: unknown;
    readonly snippet: unknown;
  },
) {
  const tier = Number(tierRaw) as Level;
  const withheld = isContentWithheld(scope, tier, parseProtectedMembers(protectedMembersRaw));
  return {
    start_char: Number(r.start_char),
    end_char: Number(r.end_char),
    heading: withheld || r.heading === null ? null : String(r.heading),
    tier,
    content_withheld: withheld,
    snippet: withheld || r.snippet === null ? null : String(r.snippet),
  };
}

function toCandidateKind(entityKind: string): DisambiguationCandidate['kind'] {
  if (entityKind === 'conversation' || entityKind === 'folder' || entityKind === 'item') {
    return entityKind;
  }
  return 'person';
}

function selectRareFtsOrExpr(db: SqliteDatabase, raw: string, limits: Limits): string | null {
  const tokens = [...new Set(raw.match(/[\p{L}\p{N}_]+/gu) ?? [])].slice(
    0,
    limits.LIST_DEFAULT_LIMIT,
  );
  if (tokens.length === 0) return null;
  if (tokens.length === 1) return buildFtsQuery(tokens[0]!, 'or');
  const cap = Math.max(1, limits.STORE_PAGE_ROWS * 2);
  const probe = db.prepare(
    'SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM chunks_fts WHERE chunks_fts MATCH ? LIMIT ?)',
    'read_fts_df',
  );
  const dfs: { readonly cnt: number; readonly token: string }[] = [];
  for (const token of tokens) {
    const q = buildFtsQuery(token, 'and');
    if (!q) continue;
    const row = probe.get<{ cnt: number }>(q, cap);
    const cnt = Number(row?.cnt ?? 0);
    if (cnt > 0) dfs.push({ cnt, token });
  }
  if (dfs.length === 0) return null;
  dfs.sort((a, b) => (a.cnt !== b.cnt ? a.cnt - b.cnt : b.token.length - a.token.length));
  const rarest = dfs[0]!;
  // Keep only terms within 4x of the rarest term's frequency (with a 200-doc floor) so a specific
  // project/entity word isn't drowned out by generic words like "decisions" or "developments".
  const maxAllowedDf = Math.max(200, rarest.cnt * 4); // number-ok: DF-ratio cutoff for rare fallback terms
  const rare = dfs.filter((d) => d.cnt < cap && d.cnt <= maxAllowedDf).slice(0, 3);
  const chosen = rare.length > 0 ? rare : dfs.slice(0, 2);
  return buildFtsQuery(chosen.map((d) => d.token).join(' '), 'or');
}

function createStoreSearchReadersCore<S extends VerifiedReadAccess>(
  db: SqliteDatabase,
  limits: Limits,
  verifyScope: (scope: S) => void,
) {
  return {
    async searchFts(scope: S, query: StoreFtsQuery): Promise<StoreFtsResult> {
      verifyScope(scope);
      assertWithinLimit(query.limit, 'SEARCH_FTS_CANDIDATES', limits, true);
      const parts = buildSearchMatchParts(query.query, query.filter, 'i');
      const ftsExpr = query.match_any
        ? selectRareFtsOrExpr(db, query.query, limits)
        : parts.ftsExpr;
      if (!ftsExpr || query.limit <= 0) return { hits: [] };
      const sort = query.sort ?? 'relevance';
      const limit = Math.max(1, query.limit);
      const b = parts.filterSql;
      const meta = Boolean(scope.metadataOnly);
      const sqlMax = sqlMaxLevelForScope(scope);
      const inC = [
        'chunks_fts MATCH ?',
        "i.status = 'live'",
        'i.tier != ?',
        `(c.last_item_id IS NULL OR (
          EXISTS (SELECT 1 FROM chunk_members cm WHERE cm.chunk_id = c.id)
          AND NOT EXISTS (
            SELECT 1 FROM chunk_members cm
            JOIN items m ON m.id = cm.item_id
            WHERE cm.chunk_id = c.id AND (m.status != 'live' OR m.tier = ?)
          )
        ))`,
        ...b.clauses,
      ];
      const textCols = `cel.effective_tier AS tier, ${scopedChunkTextCols(meta)}`;
      const inP: SqlParam[] = [ftsExpr, LEVEL_SECRET, LEVEL_SECRET, ...b.params];
      const outerTextP: SqlParam[] = meta ? [] : [sqlMax, sqlMax];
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
      const outerOrd =
        sort === 'newest'
          ? 'ORDER BY r.sort_ts DESC, r.chunk_id DESC'
          : 'ORDER BY r.bm25_score ASC, r.chunk_id ASC';
      const fastRows = (() => {
        if (sort !== 'relevance' || query.cursor || b.clauses.length > 0) return null;
        const probeLimit = Math.min(
          limits.STORE_PAGE_ROWS,
          Math.max((limit + 1) * 4, FTS_TOP_PROBE_MIN),
        );
        const cand = db
          .prepare(
            `WITH top_fts AS MATERIALIZED (
               SELECT rowid, bm25(chunks_fts) AS bm25_score
               FROM chunks_fts
               WHERE chunks_fts MATCH ?
               ORDER BY bm25_score ASC, rowid ASC
               LIMIT ?
             ),
             probe_meta AS MATERIALIZED (
               SELECT COUNT(*) AS probe_cnt, MAX(bm25_score) AS max_probe_bm25 FROM top_fts
             ),
             scored AS (
               SELECT c.item_id, c.id AS chunk_id, t.bm25_score,
                 COALESCE(i.authored_at, i.saved_at) AS sort_ts, c.start_char, c.end_char
               FROM top_fts t
               CROSS JOIN chunks c ON c.rowid = t.rowid
               CROSS JOIN items i ON i.id = c.item_id
               WHERE i.status = 'live' AND i.tier != ?
                 AND (c.last_item_id IS NULL OR (
                   EXISTS (SELECT 1 FROM chunk_members cm WHERE cm.chunk_id = c.id)
                   AND NOT EXISTS (
                     SELECT 1 FROM chunk_members cm
                     JOIN items m ON m.id = cm.item_id
                     WHERE cm.chunk_id = c.id AND (m.status != 'live' OR m.tier = ?)
                   )
                 ))
             ),
             ranked AS MATERIALIZED (
               SELECT * FROM scored ORDER BY bm25_score ASC, chunk_id ASC LIMIT ?
             )
             SELECT r.item_id, r.chunk_id, r.bm25_score, r.sort_ts, r.start_char, r.end_char,
               cel.protected_members_json, ${textCols},
               pm.probe_cnt AS _probe_cnt, pm.max_probe_bm25 AS _max_probe_bm25
             FROM ranked r
             CROSS JOIN probe_meta pm
             JOIN chunks c ON c.id = r.chunk_id
             JOIN chunk_effective_levels cel ON cel.chunk_id = r.chunk_id
             WHERE cel.is_live = 1 AND cel.effective_tier != ?
             ORDER BY r.bm25_score ASC, r.chunk_id ASC`,
            meta ? 'read_fts_top_meta' : 'read_fts_top',
          )
          .all<Record<string, unknown>>(
            limit + 1,
            ftsExpr,
            probeLimit,
            LEVEL_SECRET,
            LEVEL_SECRET,
            limit + 1,
            ...outerTextP,
            LEVEL_SECRET,
          );
        if (cand.length > 0) {
          const probeCnt = Number(cand[0]!._probe_cnt);
          const maxProbeBm25 = Number(cand[0]!._max_probe_bm25);
          if (
            probeCnt < probeLimit ||
            (cand.length > limit && Number(cand[limit]!.bm25_score) < maxProbeBm25)
          ) {
            return cand;
          }
          return null;
        }
        const anyMatch = db
          .prepare(
            'SELECT 1 AS hit FROM chunks_fts WHERE chunks_fts MATCH ? LIMIT 1',
            'read_fts_any',
          )
          .get<{ hit: number }>(ftsExpr);
        return anyMatch ? null : [];
      })();
      const rows =
        fastRows ??
        db
          .prepare(
            `WITH scored AS (
               SELECT c.item_id, c.id AS chunk_id, bm25(chunks_fts) AS bm25_score,
                 COALESCE(i.authored_at, i.saved_at) AS sort_ts, c.start_char, c.end_char
               FROM chunks_fts
               JOIN chunks c ON c.rowid = chunks_fts.rowid
               JOIN items i ON i.id = c.item_id
               WHERE ${inC.join(' AND ')}
             ),
             ranked AS MATERIALIZED (
               SELECT * FROM scored ${outW} ${ord} LIMIT ?
             )
             SELECT r.item_id, r.chunk_id, r.bm25_score, r.sort_ts, r.start_char, r.end_char,
               cel.protected_members_json, ${textCols}
             FROM ranked r
             JOIN chunks c ON c.id = r.chunk_id
             JOIN chunk_effective_levels cel ON cel.chunk_id = r.chunk_id
             WHERE cel.is_live = 1 AND cel.effective_tier != ?
             ${outerOrd}`,
            meta ? 'read_fts_meta' : 'read_fts',
          )
          .all<Record<string, unknown>>(
            limit + 1,
            ...inP,
            ...outP,
            limit + 1,
            ...outerTextP,
            LEVEL_SECRET,
          );

      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const hits: StoreFtsHit[] = slice.map((r) => ({
        item_id: String(r.item_id),
        chunk_id: String(r.chunk_id),
        rank: -Number(r.bm25_score),
        ...projectChunkHit(scope, r.tier, r.protected_members_json, {
          start_char: r.start_char,
          end_char: r.end_char,
          heading: r.heading,
          snippet: r.snippet,
        }),
      }));
      const last = hasMore ? slice[slice.length - 1] : undefined;
      if (!last) return { hits };
      const nextCursor =
        sort === 'newest'
          ? encodeCursor({ s: 'n', t: Number(last.sort_ts), id: String(last.chunk_id) })
          : encodeCursor({ s: 'r', r: Number(last.bm25_score), id: String(last.chunk_id) });
      return { hits, next_cursor: nextCursor };
    },

    async searchVectors(scope: S, query: StoreVectorQuery): Promise<StoreVectorResult> {
      verifyScope(scope);
      assertWithinLimit(query.limit, 'SEARCH_VECTOR_CANDIDATES', limits, true);
      if (query.limit <= 0) return { hits: [] };
      const activeVersion =
        db
          .prepare('SELECT index_version FROM embed_active_version WHERE id = 1', 'embed_ver_get')
          .get<{ index_version: string | null }>()?.index_version ?? null;
      if (activeVersion === null) return { hits: [] };
      const scan = await scanVectorsPaged(db, limits, {
        vector: query.vector,
        limit: query.limit,
        activeVersion,
        filter: query.filter,
        signal: query.signal,
        maxDurationMs: query.maxDurationMs,
      });
      const ranked = scan.hits;
      if (ranked.length === 0) {
        return { hits: [], ...(scan.truncated ? { truncated: true } : {}) };
      }

      const chunkIds = ranked.map((h) => h.chunk_id);
      const meta = Boolean(scope.metadataOnly);
      const sqlMax = sqlMaxLevelForScope(scope);
      const textCols = scopedChunkTextCols(meta);
      const levelParams: SqlParam[] = meta ? [...chunkIds] : [sqlMax, sqlMax, ...chunkIds];
      const levelRows = db
        .prepare(
          `SELECT cel.chunk_id, cel.is_live, cel.effective_tier, cel.protected_members_json,
             c.start_char, c.end_char, ${textCols}
           FROM chunk_effective_levels cel
           JOIN chunks c ON c.id = cel.chunk_id
           WHERE cel.chunk_id IN (${placeholders(chunkIds.length)})`,
          meta ? 'read_vec_levels_meta' : 'read_vec_levels',
        )
        .all<{
          chunk_id: string;
          is_live: number;
          effective_tier: number;
          protected_members_json: string;
          start_char: number;
          end_char: number;
          heading: string | null;
          snippet: string | null;
        }>(chunkIds.length, ...levelParams);
      const levelByChunk = new Map(levelRows.map((r) => [r.chunk_id, r]));

      const hits: StoreVectorHit[] = [];
      for (const hit of ranked) {
        const row = levelByChunk.get(hit.chunk_id);
        if (!row || row.is_live !== 1 || Number(row.effective_tier) === LEVEL_SECRET) continue;
        hits.push({
          item_id: hit.item_id,
          chunk_id: hit.chunk_id,
          score: hit.score,
          ...projectChunkHit(scope, row.effective_tier, row.protected_members_json, row),
        });
      }
      return { hits, ...(scan.truncated ? { truncated: true } : {}) };
    },

    async searchTitles(scope: S, query: StoreTitleQuery): Promise<StoreTitleResult> {
      verifyScope(scope);
      assertWithinLimit(query.limit, 'SEARCH_FTS_CANDIDATES', limits, true);
      if (query.limit <= 0) return { hits: [] };
      const parts = buildSearchMatchParts(query.query, query.filter, 'i');
      if (!parts.titleOrFolderSql || !parts.titleSql || !parts.folderWordSql) return { hits: [] };
      const bounded = query.limit;
      const filterClauses = parts.filterSql.clauses.length
        ? `AND ${parts.filterSql.clauses.join(' AND ')}`
        : '';
      const rows = parts.titleTrigramExpr
        ? db
            .prepare(
              `WITH matched_folders(id) AS MATERIALIZED (
                 SELECT fld.id FROM folders fld WHERE ${parts.folderWordSql}
               ),
               folder_items(item_id) AS MATERIALIZED (
                 SELECT DISTINCT ifd.item_id
                 FROM matched_folders mf
                 CROSS JOIN item_folders ifd ON ifd.folder_id = mf.id
               ),
               title_items(item_id) AS MATERIALIZED (
                 SELECT DISTINCT i.id AS item_id
                 FROM names_trigram_fts nf
                 CROSS JOIN names_fts_entries ne ON ne.rowid = nf.rowid
                 CROSS JOIN items i ON i.id = ne.target_id
                 WHERE names_trigram_fts MATCH ? AND ne.entity_kind = 'item'
                   AND ${parts.titleSql}
               ),
               dedup(item_id, rank) AS (
                 SELECT item_id, MAX(rank) AS rank FROM (
                   SELECT item_id, 2 AS rank FROM title_items
                   UNION ALL
                   SELECT item_id, 1 AS rank FROM folder_items
                 ) GROUP BY item_id
               )
               SELECT i.id AS item_id, d.rank
               FROM dedup d
               CROSS JOIN items i ON i.id = d.item_id
               WHERE i.status = 'live' AND i.tier != ? ${filterClauses}
               ORDER BY d.rank DESC, COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
               LIMIT ?`,
              'read_search_titles_tri',
            )
            .all<{ item_id: string; rank: number }>(
              bounded,
              ...parts.folderParams,
              parts.titleTrigramExpr,
              ...parts.titleParams,
              LEVEL_SECRET,
              ...parts.filterSql.params,
              bounded,
            )
        : db
            .prepare(
              `WITH matched_folders(id) AS MATERIALIZED (
                 SELECT fld.id FROM folders fld WHERE ${parts.folderWordSql}
               ),
               folder_items(item_id) AS MATERIALIZED (
                 SELECT DISTINCT ifd.item_id
                 FROM matched_folders mf
                 CROSS JOIN item_folders ifd ON ifd.folder_id = mf.id
               )
               SELECT i.id AS item_id,
                 CASE WHEN ${parts.titleSql} THEN 2 ELSE 1 END AS rank
               FROM items i
               WHERE i.status = 'live' AND i.tier != ?
                 AND (${parts.titleSql} OR i.id IN (SELECT item_id FROM folder_items))
                 ${filterClauses}
               ORDER BY rank DESC, COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
               LIMIT ?`,
              'read_search_titles',
            )
            .all<{ item_id: string; rank: number }>(
              bounded,
              ...parts.folderParams,
              ...parts.titleParams,
              LEVEL_SECRET,
              ...parts.titleParams,
              ...parts.filterSql.params,
              bounded,
            );
      return { hits: rows.map((r) => ({ item_id: r.item_id, rank: Number(r.rank) })) };
    },

    async countSearchMatches(scope: S, query: StoreSearchCountQuery): Promise<StoreSearchCount> {
      verifyScope(scope);
      const parts = buildSearchMatchParts(query.query, query.filter, 'i');
      const empty: StoreSearchCount = {
        total_matching: 0,
        facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
      };
      const cteParts: string[] = [];
      const cteHeadParams: SqlParam[] = [];
      const candBranches: string[] = [];
      const scanBranches: string[] = [];
      const scanParams: SqlParam[] = [];
      const indexedTitle = Boolean(parts.titleSql && parts.titleTrigramExpr);
      const useUnionDrive =
        Boolean(parts.ftsExpr || parts.titleOrFolderSql) && (!parts.titleSql || indexedTitle);
      if (parts.ftsExpr) {
        cteParts.push(
          `fts_items(item_id) AS MATERIALIZED (
             SELECT DISTINCT c.item_id
             FROM chunks_fts
             CROSS JOIN chunks c ON c.rowid = chunks_fts.rowid
             WHERE chunks_fts MATCH ?
               AND (
                 c.last_item_id IS NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM chunk_members cm
                   JOIN items m ON m.id = cm.item_id
                   WHERE cm.chunk_id = c.id AND cm.item_id != c.item_id
                     AND (m.status != 'live' OR m.tier = ?)
                 )
               )
           )`,
        );
        cteHeadParams.push(parts.ftsExpr, LEVEL_SECRET);
        candBranches.push('SELECT item_id FROM fts_items');
        scanBranches.push('i.id IN (SELECT item_id FROM fts_items)');
      }
      if (parts.folderWordSql) {
        cteParts.push(
          `matched_folders(id) AS MATERIALIZED (
             SELECT fld.id FROM folders fld WHERE ${parts.folderWordSql}
           )`,
          `folder_items(item_id) AS MATERIALIZED (
             SELECT DISTINCT ifd.item_id
             FROM matched_folders mf
             CROSS JOIN item_folders ifd ON ifd.folder_id = mf.id
           )`,
        );
        cteHeadParams.push(...parts.folderParams);
        candBranches.push('SELECT item_id FROM folder_items');
        scanBranches.push('i.id IN (SELECT item_id FROM folder_items)');
      }
      if (parts.titleSql && indexedTitle && parts.titleTrigramExpr) {
        cteParts.push(
          `title_items(item_id) AS MATERIALIZED (
             SELECT DISTINCT i.id AS item_id
             FROM names_trigram_fts nf
             CROSS JOIN names_fts_entries ne ON ne.rowid = nf.rowid
             CROSS JOIN items i ON i.id = ne.target_id
             WHERE names_trigram_fts MATCH ? AND ne.entity_kind = 'item'
               AND ${parts.titleSql}
           )`,
        );
        cteHeadParams.push(parts.titleTrigramExpr, ...parts.titleParams);
        candBranches.push('SELECT item_id FROM title_items');
      } else if (parts.titleSql) {
        scanBranches.push(parts.titleSql);
        scanParams.push(...parts.titleParams);
      }
      if (candBranches.length === 0 && scanBranches.length === 0) return empty;

      const matchParams: SqlParam[] = [];
      if (useUnionDrive) {
        cteParts.push(`cand_ids(item_id) AS (${candBranches.join(' UNION ')})`);
        const whereClauses = ["i.status = 'live'", 'i.tier != ?', ...parts.filterSql.clauses];
        cteParts.push(
          `matched AS MATERIALIZED (
             SELECT i.id, i.source, i.sender_identity_id, COALESCE(i.authored_at, i.saved_at) AS ts
             FROM cand_ids cid
             CROSS JOIN items i ON i.id = cid.item_id
             WHERE ${whereClauses.join(' AND ')}
           )`,
        );
      } else {
        const whereClauses = [
          "i.status = 'live'",
          'i.tier != ?',
          `(${scanBranches.join(' OR ')})`,
          ...parts.filterSql.clauses,
        ];
        matchParams.push(...scanParams);
        cteParts.push(
          `matched AS MATERIALIZED (
             SELECT i.id, i.source, i.sender_identity_id, COALESCE(i.authored_at, i.saved_at) AS ts
             FROM items i
             WHERE ${whereClauses.join(' AND ')}
           )`,
        );
      }
      cteParts.push(
        `mp AS (
           SELECT m.id AS item_id, ip.person_id
           FROM matched m CROSS JOIN item_people ip ON ip.item_id = m.id
           UNION
           SELECT m.id AS item_id, idn.person_id
           FROM matched m CROSS JOIN identities idn ON idn.id = m.sender_identity_id
           WHERE m.sender_identity_id IS NOT NULL
         )`,
        `top_person AS (
           SELECT person_id, COUNT(*) AS cnt
           FROM mp
           GROUP BY person_id
           ORDER BY cnt DESC, person_id ASC
           LIMIT ?
         )`,
        `top_folder AS (
           SELECT ifd.folder_id, COUNT(*) AS cnt
           FROM matched m
           CROSS JOIN item_folders ifd ON ifd.item_id = m.id
           GROUP BY ifd.folder_id
           ORDER BY cnt DESC, ifd.folder_id ASC
           LIMIT ?
         )`,
      );

      const cap = limits.TOTAL_MATCHING_CAP;
      const facetLimit = limits.LIST_MAX_LIMIT;
      interface CombinedFacetRow {
        readonly kind: 'total' | 'source' | 'year' | 'person' | 'folder';
        readonly key: string;
        readonly label: string;
        readonly cnt: number;
      }
      const rows = db
        .prepare(
          `WITH ${cteParts.join(', ')}
           SELECT 'total' AS kind, '' AS key, '' AS label, COUNT(*) AS cnt
           FROM (SELECT 1 FROM matched LIMIT ?)
           UNION ALL
           SELECT * FROM (
             SELECT 'source' AS kind, source AS key, source AS label, COUNT(*) AS cnt
             FROM matched GROUP BY source ORDER BY cnt DESC, key ASC LIMIT ?
           )
           UNION ALL
           SELECT * FROM (
             SELECT 'year' AS kind,
               strftime('%Y', ts / ?, 'unixepoch') AS key,
               strftime('%Y', ts / ?, 'unixepoch') AS label,
               COUNT(*) AS cnt
             FROM matched GROUP BY key ORDER BY cnt DESC, key DESC LIMIT ?
           )
           UNION ALL
           SELECT * FROM (
             SELECT 'person' AS kind, p.id AS key, p.display_name AS label, tp.cnt AS cnt
             FROM top_person tp CROSS JOIN people p ON p.id = tp.person_id
             ORDER BY tp.cnt DESC, p.id ASC
           )
           UNION ALL
           SELECT * FROM (
             SELECT 'folder' AS kind, f.id AS key, f.name AS label, tf.cnt AS cnt
             FROM top_folder tf CROSS JOIN folders f ON f.id = tf.folder_id
             ORDER BY tf.cnt DESC, f.id ASC
           )`,
          'cnt_srch_all',
        )
        .all<CombinedFacetRow>(
          1 + 4 * facetLimit,
          ...cteHeadParams,
          LEVEL_SECRET,
          ...matchParams,
          ...parts.filterSql.params,
          facetLimit,
          facetLimit,
          cap + 1,
          facetLimit,
          MS_PER_SECOND,
          MS_PER_SECOND,
          facetLimit,
        );

      let total = 0;
      const bySource: SearchFacetBucket[] = [];
      const byYear: SearchFacetBucket[] = [];
      const byPerson: SearchFacetBucket[] = [];
      const byFolder: SearchFacetBucket[] = [];
      for (const r of rows) {
        if (r.kind === 'total') {
          total = Number(r.cnt);
        } else {
          const bucket: SearchFacetBucket = {
            key: r.key,
            label: r.label,
            count: formatTotalMatching(Number(r.cnt), cap),
          };
          if (r.kind === 'source') bySource.push(bucket);
          else if (r.kind === 'year') byYear.push(bucket);
          else if (r.kind === 'person') byPerson.push(bucket);
          else if (r.kind === 'folder') byFolder.push(bucket);
        }
      }
      return {
        total_matching: formatTotalMatching(total, cap),
        facets: {
          by_source: bySource,
          by_year: byYear,
          by_person: byPerson,
          by_folder: byFolder,
        },
      };
    },

    async searchNames(
      scope: S,
      query: string,
      limit = limits.LIST_DEFAULT_LIMIT,
      kinds?: readonly DisambiguationCandidate['kind'][],
    ): Promise<readonly DisambiguationCandidate[]> {
      verifyScope(scope);
      assertWithinLimit(limit, 'LIST_MAX_LIMIT', limits, true);
      const trimmed = query.trim();
      if (!trimmed) return [];
      const entityKinds = expandSearchNameKinds(kinds);
      if (entityKinds && entityKinds.length === 0) return [];
      const bounded = Math.max(1, limit);
      const fetchLimit = bounded * 2;
      const tri = buildTrigramQuery(trimmed);
      const kindSql = entityKinds
        ? `AND ne.entity_kind IN (${placeholders(entityKinds.length)})`
        : '';
      const kindParams: SqlParam[] = entityKinds ?? [];
      const folded = foldSearchText(trimmed);
      let rows = tri
        ? db
            .prepare(
              `SELECT ne.entity_kind, ne.target_id, ne.name, ne.source, ne.detail
               FROM names_trigram_fts nf
               CROSS JOIN names_fts_entries ne ON ne.rowid = nf.rowid
               WHERE names_trigram_fts MATCH ? ${kindSql} LIMIT ?`,
              'read_names_tri',
            )
            .all<NameRow>(fetchLimit, tri, ...kindParams, fetchLimit)
        : db
            .prepare(
              `SELECT ne.entity_kind, ne.target_id, ne.name, ne.source, ne.detail
               FROM names_fts_entries ne
               WHERE fold_text(ne.name) LIKE ? ESCAPE '\\' ${kindSql} LIMIT ?`,
              'read_names_like',
            )
            .all<NameRow>(fetchLimit, `%${escapeLike(folded)}%`, ...kindParams, fetchLimit);
      if (rows.length === 0 && tri) {
        const triTokens = [
          ...new Set((trimmed.match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 3)),
        ].slice(0, 6);
        if (triTokens.length >= 2) {
          const tokenMatch = triTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
          rows = db
            .prepare(
              `SELECT ne.entity_kind, ne.target_id, ne.name, ne.source, ne.detail
               FROM names_trigram_fts nf
               CROSS JOIN names_fts_entries ne ON ne.rowid = nf.rowid
               WHERE names_trigram_fts MATCH ? ${kindSql} LIMIT ?`,
              'read_names_tri_tok',
            )
            .all<NameRow>(fetchLimit, tokenMatch, ...kindParams, fetchLimit);
        }
      }
      if (rows.length === 0 && folded.length > 0) {
        const foldedTokens = [
          ...new Set((folded.match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2)),
        ].slice(0, 6);
        const foldWhere =
          foldedTokens.length >= 2
            ? `(${foldedTokens.map(() => `fold_text(ne.name) LIKE ? ESCAPE '\\'`).join(' AND ')})`
            : `fold_text(ne.name) LIKE ? ESCAPE '\\'`;
        const foldParams: SqlParam[] =
          foldedTokens.length >= 2
            ? foldedTokens.map((t) => `%${escapeLike(t)}%`)
            : [`%${escapeLike(folded)}%`];
        rows = db
          .prepare(
            `SELECT ne.entity_kind, ne.target_id, ne.name, ne.source, ne.detail
             FROM names_fts_entries ne
             WHERE ${foldWhere} ${kindSql} LIMIT ?`,
            'read_names_fold',
          )
          .all<NameRow>(fetchLimit, ...foldParams, ...kindParams, fetchLimit);
      }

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
      scope: S,
      itemIds: readonly string[],
      perItem: number,
    ): Promise<readonly ScopedEdge[]> {
      verifyScope(scope);
      assertWithinLimit(itemIds.length, 'TOTAL_MATCHING_CAP', limits);
      assertWithinLimit(itemIds.length * Math.max(0, perItem) * 2, 'TOTAL_MATCHING_CAP', limits);
      if (!itemIds.length || perItem <= 0) return [];
      const uniq = [...new Set(itemIds)];
      const ph = placeholders(uniq.length);
      const maxRows = uniq.length * perItem * 2;
      const rows = db
        .prepare(
          `WITH out_e AS (${edgeSideCte('src', ph)}), in_e AS (${edgeSideCte('dst', ph)})
           SELECT src_id, dst_id, kind, src_tier, src_conversation_id,
             dst_tier, dst_conversation_id, effective_tier
           FROM (
             SELECT src_id, dst_id, kind, src_tier, src_conversation_id,
               dst_tier, dst_conversation_id, effective_tier, 0 AS _side, _ord_ts, _ord_id
             FROM out_e WHERE rn <= ?
             UNION ALL
             SELECT src_id, dst_id, kind, src_tier, src_conversation_id,
               dst_tier, dst_conversation_id, effective_tier, 1 AS _side, _ord_ts, _ord_id
             FROM in_e WHERE rn <= ?
           )
           ORDER BY _side ASC, _ord_ts ASC, _ord_id ASC, src_id ASC, dst_id ASC`,
          'read_reply_edges',
        )
        .all<{
          src_id: string;
          dst_id: string;
          kind: 'replies_to';
          src_tier: number;
          src_conversation_id: string | null;
          dst_tier: number;
          dst_conversation_id: string | null;
          effective_tier: number;
        }>(
          maxRows,
          ...uniq,
          LEVEL_SECRET,
          LEVEL_SECRET,
          ...uniq,
          LEVEL_SECRET,
          LEVEL_SECRET,
          perItem,
          perItem,
        );
      const seen = new Set<string>();
      const out: ScopedEdge[] = [];
      for (const r of rows) {
        const key = `${r.src_id}\0${r.dst_id}\0${r.kind}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          src_id: r.src_id,
          dst_id: r.dst_id,
          kind: r.kind,
          effective_tier: Number(r.effective_tier) as Level,
          content_withheld:
            isContentWithheld(scope, Number(r.src_tier) as Level, {
              id: r.src_id,
              conversation_id: r.src_conversation_id,
            }) ||
            isContentWithheld(scope, Number(r.dst_tier) as Level, {
              id: r.dst_id,
              conversation_id: r.dst_conversation_id,
            }),
        });
      }
      return out;
    },

    async getItemAttachments(
      scope: S,
      itemIds: readonly string[],
    ): Promise<ReadonlyMap<string, ItemAttachmentInfo>> {
      verifyScope(scope);
      assertWithinLimit(itemIds.length, 'LIST_MAX_LIMIT', limits, true);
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
      const perItemAtt = limits.LIST_DEFAULT_LIMIT;
      const maxRows = uniq.length * Math.max(1, perItemAtt);
      const rows = db
        .prepare(
          `WITH parents AS (
             SELECT i.id AS item_id, i.parent_item_id,
               CASE WHEN p.id IS NOT NULL AND p.status = 'live' AND p.tier != ? THEN p.title ELSE NULL END AS parent_title,
               (SELECT COUNT(*) FROM items c WHERE c.parent_item_id = i.id AND c.status = 'live' AND c.tier != ?) AS attachment_count
             FROM items i
             LEFT JOIN items p ON p.id = i.parent_item_id
             WHERE i.id IN (${placeholders(uniq.length)}) AND i.status = 'live' AND i.tier != ?
           ),
           ranked_children AS (
             SELECT c.parent_item_id, c.id AS child_id, c.title AS child_title,
               c.media_kind AS child_media_kind, c.extract_status AS child_extract_status,
               c.tier AS child_tier,
               ROW_NUMBER() OVER (PARTITION BY c.parent_item_id ORDER BY c.title ASC, c.id ASC) AS rn
             FROM items c
             WHERE c.parent_item_id IN (SELECT item_id FROM parents)
               AND c.status = 'live' AND c.tier != ?
           )
           SELECT p.item_id, p.parent_item_id, p.parent_title, p.attachment_count,
             rc.child_id, rc.child_title, rc.child_media_kind, rc.child_extract_status, rc.child_tier
           FROM parents p
           LEFT JOIN ranked_children rc ON rc.parent_item_id = p.item_id AND rc.rn <= ?
           ORDER BY p.item_id ASC, rc.rn ASC`,
          'read_item_attachments',
        )
        .all<{
          item_id: string;
          parent_item_id: string | null;
          parent_title: string | null;
          attachment_count: number;
          child_id: string | null;
          child_title: string | null;
          child_media_kind: MediaKind | null;
          child_extract_status: ExtractStatus | null;
          child_tier: number | null;
        }>(maxRows, LEVEL_SECRET, LEVEL_SECRET, ...uniq, LEVEL_SECRET, LEVEL_SECRET, perItemAtt);
      for (const r of rows) {
        let entry = out.get(r.item_id);
        if (!entry) {
          entry = {
            item_id: r.item_id,
            parent_item_id: r.parent_item_id,
            parent_title: r.parent_title,
            attachment_count: Number(r.attachment_count),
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
        }
      }
      return out;
    },

    async getCoverageStats(scope: S, filter?: ItemFilter): Promise<StoreCoverageStats> {
      verifyScope(scope);
      const covIdxMode: CoverageIndexMode =
        filter?.conversation_id !== undefined || filter?.parent_item_id !== undefined
          ? 'none'
          : typeof filter?.source === 'string'
            ? 'source_judge'
            : 'all';
      return readCoverageStats(
        db,
        limits,
        buildItemFilterSql(filter, 'i'),
        buildAccountReachFilterSql(filter, 'a'),
        covIdxMode,
      );
    },

    async getCoverageStatsForItems(
      scope: S,
      itemIds: readonly string[],
    ): Promise<StoreCoverageStats> {
      verifyScope(scope);
      assertWithinLimit(itemIds.length, 'LIST_MAX_LIMIT', limits, true);
      const uniq = [...new Set(itemIds)];
      const itemSel: BuiltFilter =
        uniq.length === 0
          ? { clauses: ['1 = 0'], params: [] }
          : { clauses: [`i.id IN (${placeholders(uniq.length)})`], params: uniq };
      return readCoverageStats(db, limits, itemSel, 'selected_items', 'none');
    },
  };
}

export function createStoreSearchReaders(db: SqliteDatabase, limits: Limits) {
  return createStoreSearchReadersCore<ReadScope>(db, limits, assertMintedReadScope);
}

export function createStoreSearchReadersWithAccess(db: SqliteDatabase, limits: Limits) {
  return createStoreSearchReadersCore<VerifiedReadAccess>(db, limits, () => {});
}
