// Shared verb helpers: filter validation, freshness dispatch, shared item metadata projection,
// names-only detection, and the ONE name resolver for `resolveNames` & `conversation_query` (A15).

import type { FreshnessReport } from '../contracts/queue.ts';
import type { ItemAttachmentInfo, ScopedItem } from '../contracts/store.ts';
import type { VerbsDeps } from '../contracts/verbs.ts';
import type {
  DisambiguationCandidate,
  ItemFilter,
  ListInput,
  ReadScope,
  TotalMatching,
} from '../types.ts';
import { normalizeName } from './format.ts';

const FILTER_KEYS: readonly (keyof ItemFilter)[] = [
  'source',
  'account_id',
  'conversation_id',
  'conversation_query',
  'folder',
  'person',
  'author',
  'from_me',
  'parent_item_id',
  'has_attachment',
  'media_kind',
  'date_field',
  'after',
  'before',
];

export const clampLimit = (req: number | undefined, def: number, max: number): number =>
  req === undefined || !Number.isFinite(req) ? def : Math.max(1, Math.min(Math.floor(req), max));

export const formatTotalMatching = (count: number, cap: number): TotalMatching =>
  count > cap ? (`${cap}+` as TotalMatching) : count;

export const baseItemMeta = (item: ScopedItem, att?: ItemAttachmentInfo) => ({
  item_id: item.id,
  source: item.source,
  part: item.part,
  media_kind: item.media_kind,
  title: item.title,
  parent_item_id: att?.parent_item_id ?? item.parent_item_id,
  parent_title: att?.parent_title ?? null,
  sender: item.resolved_sender,
  authored_at: item.authored_at,
  saved_at: item.saved_at,
  canonical_url: item.canonical_url,
});

function parseTs(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(n)) throw new Error(`Invalid timestamp for ${field}`);
  return n;
}

export function extractFilterFromListInput(input: ListInput): ItemFilter {
  const out: Record<string, unknown> = {};
  for (const key of FILTER_KEYS) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  return out as ItemFilter;
}

export const hasFilterCriteria = (filter: ItemFilter | undefined): boolean =>
  filter !== undefined &&
  FILTER_KEYS.some((k) =>
    k === 'conversation_query'
      ? Boolean(filter.conversation_query?.trim())
      : filter[k] !== undefined,
  );

export function extractQueryTerms(query: string, maxTerms: number): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const seen = new Set([trimmed.toLowerCase()]);
  const terms = [trimmed];
  for (const tok of trimmed.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    const low = tok.toLowerCase();
    if (tok.length <= 2 || seen.has(low)) continue;
    seen.add(low);
    terms.push(tok);
    if (terms.length >= maxTerms) break;
  }
  return terms;
}

export const attachFreshness = <T extends object>(res: T, freshness?: FreshnessReport): T =>
  freshness ? Object.assign({}, res, { freshness }) : res;

export async function loadNamesOnlyFolders(
  scope: ReadScope,
  deps: VerbsDeps,
): Promise<ReadonlySet<string>> {
  const folders = await deps.store.listFolders(scope, { limit: deps.limits.LIST_MAX_LIMIT });
  return new Set(
    folders.filter((f) => f.sync_mode === 'names_only').map((f) => `${f.account_id}:${f.name}`),
  );
}

export const isNamesOnlyItem = (item: ScopedItem, namesOnly: ReadonlySet<string>): boolean =>
  !item.content_withheld &&
  item.body_text === null &&
  (item.extract_status === 'skipped' ||
    item.folder_names.some((name) => namesOnly.has(`${item.account_id}:${name}`)));

