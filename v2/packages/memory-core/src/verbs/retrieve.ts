// Shared hybrid retrieval for `search` and `answer`: FTS + vectors + title/folder search
// through the store's door, RRF fusion, optional rerank, and M1 `sent_by` tagging
// (Plan 3.4, 5.1, 8, R35, R41, Amendments 9, 14, 25 & 26).

import { isModelCallError } from '../contracts/model-provider.ts';
import type { ScopedItem, StoreVectorHit } from '../contracts/store.ts';
import type { VerbsDeps } from '../contracts/verbs.ts';
import {
  LEVEL_PRIVATE,
  type ItemFilter,
  type Level,
  type PersonMatchTag,
  type ReadScope,
  type SearchDegradation,
} from '../types.ts';
import { normalizeName } from './format.ts';
import { getItemsBounded } from './shared.ts';

const RRF_K = 60; // number-ok: standard RRF rank smoothing constant (Cormack et al. 2009)
const VECTOR_MIN_SIMILARITY = 0.36; // number-ok: cosine floor to drop unrelated semantic tail noise
const FALLBACK_STOPWORDS = new Set(
  'the and for are but not you all can had her was one our out has his how its may new now old see two way who did get let put say she too use from that this with have been will your what when where which about could would should there their other these those some more most into than then them they also just last look show tell find give list read summarize summary'.split(
    ' ',
  ),
);

export interface RetrievedCandidate {
  item_id: string;
  chunk_id: string | null;
  score: number;
  start_char: number;
  end_char: number;
  heading: string | null;
  chunk_text: string | null;
  tier: Level;
  content_withheld: boolean;
  person_tag?: PersonMatchTag;
}

const makeCand = (
  item_id: string,
  score: number,
  over?: Partial<RetrievedCandidate>,
): RetrievedCandidate => ({
  item_id,
  chunk_id: null,
  score,
  start_char: 0,
  end_char: 0,
  heading: null,
  chunk_text: null,
  tier: LEVEL_PRIVATE,
  content_withheld: false,
  ...over,
});

async function runVectorSearch(
  scope: ReadScope,
  query: string,
  filter: ItemFilter | undefined,
  deps: VerbsDeps,
  signal?: AbortSignal,
): Promise<{
  readonly hits: readonly StoreVectorHit[];
  readonly degraded?: SearchDegradation;
}> {
  if (!deps.models.getActiveModel('embed')) return { hits: [] };
  try {
    const emb = await deps.models.run(
      'embed',
      { items: [{ id: 'query', text: query, task: 'query' }] },
      { signal, priority: 'interactive' },
    );
    const vector = emb.output.vectors[0]?.vector;
    if (!vector) return { hits: [] };
    const res = await deps.store.searchVectors(scope, {
      vector,
      limit: deps.limits.SEARCH_VECTOR_CANDIDATES,
      filter,
      signal,
      maxDurationMs: deps.limits.ON_ASK_FRESHNESS_WAIT_MS,
    });
    return {
      hits: res.hits,
      ...(res.truncated ? { degraded: 'meaning_unavailable' as const } : {}),
    };
  } catch (err) {
    if (isModelCallError(err) && err.kind !== 'cancelled') {
      return { hits: [], degraded: 'meaning_unavailable' };
    }
    throw err;
  }
}

