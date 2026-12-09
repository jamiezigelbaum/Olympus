// Verb 3: `search` — paging, facets, attachments, 1-hop reply context, and snippets
// (Plan 5.1, R19, R35, R42, Amendments 4, 9 & 14).

import type { ScopedEdge, ScopedItem } from '../contracts/store.ts';
import type { VerbsDeps } from '../contracts/verbs.ts';
import {
  LEVEL_PRIVATE,
  type ReadScope,
  type ReplyContext,
  type SearchFacetBucket,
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
  formatTotalMatching,
  prepareFilter,
} from './shared.ts';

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

function buildFacets(
  items: readonly ScopedItem[],
  folderIds: ReadonlyMap<string, string>,
  cap: number,
): SearchFacets {
  const bySource = new Map<string, { label: string; count: number }>();
  const byYear = new Map<string, { label: string; count: number }>();
  const byPerson = new Map<string, { label: string; count: number }>();
  const byFolder = new Map<string, { label: string; count: number }>();
  const inc = (m: Map<string, { label: string; count: number }>, k: string, label: string) => {
    const prev = m.get(k);
    if (prev) prev.count += 1;
    else m.set(k, { label, count: 1 });
  };
  for (const it of items) {
    inc(bySource, it.source, it.source);
    const yr = String(new Date(itemTimestampMs(it)).getUTCFullYear());
    inc(byYear, yr, yr);
    if (it.resolved_sender?.person_id) {
      inc(byPerson, it.resolved_sender.person_id, it.resolved_sender.display_name);
    }
    for (const fn of it.folder_names) {
      inc(byFolder, folderIds.get(`${it.account_id}:${fn}`) ?? fn, fn);
    }
  }
  const toBuckets = (
    m: Map<string, { label: string; count: number }>,
  ): readonly SearchFacetBucket[] =>
    [...m.entries()]
      .sort(([, a], [, b]) => b.count - a.count || a.label.localeCompare(b.label))
      .map(([key, v]) => ({ key, label: v.label, count: formatTotalMatching(v.count, cap) }));
  return {
    by_source: toBuckets(bySource),
    by_year: toBuckets(byYear),
    by_person: toBuckets(byPerson),
    by_folder: toBuckets(byFolder),
  };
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
      secure: withheld || other.tier > LEVEL_PRIVATE,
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
  const prep = await prepareFilter(scope, input.filter, deps, {
    resolveConversation: true,
    signal,
  });
  if (prep.unresolved) {
    return attachFreshness(
      {
        hits: [],
        total_matching: 0,
        facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
        pool_capped: false,
        candidates: prep.unresolved,
      },
      prep.freshness,
    );
  }

  const sort = input.sort ?? 'relevance';
  const limit = clampLimit(
    input.limit,
    deps.limits.SEARCH_DEFAULT_LIMIT,
    deps.limits.SEARCH_MAX_LIMIT,
  );
  const offset = input.cursor ? decodeSearchCursor(input.cursor, sort) : 0;
  const { candidates, itemsById, pool_capped } = await retrieveCandidates(
    scope,
    input.query,
    prep.filter,
    deps,
    signal,
  );

  const ordered =
    sort === 'newest'
      ? [...candidates].sort((a, b) => {
          const [ia, ib] = [itemsById.get(a.item_id)!, itemsById.get(b.item_id)!];
          return itemTimestampMs(ib) - itemTimestampMs(ia) || ib.id.localeCompare(ia.id);
        })
      : candidates;

  const folders = await deps.store.listFolders(scope, {
    filter: prep.filter
      ? { source: prep.filter.source, account_id: prep.filter.account_id }
      : undefined,
    limit: deps.limits.LIST_MAX_LIMIT,
  });
  const folderIds = new Map(folders.map((f) => [`${f.account_id}:${f.name}`, f.folder_id]));
  const facets = buildFacets(
    ordered.map((c) => itemsById.get(c.item_id)!),
    folderIds,
    deps.limits.TOTAL_MATCHING_CAP,
  );

  const page = ordered.slice(offset, offset + limit);
  const pageIds = page.map((c) => c.item_id);
  const [attMap, edges] =
    pageIds.length > 0
      ? await Promise.all([
          deps.store.getItemAttachments(scope, pageIds),
          deps.store.getReplyEdges(scope, pageIds),
        ])
      : [new Map(), []];
  const missing = [
    ...new Set(edges.flatMap((e) => [e.src_id, e.dst_id]).filter((id) => !itemsById.has(id))),
  ];
  const allItems = new Map(itemsById);
  if (missing.length > 0) {
    for (const n of await deps.store.getItems(scope, missing)) allItems.set(n.id, n);
  }

  const snippetMax = deps.limits.CHUNK_OVERLAP_CHARS;
  const hits: SearchHit[] = page.map((c) => {
    const it = allItems.get(c.item_id)!;
    const att = attMap.get(it.id);
    const withheld = c.content_withheld || it.content_withheld;
    return {
      ...baseItemMeta(it, att),
      chunk_id: c.chunk_id,
      score: c.score,
      attachment_count: att?.attachment_count ?? 0,
      conversation_id: it.conversation_id,
      conversation_title: it.conversation_title,
      secure: withheld || it.tier > LEVEL_PRIVATE,
      snippet:
        !withheld && c.chunk_text
          ? formatItemExcerpt(it, c.chunk_text, snippetMax, input.query)
          : null,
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

  const nextOffset = offset + page.length;
  const nextCursor =
    nextOffset < ordered.length
      ? Buffer.from(JSON.stringify({ o: nextOffset, s: sort }), 'utf8').toString('base64url')
      : undefined;
  return attachFreshness(
    {
      hits,
      total_matching: formatTotalMatching(ordered.length, deps.limits.TOTAL_MATCHING_CAP),
      facets,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      pool_capped,
    },
    prep.freshness,
  );
}
