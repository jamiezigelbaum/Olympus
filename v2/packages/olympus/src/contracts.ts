// Internal contracts between modules inside `@olympus/olympus` (freeze review A.7, Amendment 11).
// Holds types and the one `EngineApiError` class — no other implementation.
//
// `olympus/src/privacy/` (lane L13) resolves what an owner rule means and calls
// `OwnerRuleWriter.apply(change, caller)`.
// `olympus/src/gate/` (lane L12) implements `OwnerRuleWriter`, `Gate`, and `GateModule`, and is
// the sole runtime caller of the Store's owner-rule write methods (enforced by check-boundaries rule 3).

import type {
  AnswerInput,
  AnswerResult,
  ApprovalDecisionChannel,
  ApprovalPromptRef,
  ApprovedLimitRaises,
  CallerContext,
  Limits,
  ListInput,
  ListResult,
  ReadInput,
  ReadScope,
  SearchInput,
  SearchResult,
  SurfaceTokenRecord,
  TurnFacts,
  UpsertOwnerRuleInput,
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
  IngestResponse,
  ManageOperation,
  ManageResult,
  NeedsYouItem,
  StatusSourceEntry,
  StatusSpendingEntry,
} from './engine/api-types.ts';

/** Set or replace an owner rule (including a single-item rule with `target_kind: 'item'`). */
export interface SetOwnerRuleChange {
  readonly kind: 'set_rule';
  readonly rule: UpsertOwnerRuleInput;
  readonly summary?: string;
}

/** Delete an existing owner rule by id (e.g. returning a grouping to "Judge each item"). */
export interface DeleteOwnerRuleChange {
  readonly kind: 'delete_rule';
  readonly rule_id: string;
  readonly summary?: string;
}

/** Undo a previously recorded owner-rule change (by id, or the latest undoable change when omitted). */
export interface UndoOwnerRuleChange {
  readonly kind: 'undo';
  readonly change_id?: string;
  readonly summary?: string;
}

/** Discriminated union of owner-rule mutations accepted by `OwnerRuleWriter.apply`. */
export type OwnerRuleChange = SetOwnerRuleChange | DeleteOwnerRuleChange | UndoOwnerRuleChange;

