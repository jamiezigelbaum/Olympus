// Verbs entry point: exports `createVerbs` implementing the frozen `Verbs` contract
// (Plan 5.1, 11.9, R15, R19, R36, R42, Amendments 2, 4, 6, 8, 9, 14 & 15).
// Exposes strictly the five frozen `Verbs` methods on a frozen object (no side doors).

import type { CreateVerbs, VerbCallOptions, Verbs, VerbsDeps } from '../contracts/verbs.ts';
import {
  LEVEL_PRIVATE,
  assertMintedReadScope,
  type AnswerInput,
  type DisambiguationCandidate,
  type ItemCard,
  type ListInput,
  type ListResult,
  type ReadInput,
  type ReadScope,
} from '../types.ts';
import { executeAnswer } from './answer.ts';
import { createAsyncCallRegistry, type VerbName } from './async-calls.ts';
import { formatItemExcerpt } from './format.ts';
import { executeRead } from './read.ts';
import { executeSearch } from './search.ts';
import {
  attachFreshness,
  baseItemMeta,
  clampLimit,
  extractFilterFromListInput,
  formatTotalMatching,
  prepareFilter,
  resolveNameCandidates,
  resolveNamingForm,
  resolveOmittedReason,
  summarizeWithheldBySource,
  throwIfAborted,
} from './shared.ts';

async function executeList(
  scope: ReadScope,
  input: ListInput,
  deps: VerbsDeps,
  signal?: AbortSignal,
): Promise<ListResult> {
  const kind = input.kind ?? 'items';
  const prep = await prepareFilter(scope, extractFilterFromListInput(input), deps, { signal });
  const limit = clampLimit(input.limit, deps.limits.LIST_DEFAULT_LIMIT, deps.limits.LIST_MAX_LIMIT);
  const cap = deps.limits.TOTAL_MATCHING_CAP;

  if (prep.unresolved) {
    const empty =
      kind === 'items'
        ? { items: [] }
        : kind === 'conversations'
          ? { conversations: [] }
          : kind === 'participants'
            ? { participants: [] }
            : kind === 'folders'
              ? { folders: [] }
              : { counts: [], exact_count: 0 };
    return attachFreshness(
      { kind, ...empty, total_matching: 0, next_cursor: null, candidates: prep.unresolved },
      prep.freshness,
    );
  }
  const effective = prep.filter ?? {};

  if (kind === 'count') {
    const countLimit = input.limit !== undefined ? limit : deps.limits.LIST_MAX_LIMIT;
    const res = await deps.store.countItems(scope, effective, input.group_by, {
      limit: countLimit,
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    });
    return attachFreshness(
      {
        kind,
        counts: res.buckets,
        ...(input.group_by !== undefined && res.truncated !== undefined
          ? { counts_truncated: res.truncated }
          : {}),
        exact_count: res.exact_count,
        total_matching: formatTotalMatching(res.exact_count, cap),
        next_cursor: res.next_cursor ?? null,
      },
      prep.freshness,
    );
  }

  if (kind === 'conversations') {
    const res = await deps.store.listConversations(scope, {
      filter: effective,
      ...(input.include_participants !== undefined
        ? { include_participants: input.include_participants }
        : {}),
      limit,
      cursor: input.cursor,
    });
    return attachFreshness(
      {
        kind,
        conversations: res.conversations,
        total_matching: res.total_matching,
        next_cursor: res.next_cursor,
      },
      prep.freshness,
    );
  }

  if (kind === 'participants') {
    const defaultPartLimit = Math.min(50, deps.limits.LIST_MAX_LIMIT); // number-ok: keeps default roster page under ~9 KB
    const partLimit = input.limit !== undefined ? limit : defaultPartLimit;
    const res = deps.store.listParticipants
      ? await deps.store.listParticipants(scope, {
          filter: effective,
          limit: partLimit,
          cursor: input.cursor,
        })
      : { participants: [], total_matching: 0 as const, next_cursor: null };
    return attachFreshness(
      {
        kind,
        participants: res.participants,
        ...(res.roster_complete !== undefined ? { roster_complete: res.roster_complete } : {}),
        ...(res.roster_synced_at !== undefined ? { roster_synced_at: res.roster_synced_at } : {}),
        total_matching: res.total_matching,
        next_cursor: res.next_cursor,
      },
      prep.freshness,
    );
  }

  if (kind === 'folders') {
    const res = await deps.store.listFolders(scope, {
      filter: effective,
      limit,
      cursor: input.cursor,
    });
    return attachFreshness(
      {
        kind,
        folders: res.folders,
        total_matching: res.total_matching,
        next_cursor: res.next_cursor,
      },
      prep.freshness,
    );
  }

  const page = await deps.store.listItems(scope, {
    filter: effective,
    sort: input.sort ?? 'newest_saved',
    limit,
    cursor: input.cursor,
  });
  const attMap =
    page.items.length > 0
      ? await deps.store.getItemAttachments(
          scope,
          page.items.map((it) => it.id),
        )
      : new Map();
  const previewMax = deps.limits.SNIPPET_MAX_CHARS;
  const items: ItemCard[] = page.items.map((it) => {
    const att = attMap.get(it.id);
    const secure = it.tier > LEVEL_PRIVATE;
    const omittedReason = resolveOmittedReason(it, {
      text: it.body_text,
      alwaysWithholdSecure: true,
    });
    const preview =
      omittedReason === undefined && it.body_text
        ? formatItemExcerpt(it, it.body_text, previewMax)
        : null;
    return {
      ...baseItemMeta(it, att),
      account_id: it.account_id,
      message_kind: it.message_kind,
      attachment_count: att?.attachment_count ?? 0,
      conversation_id: it.conversation_id,
      conversation_title: it.conversation_title,
      folder_names: it.folder_names,
      saved_at_estimated: it.saved_at_estimated,
      secure,
      tier_source: it.tier_source,
      extract_status: it.extract_status,
      preview,
      ...(omittedReason ? { omitted_reason: omittedReason } : {}),
    };
  });
  const withheldBySource = summarizeWithheldBySource(items);
  return attachFreshness(
    {
      kind,
      items,
      total_matching: page.total_matching,
      next_cursor: page.next_cursor,
      omitted_secure_count: page.omitted_secure_count,
      ...(withheldBySource ? { withheld_by_source: withheldBySource } : {}),
    },
    prep.freshness,
  );
}

