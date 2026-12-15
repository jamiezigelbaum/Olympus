// Internal contracts between modules inside `@olympus/olympus`

import type {
  AnswerInput,
  AnswerResult,
  ApprovalDecisionChannel,
  ApprovalPromptRef,
  ApprovedLimitRaises,
  CallerContext,
  ConnectorFetchedOriginal,
  Limits,
  ListInput,
  ListResult,
  OwnerRuleChange,
  ReadInput,
  ReadScope,
  ScopedItemOriginal,
  SearchInput,
  SearchResult,
  Store,
  SurfaceTokenRecord,
  TurnFacts,
  VerbOutcome,
  Verbs,
} from '@olympus/memory-core';
import type {
  ApiErrorCode,
  ApprovalCheckRequest,
  ApprovalKind,
  ApprovalRecord,
  DeliveryAckRequest,
  DeliveryAckResponse,
  EngineReadResult,
  ManageOperation,
  ManageResult,
  NeedsYouItem,
  SignInSecretRequest,
  StatusModelConfig,
  StatusSourceEntry,
  StatusSpendingEntry,
} from './engine/api-types.ts';

export type {
  DeleteOwnerRuleChange,
  OwnerRuleChange,
  SetOwnerRuleChange,
  UndoOwnerRuleChange,
} from '@olympus/memory-core';

export interface OwnerRuleAppliedResult {
  readonly status: 'applied';
  readonly affected_item_count: number;
  readonly change_id: string;
  readonly rule_id?: string;
}

export interface OwnerRuleNeedsApprovalResult {
  readonly status: 'needs_approval';
  readonly approval_id: string;
}

export interface OwnerRuleRefusedResult {
  readonly status: 'refused';
  readonly reason: string;
}

export type OwnerRuleApplyResult =
  | OwnerRuleAppliedResult
  | OwnerRuleNeedsApprovalResult
  | OwnerRuleRefusedResult;

export interface OwnerRuleWriter {
  apply(
    change: OwnerRuleChange,
    caller: CallerContext,
    tap?: TapProof,
  ): Promise<OwnerRuleApplyResult>;
}

// --- Engine meeting places (Amendment 11) ---

export interface UnlockFacts {
  readonly unlocked: boolean;
  readonly fresh_touch: boolean;
}

export interface GateCaller {
  readonly token: SurfaceTokenRecord;
  readonly turn: TurnFacts | null;
  readonly unlock: UnlockFacts;
}

export interface ExportedOriginal {
  readonly item_id: string;
  readonly filename: string;
  readonly mime_type: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly secure: boolean;
}

export type OriginalBinaryFetcher = (
  record: ScopedItemOriginal,
) => Promise<ConnectorFetchedOriginal | null>;

export interface Gate {
  list(caller: GateCaller, input: ListInput): Promise<VerbOutcome<ListResult>>;
  read(caller: GateCaller, input: ReadInput): Promise<VerbOutcome<EngineReadResult>>;
  search(caller: GateCaller, input: SearchInput): Promise<VerbOutcome<SearchResult>>;
  answer(caller: GateCaller, input: AnswerInput): Promise<VerbOutcome<AnswerResult>>;
  exportOriginal?(caller: GateCaller, itemId: string): Promise<ExportedOriginal>;
  manage(
    caller: GateCaller,
    operation: ManageOperation,
    callId?: string,
  ): Promise<VerbOutcome<ManageResult>>;
  checkApproval(
    caller: GateCaller,
    request: ApprovalCheckRequest,
  ): Promise<ApprovalPromptRef | null>;
  listApprovals(caller: GateCaller): Promise<readonly ApprovalRecord[]>;
  getApproval(caller: GateCaller, approvalId: string): Promise<ApprovalRecord | null>;
  decideApproval(
    caller: GateCaller,
    approvalId: string,
    decision: 'approve' | 'deny',
    channel: ApprovalDecisionChannel,
  ): Promise<ApprovalRecord>;
  acknowledgeDelivery(
    caller: GateCaller,
    deliveryId: string,
    ack: DeliveryAckRequest,
  ): Promise<DeliveryAckResponse>;
  needsYou(caller: GateCaller): Promise<readonly NeedsYouItem[]>;
}