export interface OwnerRuleAppliedResult {
  readonly status: 'applied';
  readonly affected_item_count: number;
  readonly change_id: string;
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

/**
 * Seam between `olympus/src/privacy/` (caller) and `olympus/src/gate/` (implementer).
 *
 * Semantics (freeze review A.7):
 * - A change that can lower a level (a rule setting Private, deleting a rule that holds
 *   items at Secure or Secret, or undoing a raise) returns `{ status: 'needs_approval', approval_id }`
 *   until the owner's tap is recorded.
 * - A change that only raises applies at once on a host-vouched owner turn and returns
 *   `{ status: 'applied', affected_item_count, change_id }`.
 * - Non-owner or otherwise disallowed callers receive `{ status: 'refused', reason }`.
 */
export interface OwnerRuleWriter {
  apply(change: OwnerRuleChange, caller: CallerContext): Promise<OwnerRuleApplyResult>;
}

// --- Engine meeting places (Amendment 11) ---

/** What the engine itself verified about the dashboard session on this request. Both false for a token that is not the dashboard's. */
export interface UnlockFacts {
  readonly unlocked: boolean;
  readonly fresh_touch: boolean;
}

/** Everything the gate is told about a caller. The engine fills it and decides nothing from it. */
export interface GateCaller {
  readonly token: SurfaceTokenRecord;
  /** As the request gave it, unedited. null when the route carries no turn and the engine can vouch for none. */
  readonly turn: TurnFacts | null;
  readonly unlock: UnlockFacts;
}

/**
 * Seam between the engine (caller) and `olympus/src/gate/` (lane L12, implementer).
 * The engine calls `Gate` and nothing else on an owner-facing route.
 *
 * Rules (Amendment 11):
 * - Every method takes the caller, and no method returns owner data without one.
 * - The gate is the one place that decides who the owner is and whether a tap came with a request;
 *   `CallerContext` is built inside it.
 * - A caller who is not the owner gets each method's empty answer (no items, no approvals, `null`),
 *   never an error that tells "not allowed" from "nothing there".
 * - The gate does not take the verbs per call; it is built with them.
 */
export interface Gate {
  list(caller: GateCaller, input: ListInput): Promise<VerbOutcome<ListResult>>;
  read(caller: GateCaller, input: ReadInput): Promise<VerbOutcome<EngineReadResult>>;
  search(caller: GateCaller, input: SearchInput): Promise<VerbOutcome<SearchResult>>;
  answer(caller: GateCaller, input: AnswerInput): Promise<VerbOutcome<AnswerResult>>;
  /**
   * Execute a management operation under the gate (Amendments 11 & 15).
   *
   * Target-by-name rules (Amendment 15):
   * 1. For each target a caller gives the id or the name, never both (`bad_request`).
   * 2. The gate resolves a name before any executor is called, through `Verbs.resolveNames`, which
   *    is the same code that resolves `conversation_query`. One resolver.
   * 3. A match on the whole name, ignoring case and accents, wins. Otherwise the only match wins.
   *    A candidate marked `possibly_same` never wins on its own.
   * 4. No match, or several: nothing changes, and the result carries `candidates` and a summary
   *    that says so. The agent asks him or calls again with an id.
   * 5. An executor only ever receives ids. The summary of a change made through a name names what
   *    it resolved to.
   * 6. A source is named by its id, and the tool table's description lists the ids from the registry.
   */
  manage(
    caller: GateCaller,
    operation: ManageOperation,
    callId?: string,
  ): Promise<VerbOutcome<ManageResult>>;
  /**
   * Ask whether a call would be held for the owner's tap now (Amendment 13).
   *
   * Rules:
   * 1. One function in the gate decides, from the caller, the request and the state now, whether a
   *    call flows, is held for his tap, or is refused. `read`, `answer`, `manage` and
   *    `checkApproval` all call that one function.
   * 2. The check reads no content and returns none, changes nothing but an approval's own record,
   *    counts nothing toward any limit, and writes no line that says something was sent.
   * 3. Held: it returns the pending approval for this request's hash and this caller, and creates
   *    it when there is none. There is one pending approval for a hash and a caller.
   * 4. Flows, refused, or not the owner: `null`.
   * 5. The request's hash comes from one function over the verb and its input with `call_id` left
   *    out. The check and the call use the same function. The caller is the token's id and the
   *    turn's `session_id`.
   * 6. An approved approval is used by one call: the first with its hash and caller.
   * 7. The check grants nothing. The call decides again when it runs.
   * 8. For `answer`, whose length is not known before it is written, the check returns only an
   *    approval that a held answer already has.
   */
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
}

/** Dependencies the engine hands to `GateModule.createGate` when building the gate. */
export interface GateEngineDeps {
  readonly verbs: Verbs;
  readonly policy: PolicyReader;
  /** The engine's own settings: status, doctor, the dashboard link, limits, policy, secure-agent tokens. */
  readonly settings: ManageExecutor;
  readonly limits: Limits;
  readonly nowMs: () => number;
}

/** Startup seam implemented by `olympus/src/gate/` (lane L12) to mint the engine's one background scope and create `Gate`. */
export interface GateModule {
  /** Minted once, before the queue is built. */
  mintEngineBackgroundReadScope(): ReadScope;
  createGate(engine: GateEngineDeps): Gate;
}

/**
 * Whether the owner's tap has been proved for this management call:
 * - `'none'`: before approval or fresh touch;
 * - `'given'`: once approved or freshly touched;
 * - `'check'`: dry check only — writes nothing and reports `needs_tap` or `no_tap_needed` (Amendment 13).
 */
export type TapProof = 'none' | 'given' | 'check';

/**
 * Outcome of attempting a management change inside a `ManageExecutor`.
 * With `tap: 'none'`, a change requiring the owner's tap writes nothing and returns `needs_tap`.
 * With `tap: 'check'`, it writes nothing whatever the answer and returns `needs_tap` or `no_tap_needed` (Amendment 13).
 */
export type ManageExecution =
  | { readonly status: 'settled'; readonly outcome: VerbOutcome<ManageResult> }
  | { readonly status: 'no_tap_needed' }
  | {
      readonly status: 'needs_tap';
      readonly kind: ApprovalKind;
      readonly summary: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    };

/**
 * Seam for carrying out a management change (implemented by the engine for its own settings and by other lanes for their domains).
 *
 * Rules (Amendments 11 & 13):
 * - The gate calls an executor only after it has decided who is asking.
 * - Whether a change, from the value held now, needs the owner's tap is decided by the executor
 *   inside the same serialized write as the change; with `tap: 'none'` it then writes nothing and
 *   returns `needs_tap`.
 * - With `tap: 'check'`, `execute` writes nothing whatever the answer, and returns `needs_tap` or
 *   `no_tap_needed` from the same function that decides inside its write.
 * - The gate turns `needs_tap` into an approval bound to the request and calls again with `'given'`
 *   when that request returns approved or with a fresh dashboard touch. One approval covers one call.
 * - An executor never looks at a surface, a cookie or a token.
 */
export interface ManageExecutor {
  /** Exactly one executor handles each action and op; the gate refuses an operation none handles. */
  handles(operation: ManageOperation): boolean;
  /**
   * With `tap: 'check'`, writes nothing whatever the answer and returns `needs_tap` or
   * `no_tap_needed` from the same function that decides inside its write (Amendment 13).
   */
  execute(
    operation: ManageOperation,
    caller: CallerContext,
    tap: TapProof,
    callId?: string,
  ): Promise<ManageExecution>;
}

/** Owner's Secure send setting in `policy.json` (`'send_it'` or `'ask_me_first'`). */
export type SecureSendMode = 'send_it' | 'ask_me_first';

/**
 * The owner's policy (`policy.json`), read across lanes through `PolicyReader`.
 * Writing stays the engine's.
 */
export interface EnginePolicy {
  readonly version: 1;
  readonly policy_prompt: string;
  readonly secure_send_mode: SecureSendMode;
  readonly owner_direct_send_target: string | null;
  readonly spending_caps_microusd: Readonly<Record<string, number>>;
  readonly approved_limit_raises: ApprovedLimitRaises;
  readonly updated_at: number;
}

/** Read-only interface to the owner's policy (`policy.json`). Writing stays the engine's. */
export interface PolicyReader {
  get(): EnginePolicy;
}

/** Seam for pushed batches on `/v1/ingest`. The engine checks the envelope and size, then hands the batch here. */
export interface IngestHandler {
  /** The batch arrives unchecked; the handler's first step is the connector spine's one batch validator. */
  ingest(
    envelope: { readonly account_id: string; readonly source: string; readonly part: string },
    batch: unknown,
    token: SurfaceTokenRecord,
  ): Promise<IngestResponse>;
}

/** Seam for `/v1/status` projections not owned by `Queue.status()` or `ModelRouter`. */
export interface StatusParts {
  sources(): Promise<readonly StatusSourceEntry[]>;
  needsYou(): Promise<readonly NeedsYouItem[]>;
  spending(): Promise<readonly StatusSpendingEntry[]>;
  downloadingModels(): Promise<number>;
  estimatedRemainingMs(): Promise<number | null>;
}

/**
 * Typed error the engine can map without reading its message.
 * The gate, an executor, and a handler throw it; the engine maps `code` to the HTTP status.
 * Anything else thrown is `internal_error` with a fixed message, and the thrown text goes to the log only.
 */
export class EngineApiError extends Error {
  readonly code: ApiErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    code: ApiErrorCode,
    message: string,
    detail?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'EngineApiError';
    this.code = code;
    if (detail !== undefined) {
      this.detail = detail;
    }
  }
}
