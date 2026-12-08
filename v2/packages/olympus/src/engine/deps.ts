// Handed-in interfaces wired by the engine daemon (Plan 3.3, 4.2, 11.8, freeze review C/D/F).
import type {
  AnswerInput, AnswerResult, ApprovalDecisionChannel, CallerContext, CredentialStore,
  ListInput, ListResult, ModelRouter, ReadInput, ReadScope, SearchInput, SearchResult,
  Store, SurfaceTokenRecord, TurnFacts, VerbOutcome,
} from '@olympus/memory-core';
import type {
  ApprovalRecord, DeliveryAckRequest, DeliveryAckResponse, EngineReadResult, IngestRequest,
  IngestResponse, ManageOperation, ManageResult, NeedsYouItem, StatusInProgress,
  StatusSourceEntry, StatusSpendingEntry,
} from './api-types.ts';

export interface EngineGate {
  buildCallerContext(token: SurfaceTokenRecord, turn: TurnFacts): CallerContext;
  mintEngineBackgroundReadScope(): ReadScope;
  listApprovals(): Promise<readonly ApprovalRecord[]>;
  getApproval(approvalId: string): Promise<ApprovalRecord | null>;
  decideApproval(id: string, decision: 'approve' | 'deny', channel: ApprovalDecisionChannel, callerToken: SurfaceTokenRecord): Promise<ApprovalRecord>;
  acknowledgeDelivery(deliveryId: string, ack: DeliveryAckRequest, callerToken: SurfaceTokenRecord): Promise<DeliveryAckResponse>;
}

export interface EngineVerbs {
  list(input: ListInput, caller: CallerContext): Promise<VerbOutcome<ListResult>>;
  read(input: ReadInput, caller: CallerContext): Promise<VerbOutcome<EngineReadResult>>;
  search(input: SearchInput, caller: CallerContext): Promise<VerbOutcome<SearchResult>>;
  answer(input: AnswerInput, caller: CallerContext): Promise<VerbOutcome<AnswerResult>>;
  manage?(operation: ManageOperation, caller: CallerContext, callId?: string): Promise<VerbOutcome<ManageResult>>;
}

export interface EngineQueue {
  start(backgroundScope: ReadScope): Promise<void> | void;
  stop(): Promise<void> | void;
  getInProgress(): Promise<StatusInProgress> | StatusInProgress;
}

export interface EngineIngestHandler {
  ingest(request: IngestRequest, callerToken: SurfaceTokenRecord): Promise<IngestResponse>;
}

export interface EngineStatusCollector {
  getSources?(): Promise<readonly StatusSourceEntry[]>;
  getNeedsYou?(): Promise<readonly NeedsYouItem[]>;
  getSpending?(): Promise<readonly StatusSpendingEntry[]>;
}

export interface UnsandboxedShellObservation {
  readonly detected: boolean;
  readonly detail: string;
}

export interface EngineDependencies {
  readonly openStore: () => Promise<Store>;
  readonly credentials: CredentialStore;
  readonly gate: EngineGate;
  readonly verbs: EngineVerbs;
  readonly queue?: EngineQueue;
  readonly models?: ModelRouter;
  readonly ingest?: EngineIngestHandler;
  readonly statusCollector?: EngineStatusCollector;
  readonly onBackgroundScope?: (scope: ReadScope) => void;
  readonly inspectUnsandboxedShell?: () => Promise<UnsandboxedShellObservation>;
}
