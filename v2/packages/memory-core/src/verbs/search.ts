// Verb 3: `search` — paging, store-door counts & facets, attachments, 1-hop reply context,
// and snippets (Plan 5.1, R19, R35, R42, Amendments 4, 9, 14 & 26).

import type { ScopedEdge, ScopedItem } from '../contracts/store.ts';
import type { VerbsDeps } from '../contracts/verbs.ts';
import {
  LEVEL_PRIVATE,
  type ReadScope,
  type ReplyContext,
  type SearchFacets,
  type SearchHit,
  type SearchInput,
  type SearchResult,
} from '../types.ts';
import { formatItemExcerpt, itemTimestampMs } from './format.ts';
import { retrieveCandidates } from './retrieve.ts';
import {
  attachFreshness,
  baseItemMeta,
  clampLimit,
  getItemsBounded,
  prepareFilter,
  resolveOmittedReason,
  summarizeWithheldBySource,
} from './shared.ts';

const EMPTY_FACETS: SearchFacets = { by_source: [], by_year: [], by_person: [], by_folder: [] };

function decodeSearchCursor(cursor: string, sort: string): number {
  try {
    const p = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      o?: unknown;
      s?: unknown;
    };
    if (p.s === sort && typeof p.o === 'number' && Number.isInteger(p.o) && p.o >= 0) return p.o;
  } catch {
    // invalid cursor
  }
  throw new Error('Invalid search cursor');
}

function buildReplies(
  itemId: string,
  edges: readonly ScopedEdge[],
  allItems: ReadonlyMap<string, ScopedItem>,
  snippetMax: number,
): readonly ReplyContext[] {
  const out: ReplyContext[] = [];
  for (const e of edges) {
    const dir = e.src_id === itemId ? 'parent' : e.dst_id === itemId ? 'reply' : null;
    if (!dir) continue;
    const other = allItems.get(dir === 'parent' ? e.dst_id : e.src_id);
    if (!other) continue;
    const withheld = e.content_withheld || other.content_withheld;
    out.push({
      direction: dir,
      item_id: other.id,
      title: other.title,
      sender: other.resolved_sender,
      authored_at: other.authored_at,
      secure: e.effective_tier > LEVEL_PRIVATE || other.tier > LEVEL_PRIVATE,
      snippet:
        !withheld && other.body_text ? formatItemExcerpt(other, other.body_text, snippetMax) : null,
    });
  }
  return out;
}

