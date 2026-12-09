// Internal contracts between modules inside `@olympus/olympus`
// (freeze review A.7, Amendments 11, 43, 44, 46).
// Holds types and the one `EngineApiError` class — no other implementation.
//
// `olympus/src/privacy/` (lane L13) resolves what an owner rule means and calls
// `OwnerRuleWriter.apply(change, caller)`.
// `olympus/src/gate/` (lane L12) implements `OwnerRuleWriter`, `Gate`, and `GateModule`, and is
// the sole runtime caller of the Store's owner-rule write methods (enforced by check-boundaries rule 3).
// `olympus/src/sources/` (lane L16) implements `SignInDoor`.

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
  OwnerRuleChange,
  ReadInput,
  ReadScope,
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
 * Rules (Amendments 11, 43):
 * - Every method takes the caller, and no method returns owner data without one.
 * - The gate is the one place that decides who the owner is and whether a tap came with a request;
 *   `CallerContext` is built inside it.
 * - A caller who is not the owner gets each method's empty answer (no items, no approvals, empty
 *   list, `null`), never an error that tells "not allowed" from "nothing there".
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
  /**
   * Confirms or reports failure of a direct-send handoff (L0 Amendment 46, part 3).
   * - The only thing that ends a pending delivery record before its window
   *   (`TURN_FALLBACK_WINDOW_MS`). No other call, turn or session ends a record.
   * - For `status: 'sent'`, returns `{ acknowledged: true, result }` where `result` is the kept
   *   read reply with the handed-over entries at `sent_to_owner` and the `direct_send` receipt.
   * - For `status: 'failed'`, returns `{ acknowledged: true, result }` where `result` is the kept
   *   read reply as it was (`send_not_confirmed`, no receipt).
   * - Either way the record is removed, one audit line is written and counters move.
   * - An acknowledgement the gate does not know, from another token, or after the record's time is
   *   refused with `EngineApiError` carrying a `DeliveryAckRefusalCode` (`detail.reason`) and
   *   changes nothing.
   */
  acknowledgeDelivery(
    caller: GateCaller,
    deliveryId: string,
    ack: DeliveryAckRequest,
  ): Promise<DeliveryAckResponse>;
  /**
   * Items that need the owner's attention for `/v1/status` (Amendment 43).
   * Answered only to the owner like every owner-facing answer; any other caller gets an empty
   * list.
   */
  needsYou(caller: GateCaller): Promise<readonly NeedsYouItem[]>;
}

/**
 * Dependencies the engine hands to `GateModule.createGate` when building the gate
 * (Amendments 11, 43).
 */
export interface GateEngineDeps {
  readonly store: Store;
  readonly dataDir: string;
  readonly dashboardBaseUrl: string;
  readonly verbs: Verbs;
  readonly policy: PolicyReader;
  /**
   * All management executors, made by the engine from its made parts: the engine's own settings
   * executor (status, doctor, the dashboard link, limits, policy, secure-agent tokens) as one
   * entry alongside the other lanes' executors.
   */
  readonly executors: readonly ManageExecutor[];
  readonly limits: Limits;
  readonly nowMs: () => number;
}

/**
 * Startup seam implemented by `olympus/src/gate/` (lane L12) to mint the engine's one background
 * scope and create `Gate`.
 *
 * Engine startup order (Amendment 43):
 * - Nothing the engine is handed is built before the engine has loaded its limits, and nothing is
 *   built on first use.
 * - Every part that needs the limits, the store, the models, the queue, or the gate is handed to
 *   the engine as a function of them.
 * - The daemon calls each function once, in one written order:
 *   1. limits
 *   2. credentials
 *   3. store
 *   4. models (with the spend ledger over the store)
 *   5. the background scope (`mintEngineBackgroundReadScope`)
 *   6. extractors
 *   7. queue
 *   8. verbs
 *   9. settings
 *   10. executors and sign-in door (`SignInDoor`, Amendment 44)
 *   11. gate (`createGate`)
 *   12. ingest handler
 *   13. status parts
 * - A function that throws stops the start.
 * - One engine for a folder in one process: a second start on a folder this process already runs
 *   is refused with the same typed message as the folder's hold (`data_folder_locked`); the claim
 *   ends at `stop`.
 */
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
 * - A change that an approved call begins and a later call or callback finishes (a sign-in) has one
 *   end, `APPROVAL_EXPIRY_MS` after the call that began it, set once and never moved. Inside that
 *   time finishing it needs no second tap, and nothing else may be done under it. The approval is
 *   spent by the call that began it, and nothing asks about it afterwards (Amendment 51).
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

