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
  StoreTitleHit,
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
import type { SqliteDatabase, SqlParam } from './driver.ts';
import {
  buildItemFilterSql,
  buildSearchMatchParts,
  buildTrigramQuery,
  escapeLike,
  expandSearchNameKinds,
  placeholders,
  pushInFilter,
} from './filters.ts';
import {
  decodeCursor,
  encodeCursor,
  formatTotalMatching,
  isContentWithheld,
  sqlMaxLevelForScope,
} from './helpers.ts';
import type { ExactFloat32VectorIndex } from './vectors.ts';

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

export function createStoreSearchReaders(
  db: SqliteDatabase,
  limits: Limits,
  vectors: ExactFloat32VectorIndex,
) {
  return {
    async searchFts(scope: ReadScope, query: StoreFtsQuery): Promise<StoreFtsResult> {
      assertMintedReadScope(scope);
      const parts = buildSearchMatchParts(query.query, query.filter, 'i');
      if (!parts.ftsExpr) return { hits: [] };
      const sort = query.sort ?? 'relevance';
      const limit = Math.max(1, Math.min(query.limit, limits.SEARCH_FTS_CANDIDATES));
      const b = parts.filterSql;
      const sqlMax = sqlMaxLevelForScope(scope);
      const inC = [
        'chunks_fts MATCH ?',
        'cel.is_live = 1',
        'cel.effective_tier != ?',
        ...b.clauses,
      ];
      const inP: SqlParam[] = [sqlMax, sqlMax, parts.ftsExpr, LEVEL_SECRET, ...b.params];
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
               i.conversation_id,
               CASE WHEN cel.effective_tier <= ? THEN c.heading ELSE NULL END AS heading,
               cel.effective_tier AS tier,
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
      const hits: StoreFtsHit[] = slice.map((r) => {
        const tier = Number(r.tier) as Level;
        const withheld = isContentWithheld(scope, tier, {
          id: String(r.item_id),
          conversation_id: r.conversation_id == null ? null : String(r.conversation_id),
        });
        return {
          item_id: String(r.item_id),
          chunk_id: String(r.chunk_id),
          rank: -Number(r.bm25_score),
          start_char: Number(r.start_char),
          end_char: Number(r.end_char),
          heading: withheld || r.heading === null ? null : String(r.heading),
          tier,
          content_withheld: withheld,
          snippet: withheld || r.snippet === null ? null : String(r.snippet),
        };
      });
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
      const activeVersion =
        db
          .prepare('SELECT index_version FROM embed_active_version WHERE id = 1', 'embed_ver_get')
          .get<{ index_version: string | null }>()?.index_version ?? null;
      if (activeVersion === null) return { hits: [] };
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
        index_version: activeVersion,
      });
      if (ranked.length === 0) return { hits: [] };

      const chunkIds = ranked.map((h) => h.chunk_id);
      const sqlMax = sqlMaxLevelForScope(scope);
      const levelRows = db
        .prepare(
          `SELECT cel.chunk_id, cel.is_live, cel.effective_tier, i.id AS item_id, i.conversation_id,
             c.start_char, c.end_char,
             CASE WHEN cel.effective_tier <= ? THEN c.heading ELSE NULL END AS heading,
             CASE WHEN cel.effective_tier <= ? THEN c.text ELSE NULL END AS snippet
           FROM chunk_effective_levels cel
           JOIN chunks c ON c.id = cel.chunk_id
           JOIN items i ON i.id = cel.item_id
           WHERE cel.chunk_id IN (${placeholders(chunkIds.length)})`,
          'read_vec_levels',
        )
        .all<{
          chunk_id: string;
          is_live: number;
          effective_tier: number;
          item_id: string;
          conversation_id: string | null;
          start_char: number;
          end_char: number;
          heading: string | null;
          snippet: string | null;
        }>(sqlMax, sqlMax, ...chunkIds);
      const levelByChunk = new Map(levelRows.map((r) => [r.chunk_id, r]));

      const hits: StoreVectorHit[] = [];
      for (const hit of ranked) {
        const meta = levelByChunk.get(hit.chunk_id);
        if (!meta || meta.is_live !== 1 || Number(meta.effective_tier) === LEVEL_SECRET) continue;
        const tier = Number(meta.effective_tier) as Level;
        const withheld = isContentWithheld(scope, tier, {
          id: meta.item_id,
          conversation_id: meta.conversation_id,
        });
        hits.push({
          item_id: hit.item_id,
          chunk_id: hit.chunk_id,
          score: hit.score,
          start_char: Number(meta.start_char),
          end_char: Number(meta.end_char),
          heading: withheld || meta.heading === null ? null : String(meta.heading),
          tier,
          content_withheld: withheld,
          snippet: withheld || meta.snippet === null ? null : String(meta.snippet),
        });
      }
      return { hits };
    },

    async searchTitles(scope: ReadScope, query: StoreTitleQuery): Promise<StoreTitleResult> {
      assertMintedReadScope(scope);
      if (query.limit <= 0) return { hits: [] };
      const parts = buildSearchMatchParts(query.query, query.filter, 'i');
      if (!parts.titleOrFolderSql || !parts.titleSql) return { hits: [] };
      const bounded = Math.min(query.limit, limits.SEARCH_FTS_CANDIDATES);
      const clauses = [
        "i.status = 'live'",
        'i.tier != ?',
        parts.titleOrFolderSql,
        ...parts.filterSql.clauses,
      ];
      const rows = db
        .prepare(
          `SELECT i.id AS item_id,
             CASE WHEN ${parts.titleSql} THEN 2 ELSE 1 END AS rank
           FROM items i
           WHERE ${clauses.join(' AND ')}
           ORDER BY rank DESC, COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
           LIMIT ?`,
          'read_search_titles',
        )
        .all<{ item_id: string; rank: number }>(
          ...parts.titleParams,
          LEVEL_SECRET,
          ...parts.titleOrFolderParams,
          ...parts.filterSql.params,
          bounded,
        );
      const hits: StoreTitleHit[] = rows.map((r) => ({
        item_id: r.item_id,
        rank: Number(r.rank),
      }));
      return { hits };
    },

    async countSearchMatches(
      scope: ReadScope,
      query: StoreSearchCountQuery,
    ): Promise<StoreSearchCount> {
      assertMintedReadScope(scope);
      const parts = buildSearchMatchParts(query.query, query.filter, 'i');
      const empty: StoreSearchCount = {
        total_matching: 0,
        facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
      };
      const matchBranches: string[] = [];
      const matchParams: SqlParam[] = [];
      if (parts.ftsExpr) {
        matchBranches.push(
          `i.id IN (
             SELECT c.item_id FROM chunks_fts
             JOIN chunks c ON c.rowid = chunks_fts.rowid
             JOIN chunk_effective_levels cel ON cel.chunk_id = c.id
             WHERE chunks_fts MATCH ? AND cel.is_live = 1 AND cel.effective_tier != ?
           )`,
        );
        matchParams.push(parts.ftsExpr, LEVEL_SECRET);
      }
      if (parts.titleOrFolderSql) {
        matchBranches.push(parts.titleOrFolderSql);
        matchParams.push(...parts.titleOrFolderParams);
      }
      if (matchBranches.length === 0) return empty;

      const whereClauses = [
        "i.status = 'live'",
        'i.tier != ?',
        `(${matchBranches.join(' OR ')})`,
        ...parts.filterSql.clauses,
      ];
      const cte =
        'WITH matched AS (' +
        'SELECT i.id, i.source, i.sender_identity_id, COALESCE(i.authored_at, i.saved_at) AS ts ' +
        `FROM items i WHERE ${whereClauses.join(' AND ')})`;
      const cteParams: SqlParam[] = [LEVEL_SECRET, ...matchParams, ...parts.filterSql.params];
      const cap = limits.TOTAL_MATCHING_CAP;
      const facetLimit = limits.LIST_MAX_LIMIT;
      const fmtBuckets = (
        rows: readonly { key: string; label: string; cnt: number }[],
      ): SearchFacetBucket[] =>
        rows.map((r) => ({
          key: r.key,
          label: r.label,
          count: formatTotalMatching(Number(r.cnt), cap),
        }));

      const totalRow = db
        .prepare(`${cte} SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM matched LIMIT ?)`, 'cnt_srch_t')
        .get<{ cnt: number }>(...cteParams, cap + 1);
      const bySource = db
        .prepare(
          `${cte} SELECT source AS key, source AS label, COUNT(*) AS cnt FROM matched GROUP BY source ORDER BY cnt DESC, key ASC LIMIT ?`,
          'cnt_srch_src',
        )
        .all<{ key: string; label: string; cnt: number }>(...cteParams, facetLimit);
      const byYear = db
        .prepare(
          `${cte} SELECT strftime('%Y', ts / ?, 'unixepoch') AS key, strftime('%Y', ts / ?, 'unixepoch') AS label, COUNT(*) AS cnt FROM matched GROUP BY key ORDER BY cnt DESC, key DESC LIMIT ?`,
          'cnt_srch_yr',
        )
        .all<{ key: string; label: string; cnt: number }>(
          ...cteParams,
          MS_PER_SECOND,
          MS_PER_SECOND,
          facetLimit,
        );
      const byPerson = db
        .prepare(
          `${cte}, mp AS (
             SELECT m.id AS item_id, ip.person_id FROM matched m JOIN item_people ip ON ip.item_id = m.id
             UNION
             SELECT m.id AS item_id, idn.person_id FROM matched m JOIN identities idn ON idn.id = m.sender_identity_id
           )
           SELECT p.id AS key, p.display_name AS label, COUNT(*) AS cnt
           FROM mp JOIN people p ON p.id = mp.person_id
           GROUP BY p.id, p.display_name ORDER BY cnt DESC, key ASC LIMIT ?`,
          'cnt_srch_per',
        )
        .all<{ key: string; label: string; cnt: number }>(...cteParams, facetLimit);
      const byFolder = db
        .prepare(
          `${cte} SELECT f.id AS key, f.name AS label, COUNT(DISTINCT m.id) AS cnt
           FROM matched m
           JOIN item_folders ifd ON ifd.item_id = m.id
           JOIN folders f ON f.id = ifd.folder_id
           GROUP BY f.id, f.name ORDER BY cnt DESC, key ASC LIMIT ?`,
          'cnt_srch_fld',
        )
        .all<{ key: string; label: string; cnt: number }>(...cteParams, facetLimit);

      return {
        total_matching: formatTotalMatching(Number(totalRow?.cnt ?? 0), cap),
        facets: {
          by_source: fmtBuckets(bySource),
          by_year: fmtBuckets(byYear),
          by_person: fmtBuckets(byPerson),
          by_folder: fmtBuckets(byFolder),
        },
      };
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
          `SELECT e.src_id, e.dst_id, e.kind,
             src.tier AS src_tier, src.conversation_id AS src_conversation_id,
             dst.tier AS dst_tier, dst.conversation_id AS dst_conversation_id,
             MAX(src.tier, dst.tier) AS effective_tier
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
          src_tier: number;
          src_conversation_id: string | null;
          dst_tier: number;
          dst_conversation_id: string | null;
          effective_tier: number;
        }>(...itemIds, ...itemIds, LEVEL_SECRET, LEVEL_SECRET)
        .map((r) => ({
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
        }));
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
