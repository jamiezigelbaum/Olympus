// Shared verb helpers: filter validation, freshness dispatch, shared item metadata projection,
// unified `OmittedReason` logic (A26), abort checks, and the ONE name resolver (A15).

import type { FreshnessReport } from '../contracts/queue.ts';
import type { ItemAttachmentInfo, ScopedItem } from '../contracts/store.ts';
import type { VerbsDeps } from '../contracts/verbs.ts';
import {
  LEVEL_PRIVATE,
  type AnswerInput,
  type DisambiguationCandidate,
  type ItemFilter,
  type ListInput,
  type OmittedReason,
  type ReadInput,
  type ReadScope,
  type TierSource,
  type TotalMatching,
  type WithheldBySource,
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
  'top_level_only',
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

export function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal.reason === 'string' ? signal.reason : 'Verb call aborted');
  err.name = 'AbortError';
  return err;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

export function resolveOmittedReason(
  item: ScopedItem,
  opts: {
    readonly text: string | null;
    readonly withheld?: boolean;
    readonly truncated?: boolean;
    readonly alwaysWithholdSecure?: boolean;
  },
): OmittedReason | undefined {
  if (
    opts.withheld ||
    item.content_withheld ||
    (opts.alwaysWithholdSecure && item.tier > LEVEL_PRIVATE)
  ) {
    return 'secure_withheld';
  }
  if (item.names_only) return 'names_only';
  if (opts.truncated) return 'truncated_to_link';
  if (opts.text === null && item.extract_status === 'pending') return 'pending_extract';
  if (
    opts.text === null &&
    (item.extract_status === 'failed' || item.extract_status === 'skipped')
  ) {
    return 'unreadable';
  }
  return undefined;
}

export function summarizeWithheldBySource(
  entries: readonly {
    readonly omitted_reason?: string;
    readonly tier_source?: TierSource;
  }[],
): WithheldBySource | undefined {
  let counts: Partial<Record<TierSource, number>> | undefined;
  for (const entry of entries) {
    if (entry.omitted_reason !== 'secure_withheld' || !entry.tier_source) continue;
    counts ??= {};
    counts[entry.tier_source] = (counts[entry.tier_source] ?? 0) + 1;
  }
  return counts;
}

export type NamingForm =
  | { readonly kind: 'span'; readonly span: NonNullable<ReadInput['span']> }
  | { readonly kind: 'item_ids'; readonly item_ids: readonly string[] }
  | { readonly kind: 'conversation_id'; readonly conversation_id: string }
  | { readonly kind: 'filter'; readonly filter: ItemFilter }
  | { readonly kind: 'all' };

export type ReadTarget = Exclude<NamingForm, { readonly kind: 'all' }>;
export type AnswerTarget = Exclude<NamingForm, { readonly kind: 'span' }>;

export function resolveNamingForm(verb: 'read', input: ReadInput, maxItems: number): ReadTarget;
export function resolveNamingForm(
  verb: 'answer',
  input: AnswerInput,
  maxItems: number,
): AnswerTarget;
export function resolveNamingForm(
  verb: 'read' | 'answer',
  input: ReadInput | AnswerInput,
  maxItems: number,
): NamingForm {
  const forms: { readonly field: string; readonly form: NamingForm }[] = [];
  if (verb === 'read' && (input as ReadInput).span !== undefined) {
    forms.push({ field: 'span', form: { kind: 'span', span: (input as ReadInput).span! } });
  }
  if (input.item_ids !== undefined) {
    forms.push({ field: 'item_ids', form: { kind: 'item_ids', item_ids: input.item_ids } });
  }
  if (input.conversation_id !== undefined) {
    forms.push({
      field: 'conversation_id',
      form: { kind: 'conversation_id', conversation_id: input.conversation_id },
    });
  }
  if (input.filter !== undefined) {
    forms.push({ field: 'filter', form: { kind: 'filter', filter: input.filter } });
  }
  if (forms.length > 1) {
    const names = forms.map((f) => f.field).join(', ');
    throw new Error(
      `Invalid ${verb} input: specify ${verb === 'read' ? 'exactly one' : 'at most one'} naming field, got ${names}`,
    );
  }
  if (forms.length === 0) {
    if (verb === 'read') {
      throw new Error(
        'Invalid read input: must provide exactly one of span, item_ids, conversation_id, filter',
      );
    }
    return { kind: 'all' };
  }
  const chosen = forms[0]!.form;
  if (chosen.kind === 'item_ids' && chosen.item_ids.length > maxItems) {
    throw new RangeError(
      `Invalid ${verb} input: too many item_ids (${chosen.item_ids.length}); max is ${maxItems}`,
    );
  }
  return chosen;
}

export async function getItemsBounded(
  scope: ReadScope,
  ids: readonly string[],
  deps: VerbsDeps,
): Promise<ScopedItem[]> {
  const cap = deps.limits.TOTAL_MATCHING_CAP;
  if (ids.length === 0) return [];
  if (ids.length <= cap) return [...(await deps.store.getItems(scope, ids))];
  const out: ScopedItem[] = [];
  for (let i = 0; i < ids.length; i += cap) {
    out.push(...(await deps.store.getItems(scope, ids.slice(i, i + cap))));
  }
  return out;
}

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

