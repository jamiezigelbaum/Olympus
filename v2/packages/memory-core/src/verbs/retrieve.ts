// Shared hybrid retrieval for `search` and `answer`: FTS + vectors + name/folder lookup,
// RRF fusion, optional rerank, and person match tagging (Plan 3.4, 5.1, 8, R35, R41, A9 & A14).

import { isModelCallError } from '../contracts/model-provider.ts';
import type { ScopedItem } from '../contracts/store.ts';
import type { VerbsDeps } from '../contracts/verbs.ts';
import type { Identity, ItemFilter, Person, PersonMatchTag, ReadScope } from '../types.ts';
import { normalizeName } from './format.ts';
import { extractQueryTerms, hasFilterCriteria } from './shared.ts';

const RRF_K = 60; // number-ok: standard RRF rank smoothing constant (Cormack et al. 2009)

export interface RetrievedCandidate {
  item_id: string;
  chunk_id: string | null;
  score: number;
  start_char: number;
  end_char: number;
  heading: string | null;
  chunk_text: string | null;
  content_withheld: boolean;
  person_tag?: PersonMatchTag;
}

interface PersonCtx {
  readonly people: readonly { readonly person: Person; readonly identities: readonly Identity[] }[];
  readonly aboutItems: ReadonlySet<string>;
  readonly aboutFolders: ReadonlySet<string>;
}

const makeCand = (
  item_id: string,
  score: number,
  over?: Partial<RetrievedCandidate>,
): RetrievedCandidate & { loadChunk: boolean } => ({
  item_id,
  chunk_id: null,
  score,
  start_char: 0,
  end_char: 0,
  heading: null,
  chunk_text: null,
  content_withheld: false,
  loadChunk: false,
  ...over,
});

async function loadPersonCtx(query: string, deps: VerbsDeps): Promise<PersonCtx> {
  const exact = await deps.store.getPersonWithIdentities(query);
  const people = exact
    ? [exact]
    : (
        await Promise.all(
          (
            await deps.store.findPeopleByQuery(query)
          ).map((p) => deps.store.getPersonWithIdentities(p.id)),
        )
      ).filter((x): x is NonNullable<typeof x> => x !== null);
  const ids = new Set(people.map((p) => p.person.id));
  const aboutItems = new Set<string>();
  const aboutFolders = new Set<string>();
  for (const r of await deps.store.listOwnerRules({ rule_kind: 'person_about' })) {
    try {
      const pid = (JSON.parse(r.value_json) as { person_id?: string }).person_id;
      if (typeof pid !== 'string' || !ids.has(pid)) continue;
      if (r.target_kind === 'item') aboutItems.add(r.target_id);
      if (r.target_kind === 'folder') aboutFolders.add(r.target_id);
    } catch {
      // ignore malformed rule payload
    }
  }
  return { people, aboutItems, aboutFolders };
}

function tagPerson(
  item: ScopedItem,
  text: string | null,
  ctx: PersonCtx,
  folderIds: ReadonlyMap<string, string>,
): PersonMatchTag | undefined {
  if (ctx.people.length === 0) return undefined;
  const pids = new Set(ctx.people.map((p) => p.person.id));
  if (item.resolved_sender?.person_id && pids.has(item.resolved_sender.person_id)) return 'sent_by';
  if (ctx.aboutItems.has(item.id)) return 'mentions';
  if (
    item.folder_names.some((fn) =>
      ctx.aboutFolders.has(folderIds.get(`${item.account_id}:${fn}`) ?? ''),
    )
  ) {
    return 'mentions';
  }
  const titleN = normalizeName(item.title ?? '');
  const foldersN = item.folder_names.map(normalizeName);
  const bodyN = !item.content_withheld && text ? normalizeName(text) : '';
  for (const { person, identities } of ctx.people) {
    const full = normalizeName(person.display_name);
    const parts = full.split(/\s+/).filter(Boolean);
    const first = parts[0] ?? '';
    const inMeta = (s: string) =>
      Boolean(s) && (titleN.includes(s) || foldersN.some((f) => f.includes(s)));
    if (inMeta(full) || inMeta(first) || (parts.length > 1 && bodyN.includes(full))) {
      return 'mentions';
    }
    if (
      identities.some((id) => {
        const v = normalizeName(id.value_norm);
        return Boolean(v) && (titleN.includes(v) || bodyN.includes(v));
      })
    ) {
      return 'mentions';
    }
  }
  return 'possibly_about';
}

