// Queue contract (Plan 3.2, 9, R9, P12, P14, L0 Amendments 2, 43, 46).

import type { ConnectorRegistryView } from '../connectors/registry.ts';
import type { Limits } from '../limits.ts';
import type { AccountErrorCode, ItemFilter, ReadScope, WorkStage } from '../types.ts';
import type { Connector, ConnectorContext } from './connector.ts';
import type { CredentialStore } from './credential-store.ts';
import type { Extractor } from './extractor.ts';
import type { ModelRouter } from './model-provider.ts';
import type { SortStage } from './sort-stage.ts';
import type { ReconcileIngestionResult, Store } from './store.ts';

export interface FreshnessRequestOptions {
  readonly signal?: AbortSignal;
  readonly force?: boolean;
}

export type SourceFreshnessOutcome =
  | 'fresh'
  | 'synced'
  | 'timed_out'
  | 'failed'
  | 'cap_reached'
  | 'skipped';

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
  readonly all_fresh: boolean;
}

export interface QueueStageCounts {
  readonly pending: number;
  readonly in_flight: number;
  readonly retrying: number;
  readonly parked: number;
}

export type QueueState = 'idle' | 'running' | 'stopping' | 'stopped';

export type QueuePacingMode = 'full' | 'trickle';

export interface HostPacingSample {
  readonly is_laptop: boolean;
  readonly on_power: boolean;
  readonly idle_ms: number | null;
}

export interface QueuePacingStatus {
  readonly mode: QueuePacingMode;
  readonly reason:
    | 'desktop_or_server'
    | 'on_battery'
    | 'on_power_overnight'
    | 'on_power_idle'
    | 'laptop_in_use';
  readonly is_laptop: boolean;
  readonly on_power: boolean;
  readonly idle_ms: number | null;
}

export interface QueueThroughput {
  readonly extract_per_min: number | null;
  readonly judge_per_min: number | null;
  readonly embed_per_min: number | null;
  readonly total_per_min: number | null;
  readonly estimated_remaining_ms: number | null;
}

export interface JudgePriorityTarget {
  readonly conversation_id?: string;
  readonly account_id?: string;
  readonly source?: string;
  readonly label?: string;
  readonly requested_at: number;
}

export interface PrioritizeJudgeResult {
  readonly targets: readonly JudgePriorityTarget[];
  readonly pending_in_scope: number;
}

export interface QueueStatus {
  readonly state: QueueState;
  readonly stages: Readonly<Record<WorkStage, QueueStageCounts>>;
  readonly in_flight_writes: number;
  readonly active_syncs: number;
  readonly total_pending: number;
  readonly total_parked: number;
  readonly preempted_count: number;
  readonly journal_clear_owed_since: number | null;
  readonly pacing?: QueuePacingStatus;
  readonly throughput?: QueueThroughput;
  readonly judge_priority?: readonly JudgePriorityTarget[];
}

export interface Queue {
  start(): Promise<void>;
  stop(): Promise<void>;
  requestFreshness(
    filter?: ItemFilter,
    options?: FreshnessRequestOptions,
  ): Promise<FreshnessReport>;
  status(): Promise<QueueStatus>;
  reconcileIngestion?(options?: { readonly force?: boolean }): Promise<ReconcileIngestionResult>;
  refreshSchedule?(): Promise<void>;
  prioritizeJudge?(
    target: Omit<JudgePriorityTarget, 'requested_at'>,
  ): Promise<PrioritizeJudgeResult>;
  clearJudgePriority?(): readonly JudgePriorityTarget[];
  withConnector<T>(
    account_id: string,
    fn: (connector: Connector, ctx: ConnectorContext) => Promise<T>,
  ): Promise<T>;
  withPendingConnector<T>(
    source: string,
    part: string,
    pending_account_id: string,
    fn: (connector: Connector, ctx: ConnectorContext) => Promise<T>,
  ): Promise<T>;
}

export interface QueueDeps {
  readonly store: Store;
  readonly models: ModelRouter;
  readonly extractors: readonly Extractor[];
  readonly sortStage: SortStage;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly elevatedScope: ReadScope;
  readonly dataDir: string;
  readonly installBinDir: string;
  readonly connectors?: readonly Connector[];
  readonly activeIndexVersion?: string;
  readonly nowMs?: () => number;
  readonly probeHostPacing?: () => Promise<HostPacingSample>;
}

export type CreateQueue = (deps: QueueDeps) => Queue;