export async function resolveNameCandidates(
  scope: ReadScope,
  query: string,
  kinds: readonly DisambiguationCandidate['kind'][],
  deps: VerbsDeps,
): Promise<readonly DisambiguationCandidate[]> {
  const trimmed = query.trim();
  if (!trimmed || kinds.length === 0) return [];
  const limit = deps.limits.LIST_MAX_LIMIT;
  const byKey = new Map<string, DisambiguationCandidate>();
  for (const c of await deps.store.searchNames(scope, trimmed, limit, kinds)) {
    if (kinds.includes(c.kind)) byKey.set(`${c.kind}:${c.id}`, c);
  }
  const qNorm = normalizeName(trimmed);
  const has = (k: DisambiguationCandidate['kind']) => [...byKey.values()].some((c) => c.kind === k);

  if (kinds.includes('conversation') && !has('conversation')) {
    for (const c of await deps.store.listConversations(scope, { limit })) {
      if (normalizeName(c.title).includes(qNorm)) {
        byKey.set(`conversation:${c.conversation_id}`, {
          kind: 'conversation',
          id: c.conversation_id,
          title: c.title,
          source: c.source,
          detail: c.kind,
        });
      }
    }
  }
  if (kinds.includes('folder') && !has('folder')) {
    for (const f of await deps.store.listFolders(scope, { limit })) {
      if (
        normalizeName(f.name).includes(qNorm) ||
        (f.path && normalizeName(f.path).includes(qNorm))
      ) {
        byKey.set(`folder:${f.folder_id}`, {
          kind: 'folder',
          id: f.folder_id,
          title: f.name,
          source: f.source,
          detail: f.path ?? f.grouping_kind,
        });
      }
    }
  }
  const rank = (title: string): number => {
    const t = normalizeName(title);
    return t === qNorm ? 0 : t.startsWith(qNorm) ? 1 : 2;
  };
  return [...byKey.values()]
    .sort((a, b) => rank(a.title) - rank(b.title) || a.title.localeCompare(b.title))
    .slice(0, limit);
}

export async function prepareFilter(
  scope: ReadScope,
  rawFilter: ItemFilter | undefined,
  deps: VerbsDeps,
  opts: { readonly resolveConversation: boolean; readonly signal?: AbortSignal },
): Promise<{
  readonly filter: ItemFilter | undefined;
  readonly freshness: FreshnessReport | undefined;
  readonly unresolved?: readonly DisambiguationCandidate[];
}> {
  let filter: ItemFilter | undefined;
  if (rawFilter) {
    if (rawFilter.source !== undefined && deps.connectorRegistry) {
      const list = Array.isArray(rawFilter.source) ? rawFilter.source : [rawFilter.source];
      for (const src of list) {
        if (!deps.connectorRegistry.find(src)) throw new Error(`Unknown source "${src}"`);
      }
    }
    const after = parseTs(rawFilter.after, 'after');
    const before = parseTs(rawFilter.before, 'before');
    filter = {
      ...rawFilter,
      ...(after !== undefined ? { after } : {}),
      ...(before !== undefined ? { before } : {}),
    };
  }

  let freshness: FreshnessReport | undefined;
  if (deps.freshness) {
    const reg = deps.connectorRegistry;
    const descs = reg
      ? filter?.source !== undefined
        ? (Array.isArray(filter.source) ? filter.source : [filter.source])
            .map((id) => reg.find(id))
            .filter((d) => d !== undefined)
        : reg.descriptors
      : null;
    if (!descs || descs.some((d) => d.parts.some((p) => p.freshness.mode === 'on_ask'))) {
      const rep = await deps.freshness.requestFreshness(filter, { signal: opts.signal });
      if (rep.sources.length > 0) {
        freshness = {
          all_fresh: Boolean(rep.all_fresh),
          sources: rep.sources.map((s) => ({
            source: s.source,
            part: s.part,
            account_id: s.account_id,
            outcome: s.outcome,
            items_emitted: s.items_emitted,
            checked_at: s.checked_at,
            ...(s.error !== undefined ? { error: s.error } : {}),
          })),
        };
      }
    }
  }

  if (
    opts.resolveConversation &&
    filter?.conversation_query?.trim() &&
    filter.conversation_id === undefined
  ) {
    const query = filter.conversation_query.trim();
    const candidates = await resolveNameCandidates(scope, query, ['conversation'], deps);
    const qNorm = normalizeName(query);
    const exact = candidates.filter((c) => normalizeName(c.title) === qNorm);
    const winner =
      exact.length === 1 && !exact[0]!.possibly_same
        ? exact[0]!
        : exact.length === 0 && candidates.length === 1 && !candidates[0]!.possibly_same
          ? candidates[0]!
          : null;
    if (!winner) {
      return { filter, freshness, unresolved: exact.length > 1 ? exact : candidates };
    }
    const { conversation_query: _drop, ...rest } = filter;
    filter = { ...rest, conversation_id: winner.id };
  }

  return { filter, freshness };
}