async function runVectorSearch(
  scope: ReadScope,
  query: string,
  filter: ItemFilter | undefined,
  deps: VerbsDeps,
  signal?: AbortSignal,
) {
  if (!deps.models.getActiveModel('embed')) return { hits: [] as const };
  try {
    const emb = await deps.models.run(
      'embed',
      { items: [{ id: 'query', text: query, task: 'query' }] },
      { signal, priority: 'interactive' },
    );
    const vector = emb.output.vectors[0]?.vector;
    if (!vector) return { hits: [] as const };
    const idxVer =
      typeof deps.activeIndexVersion === 'function'
        ? deps.activeIndexVersion()
        : deps.activeIndexVersion;
    return await deps.store.searchVectors(scope, {
      vector,
      limit: deps.limits.SEARCH_VECTOR_CANDIDATES,
      filter,
      index_version: idxVer,
    });
  } catch (err) {
    if (isModelCallError(err) && err.kind === 'unavailable') return { hits: [] as const };
    throw err;
  }
}

async function findNameMatchedIds(
  scope: ReadScope,
  query: string,
  filter: ItemFilter | undefined,
  deps: VerbsDeps,
): Promise<readonly string[]> {
  const itemIds: string[] = [];
  const seen = new Set<string>();
  const folders = new Set<string>();
  for (const term of extractQueryTerms(query, deps.limits.LIST_DEFAULT_LIMIT)) {
    const found = await deps.store.searchNames(scope, term, deps.limits.SEARCH_MAX_LIMIT, [
      'item',
      'folder',
    ]);
    for (const c of found) {
      if (c.kind === 'item' && !seen.has(c.id)) {
        seen.add(c.id);
        itemIds.push(c.id);
      } else if (c.kind === 'folder') {
        folders.add(c.id);
      }
    }
  }
  let out = itemIds;
  if (out.length > 0 && hasFilterCriteria(filter)) {
    const allowed = await deps.store.listMatchingItemIds(scope, filter);
    out = out.filter((id) => allowed.has(id));
  }
  if (filter?.folder === undefined) {
    for (const fid of [...folders].slice(0, deps.limits.LIST_DEFAULT_LIMIT)) {
      const res = await deps.store.listItems(scope, {
        filter: { ...filter, folder: fid },
        limit: deps.limits.SEARCH_MAX_LIMIT,
      });
      for (const it of res.items) {
        if (!seen.has(it.id)) {
          seen.add(it.id);
          out.push(it.id);
        }
      }
    }
  }
  return out;
}

