// Handed-in interfaces wired by the engine daemon (Plan 3.3, 4.2, 11.8, freeze review C/D/F, Amendment 2).
// Verbs and Queue use L0's frozen contracts (`Verbs`, `VerbsDeps`, `CreateVerbs`, `Queue`, `QueueDeps`, `CreateQueue`).
// Engine-local interfaces exist only where L0 defines none: gate, manage, ingest, status collector, and shell probe.
import type {
  AnswerInput, AnswerResult, ApprovalDecisionChannel, CallerContext, ConnectorRegistryView,
  CreateQueue, CreateVerbs, CredentialStore, ListInput, ListResult, ModelRouter, QueueDeps,
  ReadInput, ReadScope, SearchInput, SearchResult, Store, SurfaceTokenRecord, TurnFacts,
  VectorIndex, VerbOutcome, Verbs, VerbsDeps,
} from '@olympus/memory-core';
import type {
  ApprovalRecord, DeliveryAckRequest, DeliveryAckResponse, EngineReadResult, IngestRequest,
  IngestResponse, ManageOperation, ManageResult, NeedsYouItem, StatusSourceEntry,
  StatusSpendingEntry,
} from './api-types.ts';

/** Engine-local gate seam (L0 defines OwnerRuleWriter only, not the full Gate interface). */
export interface EngineGate {
  buildCallerContext(token: SurfaceTokenRecord, turn: TurnFacts): CallerContext;
  mintEngineBackgroundReadScope(): ReadScope;
  list(verbs: Verbs, caller: CallerContext, input: ListInput): Promise<VerbOutcome<ListResult>>;
  read(verbs: Verbs, caller: CallerContext, input: ReadInput): Promise<VerbOutcome<EngineReadResult>>;
  search(verbs: Verbs, caller: CallerContext, input: SearchInput): Promise<VerbOutcome<SearchResult>>;
  answer(verbs: Verbs, caller: CallerContext, input: AnswerInput): Promise<VerbOutcome<AnswerResult>>;
  listApprovals(): Promise<readonly ApprovalRecord[]>;
  getApproval(approvalId: string): Promise<ApprovalRecord | null>;
  decideApproval(id: string, decision: 'approve' | 'deny', channel: ApprovalDecisionChannel, callerToken: SurfaceTokenRecord): Promise<ApprovalRecord>;
  acknowledgeDelivery(deliveryId: string, ack: DeliveryAckRequest, callerToken: SurfaceTokenRecord): Promise<DeliveryAckResponse>;
}

/** Engine-local seam for manage actions delegated outside the engine (privacy, people, models, undo, connector setup). */
export interface EngineManageHandler {
  manage(operation: ManageOperation, caller: CallerContext, callId?: string): Promise<VerbOutcome<ManageResult>>;
}

/** Engine-local seam for `/v1/ingest` push batches (L0 has no ingest handler interface). */
export interface EngineIngestHandler {
  ingest(request: IngestRequest, callerToken: SurfaceTokenRecord): Promise<IngestResponse>;
}

/** Engine-local seam for `/v1/status` projections not owned by `Queue.status()` or `ModelRouter`. */
export interface EngineStatusCollector {
  getSources?(): Promise<readonly StatusSourceEntry[]>;
  getNeedsYou?(): Promise<readonly NeedsYouItem[]>;
  getSpending?(): Promise<readonly StatusSpendingEntry[]>;
  getDownloadingModels?(): Promise<number>;
  getEstimatedRemainingMs?(): Promise<number | null>;
}

export interface UnsandboxedShellObservation {
  readonly detected: boolean;
  readonly detail: string;
}

/** Extra queue deps forwarded to L0's `CreateQueue`; derived from `QueueDeps` so upstream field removals cost zero engine edits. */
export type EngineQueueExtraDeps = Omit<
  QueueDeps,
  'store' | 'models' | 'vectorIndex' | 'connectorRegistry' | 'credentialStore' | 'limits' | 'elevatedScope' | 'nowMs'
>;

export interface EngineQueueConfig {
  readonly createQueue: CreateQueue;
  readonly deps: EngineQueueExtraDeps;
}

/** Optional extra `VerbsDeps` fields beyond the engine-composed core dependencies. */
export type EngineVerbsOptions = Omit<
  VerbsDeps,
  'store' | 'vectorIndex' | 'models' | 'limits' | 'connectorRegistry' | 'freshness' | 'nowMs'
>;

export interface EngineDependencies {
  readonly openStore: () => Promise<Store>;
  readonly vectorIndex: VectorIndex;
  readonly models: ModelRouter;
  readonly credentials: CredentialStore;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly gate: EngineGate;
  readonly createVerbs: CreateVerbs;
  readonly verbsOptions?: EngineVerbsOptions;
  readonly queue?: EngineQueueConfig;
  readonly manage?: EngineManageHandler;
  readonly ingest?: EngineIngestHandler;
  readonly statusCollector?: EngineStatusCollector;
  readonly onBackgroundScope?: (scope: ReadScope) => void;
  readonly inspectUnsandboxedShell?: () => Promise<UnsandboxedShellObservation>;
}
