// Queue contract (Plan 3.2, 9, R9, P12, P14, L0 Amendments 2, 43, 46).
// Interfaces only. Implemented by lane L11 (`memory-core/src/queue/`).
//
// Invariants:
// - Only the queue holds the Store for derived background work.
// - The queue never screens directly; secret screening happens only inside Store's write
//   transactions. For `nextPendingWork('screen')`, the queue calls `Store.rescreenItem(item_id)`.
// - The queue reads pending items using the single elevated ReadScope minted by the gate at startup
//   (never minting a scope itself), hands item text to SortStage, and writes returned `verdicts`
//   through `Store.recordJudgeVerdict()` with the hash it read. For `undecided` items it writes
//   no verdict and records a failed `'judge'` attempt so the item stays pending (already treated
//   as Secure) and parks at `WORK_MAX_ATTEMPTS`.
// - stop() resolves only after all in-flight writes have settled.
// - status() returns content-free counts only.
// - requestFreshness() waits up to `limits.ON_ASK_FRESHNESS_WAIT_MS` (limits row 45), reports per
//   source using closed error codes (never raw provider text), and never throws for one source's failure.
// - ModelCallError(kind: 'cancelled') re-queues work without recording a failure.
// - Repeatedly failing items park in work_failures at WORK_MAX_ATTEMPTS.
// - In every cycle that finds no work the queue calls `Store.settleJournal()`, and `status()`
//   carries its last answer.

import type { ConnectorRegistryView } from '../connectors/registry.ts';
import type { Limits } from '../limits.ts';
import type { AccountErrorCode, ItemFilter, ReadScope, WorkStage } from '../types.ts';
import type { Connector, ConnectorContext } from './connector.ts';
import type { CredentialStore } from './credential-store.ts';
import type { Extractor } from './extractor.ts';
import type { ModelRouter } from './model-provider.ts';
import type { SortStage } from './sort-stage.ts';
import type { Store } from './store.ts';

/**
 * Options for `Queue.requestFreshness()`.
 * The wait budget before returning `'timed_out'` while sync finishes in the background is
 * always `limits.ON_ASK_FRESHNESS_WAIT_MS` (limits row 45) and nowhere else.
 */
export interface FreshnessRequestOptions {
  readonly signal?: AbortSignal;
  /** Bypass ON_ASK_FRESHNESS_MIN_AGE_MS (e.g. explicit owner "Sync now"). */
  readonly force?: boolean;
}

export type SourceFreshnessOutcome =
  | 'fresh'
  | 'synced'
  | 'timed_out'
  | 'failed'
  | 'cap_reached'
  | 'skipped';

/**
 * Closed reason code for a failed freshness check (never raw provider text,
 * because freshness reports can reach tool results read by a private model).
 */
export type SourceFreshnessErrorCode = AccountErrorCode;

export interface SourceFreshnessEntry {
  readonly source: string;
  readonly part: string;
  readonly account_id: string | null;
  readonly outcome: SourceFreshnessOutcome;
  readonly items_emitted: number;
  readonly checked_at: number;
  readonly error?: SourceFreshnessErrorCode;
}

export interface FreshnessReport {
  readonly sources: readonly SourceFreshnessEntry[];
  /** True when every targeted source ended in 'fresh', 'synced', or 'skipped'. */
  readonly all_fresh: boolean;
}

export interface QueueStageCounts {
  readonly pending: number;
  readonly in_flight: number;
  readonly retrying: number;
  readonly parked: number;
}

export type QueueState = 'idle' | 'running' | 'stopping' | 'stopped';

/** Content-free queue counts; never carries item bodies, titles, senders, or content snippets. */
export interface QueueStatus {
  readonly state: QueueState;
  readonly stages: Readonly<Record<WorkStage, QueueStageCounts>>;
  readonly in_flight_writes: number;
  readonly active_syncs: number;
  readonly total_pending: number;
  readonly total_parked: number;
  readonly preempted_count: number;
  readonly journal_clear_owed_since: number | null;
}