export async function retrieveCandidates(
  scope: ReadScope,
  query: string,
  filter: ItemFilter | undefined,
  deps: VerbsDeps,
  signal?: AbortSignal,
): Promise<{
  readonly candidates: readonly RetrievedCandidate[];
  readonly itemsById: ReadonlyMap<string, ScopedItem>;
  readonly pool_capped: boolean;
}> {
  const trimmed = query.trim();
  if (!trimmed) return { candidates: [], itemsById: new Map(), pool_capped: false };

  const ftsLim = deps.limits.SEARCH_FTS_CANDIDATES;
  const vecLim = deps.limits.SEARCH_VECTOR_CANDIDATES;
  const [ftsRes, vecRes, nameIds] = await Promise.all([
    deps.store.searchFts(scope, { query: trimmed, filter, limit: ftsLim }),
    runVectorSearch(scope, trimmed, filter, deps, signal),
    findNameMatchedIds(scope, trimmed, filter, deps),
  ]);
  const poolCapped =
    ftsRes.hits.length >= ftsLim ||
    ftsRes.next_cursor !== undefined ||
    vecRes.hits.length >= vecLim;

  const byChunk = new Map<string, RetrievedCandidate & { loadChunk: boolean }>();
  ftsRes.hits.forEach((h, r) => {
    byChunk.set(
      h.chunk_id,
      makeCand(h.item_id, 1 / (RRF_K + r + 1), {
        chunk_id: h.chunk_id,
        start_char: h.start_char,
        end_char: h.end_char,
        heading: h.content_withheld ? null : h.heading,
        chunk_text: h.content_withheld ? null : h.snippet,
        content_withheld: h.content_withheld,
      }),
    );
  });
  vecRes.hits.forEach((h, r) => {
    const add = 1 / (RRF_K + r + 1);
    const cur = byChunk.get(h.chunk_id);
    if (cur) {
      cur.score += add;
      if (h.content_withheld) {
        cur.content_withheld = true;
        cur.chunk_text = null;
        cur.heading = null;
        cur.loadChunk = false;
      }
    } else {
      const c = makeCand(h.item_id, add, {
        chunk_id: h.chunk_id,
        content_withheld: h.content_withheld,
      });
      c.loadChunk = !h.content_withheld;
      byChunk.set(h.chunk_id, c);
    }
  });

  const byItem = new Map<string, RetrievedCandidate & { loadChunk: boolean }>();
  for (const a of byChunk.values()) {
    const prev = byItem.get(a.item_id);
    if (!prev || a.score > prev.score) byItem.set(a.item_id, a);
  }
  nameIds.forEach((id, r) => {
    const add = 1 / (RRF_K + r + 1);
    const cur = byItem.get(id);
    if (cur) cur.score += add;
    else byItem.set(id, makeCand(id, add));
  });

  let personCtx: PersonCtx | null = null;
  if (filter?.person) {
    personCtx = await loadPersonCtx(filter.person, deps);
    const { person: _p, ...rest } = filter;
    const baseFilter = hasFilterCriteria(rest) ? rest : undefined;
    const mqSet = new Set(
      personCtx.people.flatMap(({ person, identities }) => {
        const name = person.display_name.trim();
        const first = name.split(/\s+/)[0] ?? '';
        return [
          name,
          ...(first.length > 2 ? [first] : []),
          ...identities.map((id) => id.value_norm.trim()),
        ];
      }),
    );
    for (const mq of mqSet) {
      if (!mq) continue;
      const mRes = await deps.store.searchFts(scope, {
        query: `${trimmed} ${mq}`,
        filter: baseFilter,
        limit: deps.limits.SEARCH_MAX_LIMIT,
      });
      mRes.hits.forEach((h, r) => {
        if (!byItem.has(h.item_id)) {
          byItem.set(
            h.item_id,
            makeCand(h.item_id, 1 / (RRF_K + r + 1), {
              chunk_id: h.chunk_id,
              start_char: h.start_char,
              end_char: h.end_char,
              heading: h.content_withheld ? null : h.heading,
              chunk_text: h.content_withheld ? null : h.snippet,
              content_withheld: h.content_withheld,
            }),
          );
        }
      });
    }
  }

  let ranked = [...byItem.values()].sort(
    (a, b) => b.score - a.score || a.item_id.localeCompare(b.item_id),
  );
  const items =
    ranked.length > 0
      ? await deps.store.getItems(
          scope,
          ranked.map((c) => c.item_id),
        )
      : [];
  const itemsById = new Map(items.map((it) => [it.id, it]));
  ranked = ranked.filter((c) => itemsById.has(c.item_id));

  const toLoad: (RetrievedCandidate & { loadChunk: boolean })[] = [];
  for (const c of ranked) {
    const it = itemsById.get(c.item_id)!;
    if (it.content_withheld || c.content_withheld) {
      c.content_withheld = true;
      c.chunk_text = null;
      c.heading = null;
    } else if (c.loadChunk && c.chunk_id) {
      toLoad.push(c);
    }
  }
  if (toLoad.length > 0) {
    await Promise.all(
      toLoad.map(async (c) => {
        const ch = (await deps.store.getChunksForItem(scope, c.item_id)).find(
          (x) => x.id === c.chunk_id,
        );
        if (ch) {
          c.chunk_text = ch.text;
          c.start_char = ch.start_char;
          c.end_char = ch.end_char;
          c.heading = ch.heading;
        }
      }),
    );
  }

  const rerankCap = deps.limits.RERANK_MAX_CANDIDATES;
  if (rerankCap > 0 && ranked.length > 1 && deps.models.getActiveModel('rerank')) {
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
      if (!(isModelCallError(err) && err.kind === 'unavailable')) throw err;
    }
  }

  if (personCtx) {
    const folders = await deps.store.listFolders(scope, { limit: deps.limits.LIST_MAX_LIMIT });
    const folderIds = new Map(folders.map((f) => [`${f.account_id}:${f.name}`, f.folder_id]));
    for (const c of ranked) {
      c.person_tag = tagPerson(itemsById.get(c.item_id)!, c.chunk_text, personCtx, folderIds);
    }
  }
  return { candidates: ranked, itemsById, pool_capped: poolCapped };
}
