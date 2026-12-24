// Scoped SQL read operations (Plan 3.1, 3.2, 5.1, R7, R10, R15, freeze review D & L,
// Amendments 4, 9 & 24). Every reader asserts a runtime-minted ReadScope and applies the
// single withholding predicate (`isContentWithheld`) using level read in the same statement.

import type {
  ItemLevelReason,
  ItemOriginal,
  ScopedItem,
  ScopedItemOriginal,
  StoreChunkWindow,
  StoreListConversationsQuery,
  StoreListConversationsResult,
  StoreListFoldersQuery,
  StoreListFoldersResult,
  StoreListItemsQuery,
  StoreListItemsResult,
  StoreListParticipantsQuery,
  StoreListParticipantsResult,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  assertMintedReadScope,
  type Chunk,
  type ConversationCard,
  type ConversationParticipant,
  type CountBucket,
  type FolderCard,
  type ItemFilter,
  type Level,
  type ListGroupBy,
  type ParticipantRole,
  type ParticipantSource,
  type ListSort,
  type ReadScope,
} from '../types.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import {
  buildItemFilterSql,
  conversationQueryPredicate,
  folderMatchPredicate,
  hasItemLevelFilter,
  placeholders,
  pushInFilter,
} from './filters.ts';
import {
  MS_PER_SECOND,
  assertWithinLimit,
  decodeCursor,
  encodeCursor,
  formatTotalMatching,
  isContentWithheld,
  mapChunk,
  mapScopedItem,
  parseProtectedMembers,
  sqlMaxLevelForScope,
  type VerifiedReadAccess,
} from './helpers.ts';
import { isFallbackConversationTitle } from './conversations.ts';
import { createStoreSearchReaders, createStoreSearchReadersWithAccess } from './reads-search.ts';
import { explainItemLevelSql } from './rule-resolver.ts';

function scopedItemSelect(metaOnly: boolean): string {
  return (
    'SELECT i.id, i.account_id, i.source, i.part, i.external_id, i.parent_item_id, ' +
    'i.conversation_id, i.media_kind, i.message_kind, i.title, i.sender_identity_id, ' +
    'i.is_from_me, i.forwarded_from, i.quoted_author, i.canonical_url, ' +
    (metaOnly
      ? 'NULL AS body_text, '
      : 'CASE WHEN i.tier <= ? THEN i.body_text ELSE NULL END AS body_text, ') +
    'i.body_chars, i.body_hash, i.authored_at, i.saved_at, i.saved_at_estimated, i.updated_at, ' +
    'i.status, i.superseded_by, i.deleted_at, i.tier, i.tier_source, i.tier_model, ' +
    'i.judge_version, i.judged_hash, i.judged_at, i.screened_hash, i.extract_status, ' +
    'i.extract_partial, i.extract_model, i.extract_error, i.metadata_json, ' +
    'c.title AS conversation_title, sid.person_id AS sender_person_id, ' +
    'sid.display_name AS sender_identity_name, sid.name_source AS sender_name_source, ' +
    'sid.value_norm AS sender_value_norm, sp.display_name AS sender_person_name, ' +
    '(SELECT json_group_array(f.name ORDER BY f.name ASC) FROM item_folders ifd ' +
    'JOIN folders f ON f.id = ifd.folder_id WHERE ifd.item_id = i.id) AS _folder_names_json ' +
    'FROM items i ' +
    'LEFT JOIN conversations c ON c.id = i.conversation_id ' +
    'LEFT JOIN identities sid ON sid.id = i.sender_identity_id ' +
    'LEFT JOIN people sp ON sp.id = sid.person_id'
  );
}

const SCOPED_ITEM_SELECT_FULL = scopedItemSelect(false);
const SCOPED_ITEM_SELECT_META = scopedItemSelect(true);

function scopedSelect(scope: VerifiedReadAccess): {
  readonly sql: string;
  readonly head: readonly SqlParam[];
  readonly suffix: '' | '_meta';
} {
  return scope.metadataOnly
    ? { sql: SCOPED_ITEM_SELECT_META, head: [], suffix: '_meta' }
    : { sql: SCOPED_ITEM_SELECT_FULL, head: [sqlMaxLevelForScope(scope)], suffix: '' };
}

function slicePage<T>(
  rows: readonly T[],
  limit: number,
): { readonly items: T[]; readonly last?: T } {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : [...rows];
  return { items, last: hasMore ? items[items.length - 1] : undefined };
}

