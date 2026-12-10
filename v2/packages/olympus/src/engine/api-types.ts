// Engine local loopback HTTP API types (`/v1/*`, Plan 5.2, 6, 11.8, 11.10, 11.11, Amendments 44, 46).
// Reuses all verb and domain types from `@olympus/memory-core`; never restates them.

import type {
  AccountStatus,
  AnswerInput,
  AnswerResult,
  ApprovalDecisionChannel,
  ApprovalPromptRef,
  AttachmentSummary,
  DirectSendHandoff,
  DisambiguationCandidate,
  IngestEnvelope,
  ItemFilter,
  Level,
  LimitName,
  LimitsResponse,
  ListInput,
  ListResult,
  ModelJobAssignment,
  NormalizedBatch,
  OwnerRule,
  OwnerRuleTargetKind,
  ReadInput,
  ReadOrder,
  ReadResult,
  ResolvedLimitEntry,
  SearchInput,
  SearchResult,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';

import type { SecureSendMode } from '../contracts.ts';

export type {
  ApprovalDecisionChannel,
  AttachmentSummary,
  ItemFilter,
  LimitsResponse,
  ReadOrder,
  SecureSendMode,
};

// --- Canonical /v1 route paths ---

export const ENGINE_V1_ROUTES = {
  verbList: '/v1/verbs/list',
  verbRead: '/v1/verbs/read',
  verbSearch: '/v1/verbs/search',
  verbAnswer: '/v1/verbs/answer',
  manage: '/v1/manage',
  approvals: '/v1/approvals',
  approvalCheck: '/v1/approvals/check',
  approvalById: '/v1/approvals/:approval_id',
  approvalDecide: '/v1/approvals/:approval_id/decide',
  deliveryAck: '/v1/delivery/:delivery_id/ack',
  ingest: '/v1/ingest',
  /**
   * `GET /v1/limits`, rule `surface` (any token not revoked, no turn; L0 Amendment 46, part 1).
   * The engine answers `LimitsResponse` from the limits it loaded at step 1 of its startup order;
   * the gate is not asked; the reply holds limit names and numbers and nothing of the owner's.
   */
  limits: '/v1/limits',
  /**
   * `GET /v1/status`, dashboard only (rule `dashboard`; L0 Amendment 46, part 2).
   * Answers the bare `StatusResponse`, which is the `data` of the gate's status result for that
   * unlocked session; no surface client calls it. Surfaces and the CLI ask `manage` with
   * `{ action: 'status' }` and their turn.
   */
  status: '/v1/status',
  health: '/v1/health',
  unlockStatus: '/v1/unlock/status',
  unlockChallenge: '/v1/unlock/challenge',
  unlockVerifyPasskey: '/v1/unlock/verify-passkey',
  unlockVerifyPhrase: '/v1/unlock/verify-phrase',
  unlockRedeemLink: '/v1/unlock/redeem-link',
  unlockRevoke: '/v1/unlock/revoke',
  /**
   * `GET /v1/sign-in/open`, no bearer (L0 Amendment 46, part 4).
   * Its only authority is one open token made with the sign-in that an approved `connect_source`
   * began, used once, ended with that approval and with the process; it answers a redirect to the
   * provider's sign-in address and sets one cookie holding a random value kept with the sign-in
   * that names nothing; anything else gets the fixed page, no outbound request and no write.
   */
  signInOpen: '/v1/sign-in/open',
  /**
   * `GET /v1/sign-in/callback`, no bearer (L0 Amendments 44, 46).
   * Answered only to a request that carries the cookie set by `GET /v1/sign-in/open` for that
   * sign-in and the single-use `state` of that sign-in begun by an approved `connect_source`,
   * ended with that approval and with the process; anything else gets one fixed page, no outbound
   * request and no write. The query is never logged or echoed; the reply carries no value from the
   * request, the provider or an error.
   */
  signInCallback: '/v1/sign-in/callback',
  /**
   * `POST /v1/sign-in/secret`, rule `dashboard_or_cli`, never a surface token (L0 Amendment 44).
   * Body is `SignInSecretRequest`; reply is `SignInSecretResponse` (`{ ok: true }`). Values are
   * stored only through the credential store and appear in no reply and no log line.
   */
  signInSecret: '/v1/sign-in/secret',
} as const;

// --- Shared error envelope ---

export type ApiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'bad_request'
  | 'unlock_required'
  | 'fresh_touch_required'
  | 'approval_required'
  | 'spending_cap_reached'
  | 'rate_limited'
  | 'engine_unavailable'
  | 'internal_error';

export interface ApiErrorResponse {
  readonly ok: false;
  readonly error: {
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  };
}

// --- /v1/verbs/{list,read,search,answer} ---
// Wire requests carry TurnFacts only (freeze review C.1). Surface identity, token id,
// and is_secure_model_agent come strictly from the authenticated bearer token (SurfaceTokenRecord).
// Each verb carries its single canonical `call_id` inside `input`.

export interface VerbListRequest {
  readonly input: ListInput;
  readonly turn: TurnFacts;
}
export type VerbListResponse = VerbOutcome<ListResult>;

export interface VerbReadRequest {
  readonly input: ReadInput;
  readonly turn: TurnFacts;
}
/**
 * Host-only wire result for `/v1/verbs/read` (L0 Amendments 40, 46).
 * In a read reply that carries `direct_send_handoff`, the handed-over items' entries say
 * `send_not_confirmed` and the reply has no `direct_send` receipt. The surface sends,
 * acknowledges via `/v1/delivery/:delivery_id/ack` and gives the model the acknowledgement's
 * `result`, or, when it cannot acknowledge, the read's reply with `direct_send_handoff` removed;
 * it composes nothing (Amendment 40 stands).
 */
export interface EngineReadResult extends ReadResult {
  readonly direct_send_handoff?: DirectSendHandoff;
}
export type VerbReadResponse = VerbOutcome<EngineReadResult>;

export interface VerbSearchRequest {
  readonly input: SearchInput;
  readonly turn: TurnFacts;
}
export type VerbSearchResponse = VerbOutcome<SearchResult>;

export interface VerbAnswerRequest {
  readonly input: AnswerInput;
  readonly turn: TurnFacts;
}
export type VerbAnswerResponse = VerbOutcome<AnswerResult>;

// --- /v1/manage/* (Plan 5.2: single tagged union for both Arm A and Arm B of M0 test 6) ---

export type ManageStatusOp = {
  readonly action: 'status';
  readonly detail?: 'summary' | 'full';
};

export type ManageDoctorOp = {
  readonly action: 'doctor';
  readonly fix?: boolean;
};

export type ManageSetupOp = {
  readonly action: 'setup';
  readonly op:
    | 'connect_source'
    | 'disconnect_source'
    | 'sync_now'
    | 'open_dashboard_link'
    | 'set_limit'
    | 'set_policy'
    | 'continue_spending_cap';
  readonly source?: string;
  readonly account_id?: string;
  readonly limit_name?: LimitName;
  readonly limit_value?: number;
  readonly policy_prompt?: string;
  readonly secure_send_mode?: SecureSendMode;
  readonly bucket?: string;
  readonly new_daily_cap_microusd?: number;
};

export type ManagePrivacyOp = {
  readonly action: 'privacy';
  readonly op: 'set_item_level' | 'set_rule' | 'remove_rule' | 'inspect_item' | 'list_rules';
  readonly item_id?: string;
  /** An item's title (Amendment 15; mutually exclusive with `item_id`). */
  readonly item?: string;
  readonly level?: Level;
  readonly target_kind?: OwnerRuleTargetKind;
  readonly target_id?: string;
  /** The name of the rule's target, with `target_kind` (Amendment 15; mutually exclusive with `target_id`). */
  readonly target?: string;
  readonly rule_id?: string;
  /**
   * `op: 'list_rules'` only (Amendment 41): the page size, `LIST_DEFAULT_LIMIT` when absent, refused
   * above `LIST_MAX_LIMIT`.
   */
  readonly limit?: number;
  /** `op: 'list_rules'` only (Amendment 41): the `next_cursor` of the page before. */
  readonly cursor?: string;
};

export type ManageUndoOp = {
  readonly action: 'undo';
  readonly change_id?: string;
};

/**
 * Tagged union of management operations (Plan 5.2, Amendment 15).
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
export type ManageOperation =
  | ManageStatusOp
  | ManageDoctorOp
  | ManageSetupOp
  | ManagePrivacyOp
  | ManageUndoOp;

export type ManageAction = ManageOperation['action'];

export interface ManageRequest {
  readonly operation: ManageOperation;
  readonly turn: TurnFacts;
  readonly call_id?: string;
}

export interface DoctorCheck {
  readonly name: string;
  readonly status: 'ok' | 'warn' | 'fail';
  readonly message: string;
}

/**
 * Closed next-step union for a source sign-in on a `setup` management result
 * (L0 Amendments 44, 46).
 * `open_address` carries the engine's own open address (`/v1/sign-in/open`), never the provider's,
 * so the app's id, the sign-in's `state` and its challenge reach no reply and no model.
 */
export type SignInStep =
  | { readonly kind: 'open_address'; readonly address: string }
  | { readonly kind: 'show_code'; readonly form: 'qr' | 'code'; readonly code: string }
  | { readonly kind: 'owner_step'; readonly step: 'app_registration_at_terminal' }
  | { readonly kind: 'done' };

export type ManageResult =
  | {
      readonly action: 'status';
      readonly summary: string;
      readonly data: StatusResponse;
    }
  | {
      readonly action: 'doctor';
      readonly summary: string;
      readonly checks: readonly DoctorCheck[];
      readonly passkeys: readonly PasskeySummary[];
    }
  | {
      readonly action: 'setup';
      readonly summary: string;
      readonly change_id?: string;
      readonly dashboard_url?: string;
      readonly approval_required?: ApprovalPromptRef;
      readonly candidates?: readonly DisambiguationCandidate[];
      /** Typed next step for a source sign-in (L0 Amendment 44). */
      readonly sign_in?: SignInStep;
      /** Open detail bag; never carries an address, a code or a secret (L0 Amendment 44). */
      readonly detail?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly action: 'privacy';
      readonly summary: string;
      readonly change_id?: string;
      readonly rules?: readonly OwnerRule[];
      /** More rules follow (`op: 'list_rules'`, Amendment 41); absent on the last page. */
      readonly next_cursor?: string;
      readonly approval_required?: ApprovalPromptRef;
      readonly candidates?: readonly DisambiguationCandidate[];
      readonly detail?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly action: 'undo';
      readonly summary: string;
      readonly undone_change_id?: string;
      readonly approval_required?: ApprovalPromptRef;
    };

export type ManageResponse = VerbOutcome<ManageResult>;

// --- /v1/approvals/* (Plan 6, 11.8, 11.11, R18) ---

export type ApprovalKind =
  | 'send_secure'
  | 'lower_level'
  | 'connect_source'
  | 'continue_spending_cap'
  | 'raise_privacy_limit'
  | 'scheduled_job_grant'
  | 'switch_to_send_it';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalRecord {
  readonly approval_id: string;
  readonly kind: ApprovalKind;
  readonly status: ApprovalStatus;
  readonly request_hash: string;
  readonly caller_label: string;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly created_at: number;
  readonly expires_at: number;
  readonly decided_at: number | null;
  readonly decided_by?: ApprovalDecisionChannel;
}

export interface ListApprovalsResponse {
  readonly approvals: readonly ApprovalRecord[];
}

export interface GetApprovalResponse {
  readonly approval: ApprovalRecord;
}

/**
 * Approval decision request (freeze review C.3 & C.4).
 * The engine refuses any `channel` not listed in the authenticated token's `approval_channels`.
 * Dashboard unlock sessions travel exclusively via the HTTP session cookie, never as a JSON field.
 */
export interface DecideApprovalRequest {
  readonly decision: 'approve' | 'deny';
  readonly channel: ApprovalDecisionChannel;
  readonly turn?: TurnFacts;
}

export interface DecideApprovalResponse {
  readonly approval: ApprovalRecord;
}

/** The call a surface is about to make, exactly as it will make it (Amendment 13). */
export type ApprovalCheckRequest =
  | { readonly verb: 'read'; readonly input: ReadInput; readonly turn: TurnFacts }
  | { readonly verb: 'answer'; readonly input: AnswerInput; readonly turn: TurnFacts }
  | { readonly verb: 'manage'; readonly operation: ManageOperation; readonly turn: TurnFacts };

export interface ApprovalCheckResponse {
  /** Present when this call, by this caller, would be held for the owner's tap now. */
  readonly approval_required?: ApprovalPromptRef;
}

// --- /v1/delivery/:delivery_id/ack (Plan 6, P8, P11, L0 Amendment 46, part 3) ---

export interface DeliveryAckRequest {
  readonly status: 'sent' | 'failed';
  readonly error?: string;
  readonly parts_sent?: number;
  readonly turn?: TurnFacts;
}

/**
 * Closed list of refusal codes for `POST /v1/delivery/:delivery_id/ack` and
 * `Gate.acknowledgeDelivery` (L0 Amendment 46, part 3).
 * An acknowledgement the gate does not know, from another token, or after the record's time
 * (`TURN_FALLBACK_WINDOW_MS`) is refused with a code from this list (carried in
 * `EngineApiError.detail` as `{ reason: DeliveryAckRefusalCode }`) and changes nothing.
 */
export const DELIVERY_ACK_REFUSAL_CODES = {
  unknown_delivery: 'the gate holds no pending delivery record for this id',
  expired: 'the delivery record window has passed',
  caller_mismatch: 'the caller token does not match the token that received the handoff',
} as const;
export type DeliveryAckRefusalCode = keyof typeof DELIVERY_ACK_REFUSAL_CODES;

/**
 * Reply for `POST /v1/delivery/:delivery_id/ack` (L0 Amendment 46, part 3).
 * For `status: 'sent'`, `result` is the read's reply with the handed-over entries at
 * `sent_to_owner` and the `direct_send` receipt; for `status: 'failed'`, `result` is the read's
 * reply as it was (`send_not_confirmed`, no receipt). The surface sends, acknowledges and gives
 * the model this `result`, or, when it cannot acknowledge, the read's reply with the handoff
 * removed; it composes nothing (Amendment 40 stands).
 */
export interface DeliveryAckResponse {
  readonly acknowledged: true;
  readonly result: ReadResult;
}

// --- /v1/ingest (Plan 11.8, 11.10, R31, L0 Amendment 21) ---

export type {
  IngestEnvelope,
  IngestHandler,
  IngestItemError,
  IngestResponse,
} from '@olympus/memory-core';

export interface IngestRequest extends IngestEnvelope {
  readonly batch: NormalizedBatch;
}

// --- /v1/limits (L0 Amendment 46, part 1) ---
// `GET /v1/limits`, rule `surface` (any token not revoked, no turn). The engine answers
// `LimitsResponse` (re-exported from `@olympus/memory-core`) from the limits it loaded at step 1
// of its startup order; the gate is not asked; the reply holds limit names and numbers and nothing
// of the owner's.

// --- /v1/status (Plan 5.2, 10, 11.8, 13, L0 Amendment 46, part 2) ---
// `GET /v1/status` is dashboard only (rule `dashboard`) and answers the bare `StatusResponse`,
// which is the `data` of the gate's status result for that unlocked session; no surface client
// calls it. Surfaces and the CLI ask `manage` with `{ action: 'status' }` and their turn.

export type NeedsYouKind =
  | 'reconnect_source'
  | 'pending_approval'
  | 'spending_cap'
  | 'retry_model_download';

export interface NeedsYouItem {
  readonly id: string;
  readonly kind: NeedsYouKind;
  readonly title: string;
  readonly detail: string;
  readonly action_label: string;
  readonly target_id: string;
}

export interface StatusSourceEntry {
  readonly account_id: string;
  readonly source: string;
  readonly part: string;
  readonly display_name: string;
  readonly status: AccountStatus;
  readonly last_success_at: number | null;
  readonly item_count: number;
  readonly pending_extract: number;
  readonly pending_judge: number;
  readonly parked_failures: number;
}

export interface StatusSpendingEntry {
  readonly bucket: string;
  readonly day_utc: string;
  readonly spent_microusd: number;
  readonly cap_microusd: number | null;
  readonly cap_reached: boolean;
}

export interface StatusInProgress {
  readonly extracting: number;
  readonly judging: number;
  readonly embedding: number;
  readonly downloading_models: number;
  readonly estimated_remaining_ms: number | null;
}

export interface StatusResponse {
  readonly engine_version: string;
  readonly uptime_ms: number;
  readonly summary_line: string;
  readonly sources: readonly StatusSourceEntry[];
  readonly needs_you: readonly NeedsYouItem[];
  readonly in_progress: StatusInProgress;
  readonly spending: readonly StatusSpendingEntry[];
  readonly models: readonly ModelJobAssignment[];
  readonly limits: readonly ResolvedLimitEntry[];
  /** Tap-to-raise privacy limits whose limits.yaml value exceeded the owner-approved cap (freeze review F). */
  readonly unapproved_limit_raises?: readonly LimitName[];
}

// --- /v1/health (Plan 11.8, P16) ---

/**
 * The parts the engine starts after it answers (L0 Amendment 49), named from the start order written
 * beside `GateModule` (Amendment 43). A part added to that background start is a one-line amendment.
 */
export const ENGINE_PARTS = ['queue'] as const;
export type EnginePart = (typeof ENGINE_PARTS)[number];

export interface HealthResponse {
  readonly status: 'ok' | 'degraded' | 'starting';
  readonly ready_for_reads: boolean;
  readonly engine_version: string;
  readonly uptime_ms: number;
  readonly pid: number;
  readonly started_at: number;
  /**
   * The parts that failed to start (L0 Amendment 49): present only when `status` is `degraded`.
   * Codes only, never the text of an error; doctor names the same codes.
   */
  readonly failed_parts?: readonly EnginePart[];
}

// --- /v1/unlock/* (Plan 11.11, engine side only) ---

export type UnlockMethod = 'passkey' | 'phrase';

export interface PasskeySummary {
  readonly credential_id: string;
  readonly rp_id: string;
  readonly label: string;
  readonly created_at: number;
  readonly last_used_at: number | null;
}

export interface UnlockStatusResponse {
  readonly claimed: boolean;
  readonly unlocked: boolean;
  readonly fresh_touch: boolean;
  readonly session_expires_at: number | null;
  readonly fresh_touch_expires_at: number | null;
  readonly methods: readonly UnlockMethod[];
  readonly passkeys: readonly PasskeySummary[];
}

/**
 * WebAuthn challenge request (freeze review C.4).
 * The engine validates `origin` against its own allowlist and derives `rp_id` itself;
 * a caller may never supply `rp_id`.
 */
export interface UnlockChallengeRequest {
  readonly purpose: 'register' | 'authenticate' | 'fresh_touch';
  readonly origin: string;
  readonly label?: string;
}

export interface UnlockChallengeResponse {
  readonly challenge_id: string;
  readonly challenge: string;
  readonly rp_id: string;
  readonly options_json: string;
  readonly expires_at: number;
}

/** Unlock session always travels via HTTP session cookie, never in JSON (freeze review C.4). */
export interface UnlockVerifyPasskeyRequest {
  readonly challenge_id: string;
  readonly response_json: string;
  readonly label?: string;
}

/** Unlock session always travels via HTTP session cookie, never in JSON (freeze review C.4). */
export interface UnlockVerifyPhraseRequest {
  readonly purpose: 'setup' | 'authenticate' | 'fresh_touch';
  readonly phrase: string;
}

/**
 * Single-use dashboard link redemption (Plan 11.11).
 * A link never unlocks a browser on its own: the engine binds redemption to the HTTP session cookie
 * and returns `unlocked: false` when the browser has no active unlock session.
 */
export interface RedeemOneTimeLinkRequest {
  readonly token: string;
}

export interface RedeemOneTimeLinkResponse {
  readonly valid: boolean;
  readonly target_path?: string;
  readonly unlocked: boolean;
  readonly fresh_touch_required: boolean;
  readonly expires_at?: number;
}

export interface UnlockSessionResponse {
  readonly method: UnlockMethod;
  readonly created_at: number;
  readonly expires_at: number;
  readonly last_touch_at: number;
  readonly fresh_touch_expires_at: number;
}

/** Revokes the caller's cookie-bound unlock session (or all sessions when `all` is true). */
export interface UnlockRevokeRequest {
  readonly all?: boolean;
}

export interface UnlockRevokeResponse {
  readonly revoked: boolean;
}

// --- /v1/sign-in/* (L0 Amendments 44, 46) ---
// `GET /v1/sign-in/open` (no bearer): its only authority is one open token made with the sign-in
// that an approved `connect_source` began, used once, ended with that approval and with the
// process. It answers a redirect to the provider's sign-in address and sets one cookie holding a
// random value kept with the sign-in that names nothing; anything else gets the fixed page, no
// outbound request and no write.
// `GET /v1/sign-in/callback` (no bearer): answered only to a request that carries that cookie and
// the single-use `state` of that sign-in (consumed before any code exchange), ended with that
// approval and with the process. Anything else gets one fixed page, no outbound request and no
// write. The query is never logged or echoed; the reply is one of two fixed pages and carries no
// value from the request, the provider or an error.

/**
 * Request body for `POST /v1/sign-in/secret` (rule `dashboard_or_cli`, never a surface token;
 * L0 Amendment 44).
 * One member now (`oauth_app`); a pasted key joins this union with the first source that needs
 * one. The values are stored only through the credential store and appear in no reply and no
 * log line.
 */
export type SignInSecretRequest = {
  readonly kind: 'oauth_app';
  readonly source: string;
  readonly client_id: string;
  readonly client_secret?: string;
};

/**
 * Fixed reply for `POST /v1/sign-in/secret` (L0 Amendment 44).
 * Carries no value from the request or the credential store.
 */
export interface SignInSecretResponse {
  readonly ok: true;
}