export const createVerbs: CreateVerbs = (deps: VerbsDeps): Verbs => {
  if (!deps?.store || !deps.models || !deps.limits) {
    throw new Error('createVerbs requires deps.store, deps.models, and deps.limits');
  }
  const calls = createAsyncCallRegistry(deps.limits, deps.nowMs ?? (() => Date.now()));
  const rejectProbe = (verb: string, options?: VerbCallOptions): void => {
    if (options?.probe) throw new Error(`probe option is supported only on read, not ${verb}`);
  };
  const wrap =
    <I extends { readonly call_id?: string }, R extends object>(
      verb: VerbName,
      fn: (scope: ReadScope, input: I, deps: VerbsDeps, signal?: AbortSignal) => Promise<R>,
    ) =>
    async (scope: ReadScope, input: I, options?: VerbCallOptions) => {
      assertMintedReadScope(scope);
      rejectProbe(verb, options);
      return calls.run(verb, scope, input, options?.signal, () =>
        fn(scope, input, deps, options?.signal),
      );
    };

  const verbs: Verbs = {
    list: wrap('list', executeList),
    async read(scope: ReadScope, input: ReadInput, options?: VerbCallOptions) {
      assertMintedReadScope(scope);
      if (options?.probe && !scope.metadataOnly) {
        throw new Error('read probe requires a metadata-only ReadScope');
      }
      const target = resolveNamingForm('read', input, deps.limits.READ_MAX_ITEMS);
      if (options?.probe) {
        throwIfAborted(options.signal);
        return {
          status: 'done',
          ...(await executeRead(scope, input, target, deps, options.signal, true)),
        };
      }
      return calls.run('read', scope, input, options?.signal, () =>
        executeRead(scope, input, target, deps, options?.signal, false),
      );
    },
    search: wrap('search', executeSearch),
    async answer(scope: ReadScope, input: AnswerInput, options?: VerbCallOptions) {
      assertMintedReadScope(scope);
      rejectProbe('answer', options);
      const target = resolveNamingForm('answer', input, deps.limits.READ_MAX_ITEMS);
      return calls.run('answer', scope, input, options?.signal, () =>
        executeAnswer(scope, input, target, deps, options?.signal),
      );
    },
    async resolveNames(
      scope: ReadScope,
      query: string,
      kinds: readonly DisambiguationCandidate['kind'][],
      options?: VerbCallOptions,
    ) {
      assertMintedReadScope(scope);
      rejectProbe('resolveNames', options);
      throwIfAborted(options?.signal);
      return resolveNameCandidates(scope, query, kinds, deps);
    },
  };
  return Object.freeze(verbs);
};