export type {
  IngestEnvelope,
  IngestHandler,
  IngestItemError,
  IngestResponse,
} from '@olympus/memory-core';

/** Seam for `/v1/status` projections not owned by `Queue.status()`, `ModelRouter`, or `Gate`. */
export interface StatusParts {
  sources(): Promise<readonly StatusSourceEntry[]>;
  spending(): Promise<readonly StatusSpendingEntry[]>;
  downloadingModels(): Promise<number>;
  estimatedRemainingMs(): Promise<number | null>;
}

/**
 * Query value forwarded from `GET /v1/sign-in/open` to `SignInDoor.openSignIn`
 * (L0 Amendment 46, part 4). Never logged or echoed.
 */
export interface SignInOpenInput {
  readonly token: string;
}

/**
 * Closed result of `SignInDoor.openSignIn` (L0 Amendment 46, part 4).
 * - `redirect`: the engine answers a redirect to `location` (the provider's sign-in address) and
 *   sets one cookie holding `cookie_value` (a random value kept with the sign-in that names
 *   nothing), bounded by `expires_at` (epoch ms).
 * - `refused`: the engine answers the fixed page, with no outbound request, no write and no
 *   cookie.
 */
export type SignInOpenOutcome =
  | {
      readonly kind: 'redirect';
      readonly location: string;
      readonly cookie_value: string;
      readonly expires_at: number;
    }
  | { readonly kind: 'refused' };

/**
 * Query and cookie values forwarded from `GET /v1/sign-in/callback` to
 * `SignInDoor.completeCallback` (L0 Amendments 44, 46). Never logged or echoed; a provider's
 * `error` is mapped to a closed code where it arrives and never returned in any reply.
 */
export interface SignInCallbackInput {
  readonly state: string;
  /** Random cookie value set by `GET /v1/sign-in/open` for this sign-in, or `null` when absent. */
  readonly cookie: string | null;
  readonly code?: string;
  readonly error?: string;
}

/**
 * Closed result of `SignInDoor.completeCallback` (L0 Amendment 44).
 * Selects one of two fixed pages and carries no value from the request, the provider or an error.
 */
export type SignInCallbackOutcome = 'done' | 'refused';

/**
 * Seam between the engine's `/v1/sign-in/*` routes (caller, lane L4) and `olympus/src/sources/`
 * (implementer, lane L16; L0 Amendments 44, 46).
 * Made once in the engine's startup order with the executors (Amendment 43).
 *
 * Rules:
 * - `openSignIn`: consumes the single-use open token made with the sign-in that an approved
 *   `connect_source` began (ended with that approval and with the process); returns
 *   `{ kind: 'redirect', location, cookie_value, expires_at }` where `location` is the provider's
 *   sign-in address and `cookie_value` is a random value kept with the sign-in that names nothing.
 *   Anything else returns `{ kind: 'refused' }` with no outbound request and no write.
 * - `completeCallback`: answered only when the request carries both the matching `cookie` set by
 *   `openSignIn` for that sign-in and the sign-in's single-use `state` (consumed before any token
 *   exchange), ended with that approval and with the process. Missing or mismatched `cookie`, or
 *   an unknown, used or expired `state`, returns `'refused'` with no outbound request and no
 *   write. The query and cookie are never logged or echoed; the outcome carries no value from the
 *   request, the provider or an error.
 * - `storeSecret`: stores the submitted values only through the credential store; they appear
 *   in no reply and no log line.
 */
export interface SignInDoor {
  openSignIn(input: SignInOpenInput): Promise<SignInOpenOutcome>;
  completeCallback(input: SignInCallbackInput): Promise<SignInCallbackOutcome>;
  storeSecret(request: SignInSecretRequest): Promise<void>;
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