export async function executeSearch(
  scope: ReadScope,
  input: SearchInput,
  deps: VerbsDeps,
  signal?: AbortSignal,
): Promise<SearchResult> {
  const prep = await prepareFilter(scope, input.filter, deps, { signal });
  if (prep.unresolved) {
    return attachFreshness(
      {
        hits: [],
        total_matching: 0,
        facets: EMPTY_FACETS,
        pool_capped: false,
        candidates: prep.unresolved,
      },
      prep.freshness,
    );
  }

  const trimmed = input.query.trim();
  const sort = input.sort ?? 'relevance';
  const limit = clampLimit(
    input.limit,
    deps.limits.SEARCH_DEFAULT_LIMIT,
    deps.limits.SEARCH_MAX_LIMIT,
  );
  const offset = input.cursor ? decodeSearchCursor(input.cursor, sort) : 0;

  const [ret, countRes] = await Promise.all([
    retrieveCandidates(scope, trimmed, prep.filter, deps, signal, { fallbackTerms: true }),
    trimmed
      ? deps.store.countSearchMatches(scope, { query: trimmed, filter: prep.filter })
      : Promise.resolve({ total_matching: 0 as const, facets: EMPTY_FACETS }),
  ]);
  const { candidates, itemsById, pool_capped, degraded } = ret;

  const ordered =
    sort === 'newest'
      ? [...candidates].sort((a, b) => {
          const [ia, ib] = [itemsById.get(a.item_id)!, itemsById.get(b.item_id)!];
          return itemTimestampMs(ib) - itemTimestampMs(ia) || ib.id.localeCompare(ia.id);
        })
      : candidates;

  const page = ordered.slice(offset, offset + limit);
  const pageIds = page.map((c) => c.item_id);
  const perItem = deps.limits.READ_MAX_ITEMS;
  const fetchEdges = async (ids: readonly string[]): Promise<readonly ScopedEdge[]> => {
    const batchMax = Math.max(1, Math.floor(deps.limits.TOTAL_MATCHING_CAP / (perItem * 2)));
    if (ids.length <= batchMax) return deps.store.getReplyEdges(scope, ids, perItem);
    const out: ScopedEdge[] = [];
    for (let i = 0; i < ids.length; i += batchMax) {
      out.push(...(await deps.store.getReplyEdges(scope, ids.slice(i, i + batchMax), perItem)));
    }
    return out;
  };
  const [attMap, edges] =
    pageIds.length > 0
      ? await Promise.all([deps.store.getItemAttachments(scope, pageIds), fetchEdges(pageIds)])
      : [new Map(), []];
  const missing = [
    ...new Set(edges.flatMap((e) => [e.src_id, e.dst_id]).filter((id) => !itemsById.has(id))),
  ];
  const allItems = new Map(itemsById);
  if (missing.length > 0) {
    for (const n of await getItemsBounded(scope, missing, deps)) allItems.set(n.id, n);
  }

  const snippetMax = deps.limits.SNIPPET_MAX_CHARS;
  const hits: SearchHit[] = page.map((c) => {
    const it = allItems.get(c.item_id)!;
    const att = attMap.get(it.id);
    const withheld = c.content_withheld || it.content_withheld;
    const snippetText = withheld ? null : c.chunk_text;
    const omittedReason = resolveOmittedReason(it, { text: snippetText, withheld });
    const snippet =
      omittedReason === undefined && snippetText
        ? formatItemExcerpt(it, snippetText, snippetMax, trimmed)
        : null;
    return {
      ...baseItemMeta(it, att),
      chunk_id: c.chunk_id,
      score: c.score,
      attachment_count: att?.attachment_count ?? 0,
      conversation_id: it.conversation_id,
      conversation_title: it.conversation_title,
      secure: c.tier > LEVEL_PRIVATE || it.tier > LEVEL_PRIVATE,
      tier_source: it.tier_source,
      snippet,
      ...(omittedReason ? { omitted_reason: omittedReason } : {}),
      span: {
        item_id: it.id,
        start_char: withheld ? 0 : c.start_char,
        end_char: withheld ? 0 : c.end_char,
        canonical_url: it.canonical_url,
      },
      heading: withheld ? null : c.heading,
      replies_to: buildReplies(it.id, edges, allItems, snippetMax),
      ...(c.person_tag ? { person_tag: c.person_tag } : {}),
    };
  });

  const facetSortValue = (v: number | `${number}+`): number =>
    typeof v === 'number' ? v : Number.parseInt(v, 10) + 1;
  const mergeFacetFloor = (
    base: readonly {
      readonly key: string;
      readonly label: string;
      readonly count: number | `${number}+`;
    }[],
    counts: ReadonlyMap<string, number>,
  ) => {
    if (counts.size === 0) return base;
    const byKey = new Map<string, { key: string; label: string; count: number | `${number}+` }>();
    for (const row of base) byKey.set(row.key, { ...row });
    for (const [key, count] of counts) {
      const existing = byKey.get(key);
      if (existing) {
        if (typeof existing.count === 'number') existing.count = Math.max(existing.count, count);
      } else {
        byKey.set(key, { key, label: key, count });
      }
    }
    return [...byKey.values()].sort(
      (a, b) => facetSortValue(b.count) - facetSortValue(a.count) || a.key.localeCompare(b.key),
    );
  };
  const candBySource = new Map<string, number>();
  const candByYear = new Map<string, number>();
  for (const c of ordered) {
    const it = itemsById.get(c.item_id);
    if (!it) continue;
    candBySource.set(it.source, (candBySource.get(it.source) ?? 0) + 1);
    const ts = itemTimestampMs(it);
    if (ts > 0) {
      const yr = String(new Date(ts).getUTCFullYear());
      candByYear.set(yr, (candByYear.get(yr) ?? 0) + 1);
    }
  }
  const mergedFacets: SearchFacets = {
    by_source: mergeFacetFloor(countRes.facets.by_source, candBySource),
    by_year: mergeFacetFloor(countRes.facets.by_year, candByYear),
    by_person: countRes.facets.by_person,
    by_folder: countRes.facets.by_folder,
  };

  const nextOffset = offset + page.length;
  const nextCursor =
    nextOffset < ordered.length
      ? Buffer.from(JSON.stringify({ o: nextOffset, s: sort }), 'utf8').toString('base64url')
      : undefined;
  const totalMatching =
    typeof countRes.total_matching === 'number'
      ? Math.max(countRes.total_matching, ordered.length)
      : countRes.total_matching;
  const withheldBySource = summarizeWithheldBySource(hits);
  return attachFreshness(
    {
      hits,
      total_matching: totalMatching,
      facets: mergedFacets,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      pool_capped,
      ...(degraded.length > 0 ? { degraded } : {}),
      ...(withheldBySource ? { withheld_by_source: withheldBySource } : {}),
    },
    prep.freshness,
  );
}