export const attachFreshness = <T extends object>(res: T, freshness?: FreshnessReport): T =>
  freshness ? Object.assign({}, res, { freshness }) : res;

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
    const { conversations } = await deps.store.listConversations(scope, {
      filter: { conversation_query: trimmed },
      limit,
    });
    for (const c of conversations) {
      byKey.set(`conversation:${c.conversation_id}`, {
        kind: 'conversation',
        id: c.conversation_id,
        title: c.title,
        source: c.source,
        detail: c.kind,
      });
    }
  }
  if (kinds.includes('folder') && !has('folder')) {
    const { folders } = await deps.store.listFolders(scope, { limit });
    for (const f of folders) {
      if (
        !normalizeName(f.name).includes(qNorm) &&
        !(f.path && normalizeName(f.path).includes(qNorm))
      ) {
        continue;
      }
      byKey.set(`folder:${f.folder_id}`, {
        kind: 'folder',
        id: f.folder_id,
        title: f.name,
        source: f.source,
        detail: f.path ?? f.grouping_kind,
      });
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

const toList = (v: string | readonly string[]): readonly string[] =>
  typeof v === 'string' ? [v] : v;

async function resolveSingleName(
  scope: ReadScope,
  query: string,
  kind: 'conversation' | 'folder',
  sourceFilter: ItemFilter['source'],
  deps: VerbsDeps,
): Promise<{ readonly id: string } | { readonly unresolved: readonly DisambiguationCandidate[] }> {
  const trimmed = query.trim();
  const candidates = await resolveNameCandidates(scope, trimmed, [kind], deps);
  const sources = sourceFilter !== undefined ? new Set(toList(sourceFilter)) : null;
  const scoped = sources
    ? candidates.filter((c) => c.source === undefined || sources.has(c.source))
    : candidates;
  const qNorm = normalizeName(trimmed);
  const exact = scoped.filter(
    (c) =>
      normalizeName(c.title) === qNorm ||
      (kind === 'folder' && c.detail !== undefined && normalizeName(c.detail) === qNorm),
  );
  const winner =
    exact.length === 1 && !exact[0]!.possibly_same
      ? exact[0]!
      : exact.length === 0 && scoped.length === 1 && !scoped[0]!.possibly_same
        ? scoped[0]!
        : null;
  if (winner) return { id: winner.id };
  if (kind === 'folder' && scoped.length === 0) {
    const byId = await deps.store.listFolders(scope, { filter: { folder: trimmed }, limit: 1 });
    if (byId.folders[0]?.folder_id === trimmed) return { id: trimmed };
  }
  return { unresolved: exact.length > 1 ? exact : scoped };
}

export async function prepareFilter(
  scope: ReadScope,
  rawFilter: ItemFilter | undefined,
  deps: VerbsDeps,
  opts: { readonly skipFreshness?: boolean; readonly signal?: AbortSignal } = {},
): Promise<{
  readonly filter: ItemFilter | undefined;
  readonly freshness: FreshnessReport | undefined;
  readonly unresolved?: readonly DisambiguationCandidate[];
}> {
  let filter: ItemFilter | undefined;
  if (rawFilter) {
    if (rawFilter.source !== undefined && deps.connectorRegistry) {
      for (const src of toList(rawFilter.source)) {
        if (!deps.connectorRegistry.find(src)) {
          const accounts = await deps.store.listAccounts({ source: src });
          if (accounts.length === 0) throw new Error(`Unknown source "${src}"`);
        }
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
  const runFreshness = async (targetFilter: ItemFilter | undefined): Promise<void> => {
    if (!deps.freshness || opts.skipFreshness) return;
    const reg = deps.connectorRegistry;
    const descs = reg
      ? targetFilter?.source !== undefined
        ? toList(targetFilter.source)
            .map((id) => reg.find(id))
            .filter((d) => d !== undefined)
        : reg.descriptors
      : null;
    if (!descs || descs.some((d) => d.parts.some((p) => p.freshness.mode === 'on_ask'))) {
      const rep = await deps.freshness.requestFreshness(targetFilter, { signal: opts.signal });
      if (rep.sources.length > 0) {
        freshness = {
          all_fresh: Boolean(rep.all_fresh),
          sources: rep.sources.map((s) => ({ ...s })),
        };
      }
    }
  };

  let freshnessRan = false;
  if (filter?.conversation_query?.trim() && filter.conversation_id === undefined) {
    let resolved = await resolveSingleName(
      scope,
      filter.conversation_query,
      'conversation',
      filter.source,
      deps,
    );
    if ('unresolved' in resolved && resolved.unresolved.length === 0) {
      await runFreshness(filter);
      freshnessRan = true;
      resolved = await resolveSingleName(
        scope,
        filter.conversation_query,
        'conversation',
        filter.source,
        deps,
      );
    }
    if ('unresolved' in resolved) {
      return { filter, freshness, unresolved: resolved.unresolved };
    }
    const { conversation_query: _drop, ...rest } = filter;
    filter = { ...rest, conversation_id: resolved.id };
  }

  if (!freshnessRan) {
    await runFreshness(filter);
  }

  if (filter?.folder?.trim()) {
    const resolved = await resolveSingleName(scope, filter.folder, 'folder', filter.source, deps);
    if ('unresolved' in resolved) {
      return { filter, freshness, unresolved: resolved.unresolved };
    }
    filter = { ...filter, folder: resolved.id };
  }

  return { filter, freshness };
}
