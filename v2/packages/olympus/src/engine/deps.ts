// Handed-in interfaces wired by the engine daemon
// (Plan 3.3, 4.2, 11.8, freeze review C/D/F, Amendments 2 & 8).
// Verbs and Queue use L0's frozen contracts (`Verbs`, `VerbsDeps`, `CreateVerbs`,
// `Queue`, `QueueDeps`, `CreateQueue`).
import type {
  AnswerInput,
  AnswerResult,
  ApprovalDecisionChannel,
  CallerContext,
  ConnectorContext,
  ConnectorRegistryView,
  CreateQueue,
  CreateVerbs,
  CredentialStore,
  Limits,
  ListInput,
  ListResult,
  ModelRouter,
  QueueDeps,
  ReadInput,
  ReadScope,
  SearchInput,
  SearchResult,
  Store,
  SurfaceTokenRecord,
  TurnFacts,
  VectorIndex,
  VerbOutcome,
  Verbs,
  VerbsDeps,
} from '@olympus/memory-core';
import type {
  ApprovalRecord,
  DeliveryAckRequest,
  DeliveryAckResponse,
  EngineReadResult,
  IngestRequest,
  IngestResponse,
  ManageOperation,
  ManageResult,
  NeedsYouItem,
  SecureSendMode,
  StatusSourceEntry,
  StatusSpendingEntry,
} from './api-types.ts';

export interface ManageGateContext {
  readonly currentSecureSendMode: SecureSendMode;
  readonly dashboardUnlocked: boolean;
  readonly dashboardFreshTouch: boolean;
}

/** Engine-local gate seam (L0 defines OwnerRuleWriter only, not the full Gate interface). */
export interface EngineGate {
  buildCallerContext(token: SurfaceTokenRecord, turn: TurnFacts): CallerContext;
  mintEngineBackgroundReadScope(): ReadScope;
  list(verbs: Verbs, caller: CallerContext, input: ListInput): Promise<VerbOutcome<ListResult>>;
  read(
    verbs: Verbs,
    caller: CallerContext,
    input: ReadInput,
  ): Promise<VerbOutcome<EngineReadResult>>;
  search(
    verbs: Verbs,
    caller: CallerContext,
    input: SearchInput,
  ): Promise<VerbOutcome<SearchResult>>;
  answer(
    verbs: Verbs,
    caller: CallerContext,
    input: AnswerInput,
  ): Promise<VerbOutcome<AnswerResult>>;
  manage(
    caller: CallerContext,
    operation: ManageOperation,
    execute: () => Promise<VerbOutcome<ManageResult>>,
    context: ManageGateContext,
  ): Promise<VerbOutcome<ManageResult>>;
  listApprovals(): Promise<readonly ApprovalRecord[]>;
  getApproval(approvalId: string): Promise<ApprovalRecord | null>;
  decideApproval(
    id: string,
    decision: 'approve' | 'deny',
    channel: ApprovalDecisionChannel,
    callerToken: SurfaceTokenRecord,
  ): Promise<ApprovalRecord>;
  acknowledgeDelivery(
    deliveryId: string,
    ack: DeliveryAckRequest,
    callerToken: SurfaceTokenRecord,
  ): Promise<DeliveryAckResponse>;
}

/** Seam for manage actions delegated outside the engine (privacy, people, models, undo, setup). */
export interface EngineManageHandler {
  manage(
    operation: ManageOperation,
    caller: CallerContext,
    callId?: string,
  ): Promise<VerbOutcome<ManageResult>>;
}

/** Seam for `/v1/ingest` push batches (L0 has no ingest handler interface). */
export interface EngineIngestHandler {
  ingest(request: IngestRequest, callerToken: SurfaceTokenRecord): Promise<IngestResponse>;
}

/** Seam for `/v1/status` projections not owned by `Queue.status()` or `ModelRouter`. */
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

/** ConnectorContext guaranteed to carry the engine's merged Limits (Amendment 8). */
export type EngineConnectorContext = ConnectorContext & { readonly limits: Limits };

/** Input fields for building a connector context with the engine's merged Limits attached. */
export type EngineConnectorContextInput = Omit<ConnectorContext, 'limits'>;

/** Extra queue deps forwarded to L0's `CreateQueue`. */
export type EngineQueueExtraDeps = Omit<
  QueueDeps,
  | 'store'
  | 'models'
  | 'vectorIndex'
  | 'connectorRegistry'
  | 'credentialStore'
  | 'limits'
  | 'elevatedScope'
  | 'nowMs'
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
  readonly openStore: (limits: Limits) => Promise<Store>;
  readonly vectorIndex: VectorIndex;
  readonly models: ModelRouter;
  readonly createModels?: (limits: Limits) => ModelRouter | Promise<ModelRouter>;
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