function countCapped(
  db: SqliteDatabase,
  limits: Limits,
  subquerySql: string,
  stmtName: string,
  params: readonly SqlParam[],
): number {
  return Number(
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM (${subquerySql} LIMIT ?)`, stmtName)
      .get<{ cnt: number }>(...params, limits.TOTAL_MATCHING_CAP + 1)?.cnt ?? 0,
  );
}

function hydrate(
  db: SqliteDatabase,
  rows: readonly Record<string, unknown>[],
  scope: VerifiedReadAccess,
  limits: Limits,
): ScopedItem[] {
  if (!rows.length) return [];
  const textlessIds = rows.filter((r) => Number(r.body_chars ?? 0) === 0).map((r) => String(r.id));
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
         SELECT DISTINCT item_id FROM anc WHERE sync_mode IN ('names_only', 'skip')`,
        'read_names_only',
      )
      .all<{ item_id: string }>(textlessIds.length, ...textlessIds, limits.LIST_MAX_LIMIT);
    for (const r of modeRows) namesOnlySet.add(r.item_id);
  }
  return rows.map((r) => mapScopedItem(r, namesOnlySet.has(String(r.id)), scope));
}

function createStoreReadersCore<S extends VerifiedReadAccess>(
  db: SqliteDatabase,
  limits: Limits,
  verifyScope: (scope: S) => void,
) {
  return {
    async getItem(scope: S, itemId: string): Promise<ScopedItem | null> {
      verifyScope(scope);
      const s = scopedSelect(scope);
      const row = db
        .prepare(
          `${s.sql} WHERE i.id = ? AND i.status = 'live' AND i.tier != ?`,
          `read_get_item${s.suffix}`,
        )
        .get<Record<string, unknown>>(...s.head, itemId, LEVEL_SECRET);
      return row ? (hydrate(db, [row], scope, limits)[0] ?? null) : null;
    },

    async getItemOriginal(scope: S, itemId: string): Promise<ScopedItemOriginal | null> {
      verifyScope(scope);
      const s = scopedSelect(scope);
      const row = db
        .prepare(
          `${s.sql} WHERE i.id = ? AND i.status = 'live' AND i.tier != ?`,
          `read_get_item${s.suffix}`,
        )
        .get<Record<string, unknown>>(...s.head, itemId, LEVEL_SECRET);
      if (!row) return null;
      const item = hydrate(db, [row], scope, limits)[0];
      if (!item) return null;
      if (item.content_withheld) {
        return { item, original: null, parent_external_id: null };
      }
      const extra = db
        .prepare(
          `SELECT i.original,
             (SELECT p.external_id FROM items p WHERE p.id = i.parent_item_id AND p.status = 'live' AND p.tier != ?) AS parent_external_id
           FROM items i WHERE i.id = ? AND i.status = 'live' AND i.tier != ?`,
          'read_get_item_orig',
        )
        .get<{ original: string | null; parent_external_id: string | null }>(
          LEVEL_SECRET,
          itemId,
          LEVEL_SECRET,
        );
      let original: ItemOriginal | null = null;
      if (extra?.original) {
        try {
          original = JSON.parse(extra.original) as ItemOriginal;
        } catch {
          original = null;
        }
      }
      return {
        item,
        original,
        parent_external_id: extra?.parent_external_id ?? null,
      };
    },

    async explainItemLevel(scope: S, itemId: string): Promise<ItemLevelReason | null> {
      verifyScope(scope);
      return explainItemLevelSql(db, itemId);
    },

    async getItems(scope: S, itemIds: readonly string[]): Promise<readonly ScopedItem[]> {
      verifyScope(scope);
      assertWithinLimit(itemIds.length, 'TOTAL_MATCHING_CAP', limits);
      if (!itemIds.length) return [];
      const s = scopedSelect(scope);
      const rows = db
        .prepare(
          `${s.sql} WHERE i.id IN (${placeholders(itemIds.length)}) AND i.status = 'live' AND i.tier != ?`,
          `read_get_items${s.suffix}`,
        )
        .all<Record<string, unknown>>(itemIds.length, ...s.head, ...itemIds, LEVEL_SECRET);
      const byId = new Map(hydrate(db, rows, scope, limits).map((it) => [it.id, it]));
      return itemIds.map((id) => byId.get(id)).filter((x): x is ScopedItem => x !== undefined);
    },

    async listItems(scope: S, query: StoreListItemsQuery): Promise<StoreListItemsResult> {
      verifyScope(scope);
      assertWithinLimit(query.limit, 'LIST_MAX_LIMIT', limits, true);
      const sort: ListSort = query.sort ?? 'newest_saved';
      const limit = Math.max(1, query.limit);
      const built = buildItemFilterSql(query.filter, 'i');
      const base = ["i.status = 'live'", 'i.tier != ?', ...built.clauses];
      const baseP: SqlParam[] = [LEVEL_SECRET, ...built.params];
      const authoredSort = sort !== 'newest_saved';
      const sortExpr = authoredSort ? 'COALESCE(i.authored_at, i.saved_at)' : 'i.saved_at';
      const asc = sort === 'oldest_authored';
      const dir = asc ? 'ASC' : 'DESC';
      const op = asc ? '>' : '<';
      const orderBy = authoredSort
        ? `(i.authored_at IS NULL) ASC, ${sortExpr} ${dir}, i.id ${dir}`
        : `${sortExpr} ${dir}, i.id ${dir}`;
      const s = scopedSelect(scope);
      const pageC = [...base];
      const pageP: SqlParam[] = [...s.head, ...baseP];
      if (query.cursor) {
        const cur = decodeCursor<{ s?: string; n?: number; k?: number; id?: string }>(query.cursor);
        if (cur.s !== sort || typeof cur.k !== 'number' || typeof cur.id !== 'string') {
          throw new Error('Invalid listItems cursor');
        }
        if (authoredSort) {
          const curNull = cur.n === 1 ? 1 : 0;
          pageC.push(
            `((i.authored_at IS NULL) > ? OR ((i.authored_at IS NULL) = ? AND (${sortExpr} ${op} ? OR (${sortExpr} = ? AND i.id ${op} ?))))`,
          );
          pageP.push(curNull, curNull, cur.k, cur.k, cur.id);
        } else {
          pageC.push(`(${sortExpr} ${op} ? OR (${sortExpr} = ? AND i.id ${op} ?))`);
          pageP.push(cur.k, cur.k, cur.id);
        }
      }
      const rows = db
        .prepare(
          `${s.sql} WHERE ${pageC.join(' AND ')} ORDER BY ${orderBy} LIMIT ?`,
          `read_list_items${s.suffix}`,
        )
        .all<Record<string, unknown>>(limit + 1, ...pageP, limit + 1);
      // If page 1 returned all matching rows (<= limit), skip the separate capped count scan.
      const cnt =
        !query.cursor && rows.length <= limit
          ? rows.length
          : countCapped(
              db,
              limits,
              `SELECT 1 FROM items i WHERE ${base.join(' AND ')}`,
              'read_list_cnt',
              baseP,
            );
      const page = slicePage(rows, limit);
      const items = hydrate(db, page.items, scope, limits);
      const last = page.last ? items[items.length - 1] : undefined;
      return {
        items,
        total_matching: formatTotalMatching(cnt, limits.TOTAL_MATCHING_CAP),
        next_cursor: last
          ? encodeCursor({
              s: sort,
              ...(authoredSort ? { n: last.authored_at === null ? 1 : 0 } : {}),
              k: authoredSort ? (last.authored_at ?? last.saved_at) : last.saved_at,
              id: last.id,
            })
          : null,
        omitted_secure_count: items.reduce(
          (n, it) => n + (it.tier > LEVEL_PRIVATE && it.content_withheld ? 1 : 0),
          0,
        ),
      };
    },

    async listConversations(
      scope: S,
      query: StoreListConversationsQuery,
    ): Promise<StoreListConversationsResult> {
      verifyScope(scope);
      assertWithinLimit(query.limit, 'LIST_MAX_LIMIT', limits, true);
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
      if (query.filter?.conversation_query !== undefined) {
        const pred = conversationQueryPredicate(query.filter.conversation_query, 'c');
        if (pred) {
          baseC.push(pred.clause);
          baseP.push(...pred.params);
        }
      }
      const baseWhere = baseC.length > 0 ? `WHERE ${baseC.join(' AND ')}` : '';
      const cnt = countCapped(
        db,
        limits,
        `SELECT 1 FROM conversations c JOIN accounts a ON a.id = c.account_id ${baseWhere}`,
        'read_list_convs_cnt',
        baseP,
      );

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
      const bounded = Math.max(1, query.limit);
      const pageWhere = pageC.length > 0 ? `WHERE ${pageC.join(' AND ')}` : '';
      type RawConvRow = ConversationCard & {
        readonly metadata_json: string;
        readonly is_secret_conv: number;
      };
      const rows = db
        .prepare(
          `SELECT c.id AS conversation_id, c.account_id, a.source, c.kind, c.title,
             c.parent_conversation_id, c.last_item_at, c.metadata_json,
             (SELECT COUNT(*) FROM items i WHERE i.conversation_id = c.id AND i.status = 'live' AND i.tier != ?) AS item_count,
             (SELECT COUNT(*) FROM conversation_participants cp
              WHERE cp.conversation_id = c.id
                AND NOT EXISTS (
                  SELECT 1 FROM owner_rules r
                  WHERE r.rule_kind = 'tier' AND r.tier = ?
                    AND r.target_kind = 'person' AND r.target_id = cp.person_id
                )) AS participant_count,
             EXISTS (
               SELECT 1 FROM owner_rules r
               WHERE r.rule_kind = 'tier' AND r.tier = ?
                 AND ((r.target_kind = 'conversation' AND r.target_id = c.id)
                   OR (r.target_kind = 'account' AND r.target_id = c.account_id)
                   OR (r.target_kind = 'source' AND r.target_id = a.source))
             ) AS is_secret_conv
           FROM conversations c JOIN accounts a ON a.id = c.account_id
           ${pageWhere}
           ORDER BY COALESCE(c.last_item_at, 0) DESC, c.id ASC LIMIT ?`,
          'read_list_convs',
        )
        .all<RawConvRow>(
          bounded + 1,
          LEVEL_SECRET,
          LEVEL_SECRET,
          LEVEL_SECRET,
          ...pageP,
          bounded + 1,
        );
      const page = slicePage(rows, bounded);
      const wantParticipants =
        query.include_participants === true || query.filter?.conversation_id !== undefined;
      const participantsByConv = new Map<string, ConversationParticipant[]>();
      if (wantParticipants && page.items.length > 0) {
        const eligibleIds = page.items
          .filter((r) => Number(r.is_secret_conv) === 0)
          .map((r) => r.conversation_id);
        if (eligibleIds.length > 0) {
          const placeholders = eligibleIds.map(() => '?').join(',');
          const inlineCap = Math.min(50, limits.LIST_MAX_LIMIT); // number-ok: keeps inline roster compact; page larger groups via kind="participants"
          const maxRows = Math.max(1, eligibleIds.length * inlineCap);
          type PartRow = {
            readonly conversation_id: string;
            readonly person_id: string;
            readonly display_name: string;
            readonly is_owner: number;
            readonly role: ParticipantRole;
            readonly source: ParticipantSource;
            readonly joined_at: number | null;
          };
          const partRows = db
            .prepare(
              `SELECT cp.conversation_id, cp.person_id, p.display_name, p.is_owner, cp.role, cp.source, cp.joined_at
               FROM conversation_participants cp
               JOIN people p ON p.id = cp.person_id
               WHERE cp.conversation_id IN (${placeholders})
                 AND NOT EXISTS (
                   SELECT 1 FROM owner_rules r
                   WHERE r.rule_kind = 'tier' AND r.tier = ?
                     AND r.target_kind = 'person' AND r.target_id = cp.person_id
                 )
               ORDER BY cp.conversation_id ASC,
                        CASE cp.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END ASC,
                        LOWER(p.display_name) ASC,
                        cp.person_id ASC
               LIMIT ?`,
              'read_list_conv_parts',
            )
            .all<PartRow>(maxRows, ...eligibleIds, LEVEL_SECRET, maxRows);
          for (const pr of partRows) {
            let arr = participantsByConv.get(pr.conversation_id);
            if (!arr) {
              arr = [];
              participantsByConv.set(pr.conversation_id, arr);
            }
            if (arr.length < inlineCap) {
              arr.push({
                person_id: pr.person_id,
                display_name: pr.display_name,
                is_owner: Number(pr.is_owner) === 1,
                role: pr.role,
                source: pr.source,
                ...(pr.joined_at !== null ? { joined_at: pr.joined_at } : {}),
              });
            }
          }
        }
      }
      const fallbackDmIds = page.items
        .filter(
          (r) =>
            Number(r.is_secret_conv) === 0 &&
            r.kind === 'dm' &&
            isFallbackConversationTitle(r.title),
        )
        .map((r) => r.conversation_id);
      const dmFallbackTitles = new Map<string, string>();
      if (fallbackDmIds.length > 0) {
        const ph = fallbackDmIds.map(() => '?').join(',');
        const maxRows = Math.max(1, fallbackDmIds.length * 4);
        const dmPartRows = db
          .prepare(
            `SELECT cp.conversation_id, p.display_name
             FROM conversation_participants cp
             JOIN people p ON p.id = cp.person_id
             WHERE cp.conversation_id IN (${ph})
               AND p.is_owner = 0
               AND NOT EXISTS (
                 SELECT 1 FROM owner_rules r
                 WHERE r.rule_kind = 'tier' AND r.tier = ?
                   AND r.target_kind = 'person' AND r.target_id = cp.person_id
               )
             ORDER BY cp.conversation_id ASC, LOWER(p.display_name) ASC, cp.person_id ASC
             LIMIT ?`,
            'read_list_conv_dm_fallback_titles',
          )
          .all<{ readonly conversation_id: string; readonly display_name: string }>(
            maxRows,
            ...fallbackDmIds,
            LEVEL_SECRET,
            maxRows,
          );
        for (const row of dmPartRows) {
          if (dmFallbackTitles.has(row.conversation_id)) continue;
          const clean = row.display_name.trim();
          if (!isFallbackConversationTitle(clean)) {
            dmFallbackTitles.set(row.conversation_id, clean);
          }
        }
      }
      const conversations: ConversationCard[] = page.items.map((r) => {
        const isSecret = Number(r.is_secret_conv) === 1;
        let rosterComplete: boolean | undefined;
        let rosterSyncedAt: number | null | undefined;
        if (!isSecret && r.metadata_json && r.metadata_json !== '{}') {
          try {
            const parsed = JSON.parse(r.metadata_json) as Record<string, unknown>;
            if (typeof parsed['roster_complete'] === 'boolean') {
              rosterComplete = parsed['roster_complete'];
            }
            if (typeof parsed['roster_synced_at'] === 'number') {
              rosterSyncedAt = parsed['roster_synced_at'];
            } else if (parsed['roster_synced_at'] === null) {
              rosterSyncedAt = null;
            }
          } catch {
            // ignore malformed metadata_json
          }
        }
        const participantCount = isSecret ? 0 : Number(r.participant_count ?? 0);
        const inlineParts =
          wantParticipants && !isSecret
            ? (participantsByConv.get(r.conversation_id) ?? [])
            : undefined;
        const card: ConversationCard = {
          conversation_id: r.conversation_id,
          account_id: r.account_id,
          source: r.source,
          kind: r.kind,
          title: dmFallbackTitles.get(r.conversation_id) ?? r.title,
          parent_conversation_id: r.parent_conversation_id,
          last_item_at: r.last_item_at,
          item_count: r.item_count,
          ...(participantCount > 0 || rosterComplete !== undefined
            ? { participant_count: participantCount }
            : {}),
          ...(rosterComplete !== undefined ? { roster_complete: rosterComplete } : {}),
          ...(rosterSyncedAt !== undefined ? { roster_synced_at: rosterSyncedAt } : {}),
          ...(inlineParts !== undefined ? { participants: inlineParts } : {}),
          ...(inlineParts !== undefined && participantCount > inlineParts.length
            ? { participants_truncated: true }
            : {}),
        };
        return card;
      });
      return {
        conversations,
        total_matching: formatTotalMatching(cnt, limits.TOTAL_MATCHING_CAP),
        next_cursor: page.last
          ? encodeCursor({ t: page.last.last_item_at ?? 0, id: page.last.conversation_id })
          : null,
      };
    },

    async listParticipants(
      scope: S,
      query: StoreListParticipantsQuery,
    ): Promise<StoreListParticipantsResult> {
      verifyScope(scope);
      assertWithinLimit(query.limit, 'LIST_MAX_LIMIT', limits, true);
      const f = query.filter;
      const convC: string[] = [];
      const convP: SqlParam[] = [];
      pushInFilter(convC, convP, 'a.source', f?.source);
      if (f?.account_id !== undefined) {
        convC.push('c.account_id = ?');
        convP.push(f.account_id);
      }
      if (f?.conversation_id !== undefined) {
        convC.push('c.id = ?');
        convP.push(f.conversation_id);
      }
      if (f?.conversation_query !== undefined) {
        const pred = conversationQueryPredicate(f.conversation_query, 'c');
        if (pred) {
          convC.push(pred.clause);
          convP.push(...pred.params);
        }
      }
      convC.push(
        `NOT EXISTS (
          SELECT 1 FROM owner_rules r
          WHERE r.rule_kind = 'tier' AND r.tier = ?
            AND ((r.target_kind = 'conversation' AND r.target_id = c.id)
              OR (r.target_kind = 'account' AND r.target_id = c.account_id)
              OR (r.target_kind = 'source' AND r.target_id = a.source))
        )`,
      );
      convP.push(LEVEL_SECRET);
      const convWhere = `WHERE ${convC.join(' AND ')}`;
      const baseJoin = `FROM conversation_participants cp
        JOIN conversations c ON c.id = cp.conversation_id
        JOIN accounts a ON a.id = c.account_id
        JOIN people p ON p.id = cp.person_id
        ${convWhere}
          AND NOT EXISTS (
            SELECT 1 FROM owner_rules r
            WHERE r.rule_kind = 'tier' AND r.tier = ?
              AND r.target_kind = 'person' AND r.target_id = cp.person_id
          )`;
      const baseParams: SqlParam[] = [...convP, LEVEL_SECRET];
      const cnt = countCapped(
        db,
        limits,
        `SELECT 1 ${baseJoin}`,
        'read_list_parts_cnt',
        baseParams,
      );

      let offset = 0;
      if (query.cursor) {
        const cur = decodeCursor<{ o?: number }>(query.cursor);
        if (typeof cur.o !== 'number' || !Number.isInteger(cur.o) || cur.o < 0) {
          throw new Error('Invalid participants cursor');
        }
        offset = cur.o;
      }
      const bounded = Math.max(1, query.limit);
      type PartRow = {
        readonly person_id: string;
        readonly display_name: string;
        readonly is_owner: number;
        readonly role: ParticipantRole;
        readonly source: ParticipantSource;
        readonly joined_at: number | null;
      };
      const rows = db
        .prepare(
          `SELECT cp.person_id, p.display_name, p.is_owner, cp.role, cp.source, cp.joined_at
           ${baseJoin}
           ORDER BY CASE cp.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END ASC,
                    LOWER(p.display_name) ASC,
                    cp.person_id ASC
           LIMIT ? OFFSET ?`,
          'read_list_parts_page',
        )
        .all<PartRow>(bounded + 1, ...baseParams, bounded + 1, offset);
      const page = slicePage(rows, bounded);
      let rosterComplete: boolean | undefined;
      let rosterSyncedAt: number | null | undefined;
      if (f?.conversation_id !== undefined) {
        const metaRow = db
          .prepare(
            `SELECT c.metadata_json FROM conversations c JOIN accounts a ON a.id = c.account_id ${convWhere} LIMIT 1`,
            'read_list_parts_meta',
          )
          .get<{ metadata_json: string }>(...convP);
        if (metaRow?.metadata_json && metaRow.metadata_json !== '{}') {
          try {
            const parsed = JSON.parse(metaRow.metadata_json) as Record<string, unknown>;
            if (typeof parsed['roster_complete'] === 'boolean') {
              rosterComplete = parsed['roster_complete'];
            }
            if (typeof parsed['roster_synced_at'] === 'number') {
              rosterSyncedAt = parsed['roster_synced_at'];
            } else if (parsed['roster_synced_at'] === null) {
              rosterSyncedAt = null;
            }
          } catch {
            // ignore
          }
        }
      }
      return {
        participants: page.items.map((pr) => ({
          person_id: pr.person_id,
          display_name: pr.display_name,
          is_owner: Number(pr.is_owner) === 1,
          role: pr.role,
          source: pr.source,
          ...(pr.joined_at !== null ? { joined_at: pr.joined_at } : {}),
        })),
        ...(rosterComplete !== undefined ? { roster_complete: rosterComplete } : {}),
        ...(rosterSyncedAt !== undefined ? { roster_synced_at: rosterSyncedAt } : {}),
        total_matching: formatTotalMatching(cnt, limits.TOTAL_MATCHING_CAP),
        next_cursor: page.last ? encodeCursor({ o: offset + page.items.length }) : null,
      };
    },

    async listFolders(scope: S, query: StoreListFoldersQuery): Promise<StoreListFoldersResult> {
      verifyScope(scope);
      assertWithinLimit(query.limit, 'LIST_MAX_LIMIT', limits, true);
      const f = query.filter;
      const baseC: string[] = [];
      const baseP: SqlParam[] = [];
      pushInFilter(baseC, baseP, 'a.source', f?.source);
      if (f?.account_id !== undefined) {
        baseC.push('fld.account_id = ?');
        baseP.push(f.account_id);
      }
      if (f?.folder !== undefined) {
        const pred = folderMatchPredicate(f.folder, 'fld');
        baseC.push(pred.clause);
        baseP.push(...pred.params);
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
      const bounded = Math.max(1, query.limit);
      type FolderCardRow = FolderCard & { readonly _sort_name: string };
      const fldCols =
        'fld.id AS folder_id, fld.account_id, a.source, fld.grouping_kind, fld.name, ' +
        'fld.path, fld.parent_folder_id, fld.sync_mode, LOWER(fld.name) AS _sort_name';
      let cnt: number;
      let rows: FolderCardRow[];
      if (hasItemLevelFilter(f)) {
        const ib = buildItemFilterSql(f, 'i');
        const joinSql =
          'FROM folders fld JOIN accounts a ON a.id = fld.account_id ' +
          'JOIN item_folders ifd ON ifd.folder_id = fld.id JOIN items i ON i.id = ifd.item_id';
        const baseW = ["i.status = 'live'", 'i.tier != ?', ...ib.clauses, ...baseC].join(' AND ');
        cnt = countCapped(
          db,
          limits,
          `SELECT 1 ${joinSql} WHERE ${baseW} GROUP BY fld.id`,
          'read_list_folders_filtered_cnt',
          [LEVEL_SECRET, ...ib.params, ...baseP],
        );
        const pageW = ["i.status = 'live'", 'i.tier != ?', ...ib.clauses, ...pageC].join(' AND ');
        rows = db
          .prepare(
            `SELECT ${fldCols}, COUNT(DISTINCT i.id) AS item_count ${joinSql}
             WHERE ${pageW} GROUP BY fld.id ORDER BY LOWER(fld.name) ASC, fld.id ASC LIMIT ?`,
            'read_list_folders_filtered',
          )
          .all<FolderCardRow>(bounded + 1, LEVEL_SECRET, ...ib.params, ...pageP, bounded + 1);
      } else {
        const baseWhere = baseC.length > 0 ? `WHERE ${baseC.join(' AND ')}` : '';
        cnt = countCapped(
          db,
          limits,
          `SELECT 1 FROM folders fld JOIN accounts a ON a.id = fld.account_id ${baseWhere}`,
          'read_list_folders_cnt',
          baseP,
        );
        const pageWhere = pageC.length > 0 ? `WHERE ${pageC.join(' AND ')}` : '';
        rows = db
          .prepare(
            `SELECT ${fldCols},
               (SELECT COUNT(*) FROM item_folders ifd JOIN items i ON i.id = ifd.item_id
                WHERE ifd.folder_id = fld.id AND i.status = 'live' AND i.tier != ?) AS item_count
             FROM folders fld JOIN accounts a ON a.id = fld.account_id
             ${pageWhere} ORDER BY LOWER(fld.name) ASC, fld.id ASC LIMIT ?`,
            'read_list_folders',
          )
          .all<FolderCardRow>(bounded + 1, LEVEL_SECRET, ...pageP, bounded + 1);
      }
      const page = slicePage(rows, bounded);
      return {
        folders: page.items.map(({ _sort_name: _, ...card }) => card),
        total_matching: formatTotalMatching(cnt, limits.TOTAL_MATCHING_CAP),
        next_cursor: page.last
          ? encodeCursor({ n: page.last._sort_name, id: page.last.folder_id })
          : null,
      };
    },

    async countItems(
      scope: S,
      filter: ItemFilter,
      groupBy?: ListGroupBy,
      options?: { readonly limit?: number; readonly cursor?: string },
    ): Promise<{
      readonly exact_count: number;
      readonly buckets: readonly CountBucket[];
      readonly truncated?: boolean;
      readonly next_cursor?: string | null;
    }> {
      verifyScope(scope);
      const b = buildItemFilterSql(filter, 'i');
      const w = ["i.status = 'live'", 'i.tier != ?', ...b.clauses].join(' AND ');
      const p: SqlParam[] = [LEVEL_SECRET, ...b.params];
      const exactRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM items i WHERE ${w}`, 'read_count')
        .get<{ cnt: number }>(...p);
      const exact_count = Number(exactRow?.cnt ?? 0);
      if (!groupBy) return { exact_count, buckets: [], truncated: false, next_cursor: null };
      const pageLimit =
        options?.limit !== undefined ? Math.max(1, options.limit) : limits.LIST_MAX_LIMIT;
      assertWithinLimit(pageLimit, 'LIST_MAX_LIMIT', limits, true);
      let offset = 0;
      if (options?.cursor) {
        const cur = decodeCursor<{ g?: string; o?: number }>(options.cursor);
        if (
          cur.g !== groupBy ||
          typeof cur.o !== 'number' ||
          !Number.isInteger(cur.o) ||
          cur.o < 0
        ) {
          throw new Error('Invalid countItems cursor');
        }
        offset = cur.o;
      }
      const fetchLimit = pageLimit + 1;
      let rows: CountBucket[];
      if (groupBy === 'year') {
        const sql =
          `SELECT strftime('%Y', COALESCE(i.authored_at, i.saved_at) / ?, 'unixepoch') AS key, ` +
          `strftime('%Y', COALESCE(i.authored_at, i.saved_at) / ?, 'unixepoch') AS label, ` +
          `COUNT(*) AS count FROM items i WHERE ${w} GROUP BY key ORDER BY count DESC, key ASC LIMIT ? OFFSET ?`;
        rows = db
          .prepare(sql, 'read_count_yr')
          .all<CountBucket>(fetchLimit, MS_PER_SECOND, MS_PER_SECOND, ...p, fetchLimit, offset);
      } else {
        const sqlBy: Record<Exclude<ListGroupBy, 'year'>, string> = {
          source: `SELECT i.source AS key, i.source AS label, COUNT(*) AS count FROM items i WHERE ${w} GROUP BY i.source ORDER BY count DESC, key ASC LIMIT ? OFFSET ?`,
          folder: `SELECT f.id AS key, f.name AS label, COUNT(*) AS count FROM items i JOIN item_folders ifd ON ifd.item_id = i.id JOIN folders f ON f.id = ifd.folder_id WHERE ${w} GROUP BY f.id, f.name ORDER BY count DESC, key ASC LIMIT ? OFFSET ?`,
          chat: `SELECT c.id AS key, c.title AS label, COUNT(*) AS count FROM items i JOIN conversations c ON c.id = i.conversation_id WHERE ${w} GROUP BY c.id, c.title ORDER BY count DESC, key ASC LIMIT ? OFFSET ?`,
          person: `SELECT p.id AS key, p.display_name AS label, COUNT(DISTINCT i.id) AS count FROM items i JOIN item_people ip ON ip.item_id = i.id JOIN people p ON p.id = ip.person_id WHERE ${w} GROUP BY p.id, p.display_name ORDER BY count DESC, key ASC LIMIT ? OFFSET ?`,
        };
        rows = db
          .prepare(sqlBy[groupBy], 'read_count_grp')
          .all<CountBucket>(fetchLimit, ...p, fetchLimit, offset);
      }
      const page = slicePage(rows, pageLimit);
      const truncated = Boolean(page.last);
      return {
        exact_count,
        buckets: page.items,
        truncated,
        next_cursor: truncated ? encodeCursor({ g: groupBy, o: offset + page.items.length }) : null,
      };
    },

    async getConversationWindow(
      scope: S,
      conversationId: string,
      limit: number,
      beforeTimestampMs?: number,
    ): Promise<readonly ScopedItem[]> {
      verifyScope(scope);
      assertWithinLimit(limit, 'READ_MAX_WINDOW_MESSAGES', limits, true);
      const bounded = Math.max(1, limit);
      const s = scopedSelect(scope);
      const p: SqlParam[] = [...s.head, conversationId, LEVEL_SECRET];
      let before = '';
      if (beforeTimestampMs !== undefined) {
        p.push(beforeTimestampMs);
        before = 'AND COALESCE(i.authored_at, i.saved_at) < ?';
      }
      const rows = db
        .prepare(
          `SELECT * FROM (${s.sql}
             WHERE i.conversation_id = ? AND i.status = 'live' AND i.tier != ? ${before}
             ORDER BY COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC LIMIT ?) w
           ORDER BY COALESCE(w.authored_at, w.saved_at) ASC, w.id ASC`,
          `read_conv_window${s.suffix}`,
        )
        .all<Record<string, unknown>>(bounded, ...p, bounded);
      return hydrate(db, rows, scope, limits);
    },

    async getChunksForItem(
      scope: S,
      itemId: string,
      window: StoreChunkWindow,
    ): Promise<readonly Chunk[]> {
      verifyScope(scope);
      assertWithinLimit(window.limit, 'LIST_MAX_LIMIT', limits, true);
      if (window.limit <= 0 || scope.metadataOnly) return [];
      const fromChar = window.from_char ?? 0;
      const hasTo = window.to_char !== undefined;
      const params: SqlParam[] = [itemId, LEVEL_SECRET, sqlMaxLevelForScope(scope), fromChar];
      if (hasTo) params.push(window.to_char!);
      const rows = db
        .prepare(
          `SELECT c.id, c.item_id, c.last_item_id, c.chunk_index, c.start_char, c.end_char,
             c.heading, c.text, c.text_hash, c.media_path, c.media_sha256,
             NULL AS embedding, c.embedding_model, c.embedding_dim, c.index_version, c.created_at,
             cel.effective_tier AS _effective_tier,
             cel.protected_members_json AS _protected_members_json
           FROM chunks c
           JOIN chunk_effective_levels cel ON cel.chunk_id = c.id
           WHERE c.item_id = ? AND cel.is_live = 1 AND cel.effective_tier != ?
             AND cel.effective_tier <= ? AND c.end_char > ?${hasTo ? ' AND c.start_char < ?' : ''}
           ORDER BY c.chunk_index ASC
           LIMIT ?`,
          'read_chunks',
        )
        .all<Record<string, unknown>>(window.limit, ...params, window.limit);
      const out: Chunk[] = [];
      for (const row of rows) {
        const { _effective_tier, _protected_members_json, ...chunkRow } = row;
        const withheld = isContentWithheld(
          scope,
          Number(_effective_tier) as Level,
          parseProtectedMembers(_protected_members_json),
        );
        if (!withheld) out.push(mapChunk(chunkRow));
      }
      return out;
    },
  };
}

export function createStoreReaders(db: SqliteDatabase, limits: Limits) {
  return {
    ...createStoreSearchReaders(db, limits),
    ...createStoreReadersCore<ReadScope>(db, limits, assertMintedReadScope),
  };
}

export function createStoreReadersWithAccess(db: SqliteDatabase, limits: Limits) {
  return {
    ...createStoreSearchReadersWithAccess(db, limits),
    ...createStoreReadersCore<VerifiedReadAccess>(db, limits, () => {}),
  };
}
