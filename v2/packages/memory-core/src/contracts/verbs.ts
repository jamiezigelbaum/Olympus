// Verbs contract (Plan 5.1, 11.9, R15, R19, R36, R42, L0 Amendment 2).
// Interfaces only. Implemented by lane L10 (`memory-core/src/verbs/`).
//
// Invariants:
// - Every verb accepts a caller-supplied, gate-minted `ReadScope`.
// - Verbs never mint a ReadScope, never call the gate, and read exclusively through `Store` with that scope.
// - Withheld Secure content is always flagged (never dropped silently and never leaked).
// - Caps (3-item limit, 1,500/6,000 char caps), approvals, and direct-send delivery stay in the gate.
// - `answer` builds evidence strictly from the scope it was given.
// - The `call_id` async-wait registry lives behind this interface; the engine only passes `call_id` inside input.

import type { ConnectorRegistryView } from '../connectors/registry.ts';
import type { Limits } from '../limits.ts';
import type { ReadScope } from '../types.ts';
import type {
  AnswerInput,
  AnswerResult,
  DisambiguationCandidate,
  ListInput,
  ListResult,
  ReadInput,
  ReadResult,
  SearchInput,
  SearchResult,
  VerbOutcome,
} from '../verb-types.ts';
import type { ModelRouter } from './model-provider.ts';
import type { Queue } from './queue.ts';
import type { Store } from './store.ts';

export interface VerbCallOptions {
  readonly signal?: AbortSignal;
  /**
   * `read` only (L0 Amendments 24 & 30). The input is resolved exactly as a read resolves it, and the
   * result holds no item and no message: only `secure_units` and `omitted_secure_count`.
   * A probe starts no work: no freshness request, no model call, nothing in the call registry,
   * `call_id` ignored, and it never answers `pending`. On another verb, `probe` throws.
   * A probe is made under a metadata scope (`createMetadataReadScope`); under any other scope it
   * throws before any store call. The page it resolves is the page a read of the same input
   * returns at every scope: a page is cut from `body_chars` and the input, never from the text a
   * scope returned (L0 Amendment 30).
   */
  readonly probe?: boolean;
}

/**
 * Every set of items a verb returns, counts or groups was selected by one store read that took
 * the scope, the filter and the query together. A verb ranks and cuts what the store returned.
 * It never intersects, widens, subtracts or counts sets of items, and it drops no field of the
 * filter in any arm (L0 Amendment 26). In Milestone 1 `person_tag` is `sent_by` when the hit's
 * sender is the person asked for, else absent; `mentions` and `possibly_about` are written at
 * indexing time by Milestone 2.
 */
export interface Verbs {
  /**
   * List items, conversations, folders, or counts under `scope` (Amendment 14):
   * - With `kind: 'folders'` and a filter, the result holds the folders that themselves contain
   *   at least one matching item, and each card's `item_count` is the number of matching items in
   *   that folder.
   * - An item in a folder whose `sync_mode` is `names_only` has no text; `list` returns it,
   *   `search` finds it by its name, kind, date and place, and `read` returns it with `text: null`
   *   and `omitted_reason: 'names_only'`.
   */
  list(
    scope: ReadScope,
    input: ListInput,
    options?: VerbCallOptions,
  ): Promise<VerbOutcome<ListResult>>;
  read(
    scope: ReadScope,
    input: ReadInput,
    options?: VerbCallOptions,
  ): Promise<VerbOutcome<ReadResult>>;
  search(
    scope: ReadScope,
    input: SearchInput,
    options?: VerbCallOptions,
  ): Promise<VerbOutcome<SearchResult>>;
  answer(
    scope: ReadScope,
    input: AnswerInput,
    options?: VerbCallOptions,
  ): Promise<VerbOutcome<AnswerResult>>;
  /**
   * Resolve a name query to disambiguation candidates restricted to `kinds` under `scope`
   * (Amendment 15). Shared by `conversation_query` and `Gate.manage` (one resolver).
   */
  resolveNames(
    scope: ReadScope,
    query: string,
    kinds: readonly DisambiguationCandidate['kind'][],
    options?: VerbCallOptions,
  ): Promise<readonly DisambiguationCandidate[]>;
}

/**
 * Dependency injection shape for composing Verbs at engine startup (no singletons).
 * Deliberately carries no elevated ReadScope and no gate handle: scope is passed per call.
 */
export interface VerbsDeps {
  readonly store: Store;
  readonly models: ModelRouter;
  readonly limits: Limits;
  /** Optional connector registry for validating `ItemFilter.source` (R34). */
  readonly connectorRegistry?: ConnectorRegistryView;
  /** Optional on_ask freshness trigger (typically `queue`) for sources with `freshness.mode === 'on_ask'`. */
  readonly freshness?: Pick<Queue, 'requestFreshness'>;
  /** Optional Analyst system prompt override for `answer`. */
  readonly answerSystemPrompt?: string;
  /** Optional injectable clock (epoch ms) for deterministic `call_id` TTL handling; defaults to Date.now. */
  readonly nowMs?: () => number;
}

export type CreateVerbs = (deps: VerbsDeps) => Verbs;