export interface Queue {
  start(): Promise<void>;
  /** Stops scheduling new work and resolves only once all in-flight writes have settled. */
  stop(): Promise<void>;
  /** Checks on_ask freshness for sources matching `filter`; reports per source and never throws for one source's failure. */
  requestFreshness(
    filter?: ItemFilter,
    options?: FreshnessRequestOptions,
  ): Promise<FreshnessReport>;
  /** Returns content-free counts across all derived queue stages and active syncs. */
  status(): Promise<QueueStatus>;
  /**
   * Runs `fn` with the `Connector` of the account's source and a `ConnectorContext` made by the same
   * code as a sync's, over the same account state: the same sign-in on `http`, the same session
   * keys through `sessionStore`, the same helper folder through `local` (L0 Amendments 46 part 5
   * and 53).
   * A context belongs to one unit, one sync or one call. Every door on it works only until its unit
   * has settled and refuses after that. A unit has settled only when every door call it began has.
   * No handle is shared between two units.
   * A call is serialised with that account's syncs and never overlaps one.
   * `fn` narrows the context with `isCustomSessionContext` before it calls `CustomSessionAuth`;
   * no lane casts a context.
   */
  withConnector<T>(
    account_id: string,
    fn: (connector: Connector, ctx: ConnectorContext) => Promise<T>,
  ): Promise<T>;
  /**
   * A context for an account that has no row yet, for a first sign-in of a session source (L0
   * Amendment 57). Runs `fn` with the source's `Connector` and a context made by the same code as
   * `withConnector`'s, over an account value the queue builds itself from `source`, `part` and
   * `pending_account_id` (paused, empty cursor and configuration), never read from the store.
   * Its `sessionStore` and `local` are the ones `withConnector(pending_account_id)` gives once a row
   * with that id exists: the same session keys, the same helper folder. Its `http` carries no
   * sign-in. `emit`, `getCursor` and `isKnownExternalId` refuse, because a pending account has no
   * items; they are made refusing, not checked inside each call.
   * Refused before `fn` runs, with nothing done: an id that has an account row, and a source whose
   * sign-in is not `custom_session`.
   * A pending context belongs to one unit, as `withConnector`'s does (Amendment 53), and a call is
   * serialised with any other call for the same id.
   * Callable only under `packages/olympus/src/sources/`, in tests and in conformance (boundary
   * rule 3).
   */
  withPendingConnector<T>(
    source: string,
    part: string,
    pending_account_id: string,
    fn: (connector: Connector, ctx: ConnectorContext) => Promise<T>,
  ): Promise<T>;
}

/**
 * Dependency injection shape for composing Queue at engine startup (no singletons).
 * `elevatedScope` must be a gate-minted ReadScope (verified via `assertMintedReadScope`).
 * Deliberately carries no `SecretScreen`: screening runs exclusively inside `Store`.
 * The queue works out no path of its own (L0 Amendment 43, L15 must-hold 13): every path under
 * the data folder starts from `dataDir`, and every shipped helper from `installBinDir`.
 */
export interface QueueDeps {
  readonly store: Store;
  readonly models: ModelRouter;
  readonly extractors: readonly Extractor[];
  readonly sortStage: SortStage;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly elevatedScope: ReadScope;
  /** Data folder root; every path under the data folder starts from `dataDir`. */
  readonly dataDir: string;
  /** Directory of shipped helpers; every shipped helper starts from `installBinDir`. */
  readonly installBinDir: string;
  /** Optional in-process Connector instances matched by `descriptor.sourceId` for scheduled and on_ask syncs. */
  readonly connectors?: readonly Connector[];
  /**
   * The version the models file names. At `start()` the queue calls `store.setActiveIndexVersion`
   * when it differs from the store's. The queue passes it nowhere else.
   */
  readonly activeIndexVersion?: string;
  /** Optional injectable clock (epoch ms); defaults to Date.now. */
  readonly nowMs?: () => number;
}

export type CreateQueue = (deps: QueueDeps) => Queue;