export interface GateEngineDeps {
  readonly store: Store;
  readonly dataDir: string;
  readonly dashboardBaseUrl: string;
  readonly verbs: Verbs;
  readonly policy: PolicyReader;
  readonly executors: readonly ManageExecutor[];
  readonly limits: Limits;
  readonly nowMs: () => number;
  readonly fetchOriginal?: OriginalBinaryFetcher;
}

export interface GateModule {
  mintEngineBackgroundReadScope(): ReadScope;
  createGate(engine: GateEngineDeps): Gate;
}

export type TapProof = 'none' | 'given' | 'check';

export type ManageExecution =
  | { readonly status: 'settled'; readonly outcome: VerbOutcome<ManageResult> }
  | { readonly status: 'no_tap_needed' }
  | {
      readonly status: 'needs_tap';
      readonly kind: ApprovalKind;
      readonly summary: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    };

export interface ManageExecutor {
  handles(operation: ManageOperation): boolean;
  execute(
    operation: ManageOperation,
    caller: CallerContext,
    tap: TapProof,
    callId?: string,
  ): Promise<ManageExecution>;
}

export type SecureSendMode = 'send_it' | 'ask_me_first';

export interface EnginePolicy {
  readonly version: 1;
  readonly policy_prompt: string;
  readonly secure_send_mode: SecureSendMode;
  readonly owner_direct_send_target: string | null;
  readonly spending_caps_microusd: Readonly<Record<string, number>>;
  readonly approved_limit_raises: ApprovedLimitRaises;
  readonly updated_at: number;
}

export interface PolicyReader {
  get(): EnginePolicy;
}

export type {
  IngestEnvelope,
  IngestHandler,
  IngestItemError,
  IngestResponse,
} from '@olympus/memory-core';

export interface StatusParts {
  sources(): Promise<readonly StatusSourceEntry[]>;
  spending(): Promise<readonly StatusSpendingEntry[]>;
  downloadingModels(): Promise<number>;
  estimatedRemainingMs(): Promise<number | null>;
  modelConfig?(): Promise<StatusModelConfig>;
}

export interface SignInOpenInput {
  readonly token: string;
}

export type SignInOpenOutcome =
  | {
      readonly kind: 'redirect';
      readonly location: string;
      readonly cookie_value: string;
      readonly expires_at: number;
    }
  | { readonly kind: 'refused' };

export interface SignInCallbackInput {
  readonly state: string;
  readonly cookie: string | null;
  readonly code?: string;
  readonly error?: string;
}

export type SignInCallbackOutcome = 'done' | 'refused';

export interface SignInDoor {
  openSignIn(input: SignInOpenInput): Promise<SignInOpenOutcome>;
  completeCallback(input: SignInCallbackInput): Promise<SignInCallbackOutcome>;
  storeSecret(request: SignInSecretRequest): Promise<void>;
}

export class EngineApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly httpStatus: number;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    codeOrOpts:
      | ApiErrorCode
      | {
          readonly code: ApiErrorCode;
          readonly status: number;
          readonly message: string;
          readonly detail?: Readonly<Record<string, unknown>>;
        },
    message?: string,
    detail?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions,
  ) {
    const isObj = typeof codeOrOpts === 'object';
    super(isObj ? codeOrOpts.message : (message ?? codeOrOpts), isObj ? undefined : options);
    this.name = 'EngineApiError';
    this.code = isObj ? codeOrOpts.code : codeOrOpts;
    const status = isObj ? codeOrOpts.status : 0;
    this.status = status;
    this.httpStatus = status;
    const d = isObj ? codeOrOpts.detail : detail;
    if (d !== undefined) this.detail = d;
  }
}