export async function retrieveCandidates(
  scope: ReadScope,
  query: string,
  filter: ItemFilter | undefined,
  deps: VerbsDeps,
  signal?: AbortSignal,
  opts: { readonly fallbackTerms?: boolean } = {},
): Promise<{
  readonly candidates: readonly RetrievedCandidate[];
  readonly itemsById: ReadonlyMap<string, ScopedItem>;
  readonly pool_capped: boolean;
  readonly degraded: readonly SearchDegradation[];
}> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { candidates: [], itemsById: new Map(), pool_capped: false, degraded: [] };
  }

  const ftsLim = deps.limits.SEARCH_FTS_CANDIDATES;
  const [ftsRes, vecRes, titleRes] = await Promise.all([
    deps.store.searchFts(scope, { query: trimmed, filter, limit: ftsLim }),
    runVectorSearch(scope, trimmed, filter, deps, signal),
    deps.store.searchTitles(scope, { query: trimmed, filter, limit: ftsLim }),
  ]);
  const ftsHits = [...ftsRes.hits];
  const titleHits = [...titleRes.hits];
  if (opts.fallbackTerms && ftsHits.length === 0 && titleHits.length === 0) {
    const terms = [...new Set(trimmed.match(/[\p{L}\p{N}_]+/gu) ?? [])]
      .filter((t) => t.length > 2 && !FALLBACK_STOPWORDS.has(t.toLowerCase()))
      .slice(0, deps.limits.LIST_DEFAULT_LIMIT);
    if (terms.length > 1 && !signal?.aborted) {
      const f = await deps.store.searchFts(scope, {
        query: terms.join(' '),
        filter,
        limit: ftsLim,
        match_any: true,
      });
      ftsHits.push(...f.hits);
      const titleTerms = [...terms].sort((a, b) => b.length - a.length).slice(0, 3);
      const fallbackTitleLim = Math.min(ftsLim, deps.limits.LIST_DEFAULT_LIMIT);
      for (const term of titleTerms) {
        if (signal?.aborted) break;
        const t = await deps.store.searchTitles(scope, {
          query: term,
          filter,
          limit: fallbackTitleLim,
        });
        titleHits.push(...t.hits);
      }
    }
  }
  const degraded: SearchDegradation[] = [];
  if (vecRes.degraded) degraded.push(vecRes.degraded);
  const poolCapped =
    ftsRes.hits.length >= ftsLim ||
    ftsRes.next_cursor !== undefined ||
    titleRes.hits.length >= ftsLim;

  const rrf = (rank: number) => 1 / (RRF_K + rank + 1);
  const byChunk = new Map<string, RetrievedCandidate>();
  ftsHits.forEach((h, r) => {
    const add = rrf(r);
    const cur = byChunk.get(h.chunk_id);
    if (cur) {
      cur.score += add;
      if (h.tier > cur.tier) cur.tier = h.tier;
    } else {
      byChunk.set(
        h.chunk_id,
        makeCand(h.item_id, add, {
          chunk_id: h.chunk_id,
          start_char: h.start_char,
          end_char: h.end_char,
          heading: h.content_withheld ? null : h.heading,
          chunk_text: h.content_withheld ? null : h.snippet,
          tier: h.tier,
          content_withheld: h.content_withheld,
        }),
      );
    }
  });
  vecRes.hits
    .filter((h) => h.score >= VECTOR_MIN_SIMILARITY)
    .forEach((h, r) => {
      const add = rrf(r);
      const cur = byChunk.get(h.chunk_id);
      if (cur) {
        cur.score += add;
        if (h.tier > cur.tier) cur.tier = h.tier;
        if (h.content_withheld) {
          cur.content_withheld = true;
          cur.chunk_text = null;
          cur.heading = null;
        }
      } else {
        byChunk.set(
          h.chunk_id,
          makeCand(h.item_id, add, {
            chunk_id: h.chunk_id,
            start_char: h.start_char,
            end_char: h.end_char,
            heading: h.content_withheld ? null : h.heading,
            chunk_text: h.content_withheld ? null : h.snippet,
            tier: h.tier,
            content_withheld: h.content_withheld,
          }),
        );
      }
    });

  const byItem = new Map<string, RetrievedCandidate>();
  for (const a of byChunk.values()) {
    const prev = byItem.get(a.item_id);
    if (!prev || a.score > prev.score) byItem.set(a.item_id, a);
  }
  titleHits.forEach((h, r) => {
    const add = rrf(r);
    const cur = byItem.get(h.item_id);
    if (cur) cur.score += add;
    else byItem.set(h.item_id, makeCand(h.item_id, add));
  });

  let ranked = [...byItem.values()].sort(
    (a, b) => b.score - a.score || a.item_id.localeCompare(b.item_id),
  );
  const items = await getItemsBounded(
    scope,
    ranked.map((c) => c.item_id),
    deps,
  );
  const itemsById = new Map(items.map((it) => [it.id, it]));
  ranked = ranked.filter((c) => itemsById.has(c.item_id));

  for (const c of ranked) {
    const it = itemsById.get(c.item_id)!;
    if (it.content_withheld || c.content_withheld) {
      c.content_withheld = true;
      c.chunk_text = null;
      c.heading = null;
      c.start_char = 0;
      c.end_char = 0;
    } else if (c.chunk_text === null && !it.names_only && it.body_text) {
      c.chunk_text = it.body_text;
      c.start_char = 0;
      c.end_char = it.body_text.length;
    }
  }

  const rerankCap = deps.limits.RERANK_MAX_CANDIDATES;
  const allVisualChunks =
    ranked.length > 0 && ranked.slice(0, rerankCap).every((c) => c.heading === 'Visual embedding');
  if (
    rerankCap > 0 &&
    ranked.length > 1 &&
    !allVisualChunks &&
    deps.models.getActiveModel('rerank')
  ) {
    const head = ranked.slice(0, rerankCap);
    const docs = head.map((c) => {
      const it = itemsById.get(c.item_id)!;
      return {
        id: c.item_id,
        text: c.content_withheld ? (it.title ?? '') : (c.chunk_text ?? it.title ?? ''),
      };
    });
    try {
      const rr = await deps.models.run(
        'rerank',
        { query: trimmed, documents: docs, top_n: head.length },
        { signal, priority: 'interactive' },
      );
      const scores = new Map(rr.output.results.map((r) => [r.id, r.score]));
      for (const c of head) c.score = scores.get(c.item_id) ?? c.score;
      head.sort((a, b) => b.score - a.score || a.item_id.localeCompare(b.item_id));
      ranked = [...head, ...ranked.slice(rerankCap)];
    } catch (err) {
      if (isModelCallError(err) && err.kind === 'unavailable') {
        degraded.push('rerank_unavailable');
      } else {
        throw err;
      }
    }
  }

  if (filter?.person) {
    const personFilter = filter.person;
    const personNorm = normalizeName(personFilter);
    for (const c of ranked) {
      const sender = itemsById.get(c.item_id)?.resolved_sender;
      if (
        sender &&
        (sender.person_id === personFilter ||
          sender.identity_id === personFilter ||
          normalizeName(sender.display_name) === personNorm)
      ) {
        c.person_tag = 'sent_by';
      }
    }
  }
  return { candidates: ranked, itemsById, pool_capped: poolCapped, degraded };
}
