// Connector contract: SourceDescriptor, SourceHttpSpec, checkConnectorUrl, normalized item batch,
// connector context, typed HTTP errors, sign-in lifecycle, and spend reporting
// (Plan section 9, R23, R31, R34, R42, L0 Amendments 17, 18, 21, 43).

import type { LimitName, Limits } from '../limits.ts';
import type {
  ConversationKind,
  GroupingKind,
  IdentityKind,
  IdentityNameSource,
  ItemStatus,
  MediaKind,
  MessageKind,
  OwnerRuleTargetKind,
} from '../types.ts';

export interface ApiKeyPlacement {
  readonly in: 'header' | 'query';
  readonly name: string;
  readonly prefix?: string;
}

export type SourceAuthSpec =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'api_key';
      readonly label: string;
      readonly placement: ApiKeyPlacement;
      readonly help_url?: string;
    }
  | {
      readonly kind: 'oauth2';
      readonly authUrl: string;
      readonly tokenUrl: string;
      readonly revocationUrl?: string;
      readonly scopes: readonly string[];
      readonly pkce: boolean;
      readonly clientAuth: 'none' | 'header' | 'body';
      readonly extraAuthParams?: Readonly<Record<string, string>>;
      readonly dcr?: boolean;
    }
  | { readonly kind: 'custom_session'; readonly label: string };

export interface SourceCapabilities {
  readonly folders: boolean;
  readonly conversations: boolean;
  readonly labels: boolean;
  readonly senders: boolean;
  readonly media: boolean;
  readonly children: boolean;
}

/** Freshness schedule referencing named limits from limits.ts (never raw numbers, freeze review B.6). */
export type SourceFreshnessSpec =
  | {
      /**
       * The cadence counts from the end of a sync; an account that has never synced is due when
       * it is made (L0 Amendment 43).
       */
      readonly mode: 'interval';
      readonly intervalLimit: LimitName;
    }
  | {
      readonly mode: 'on_ask';
      readonly scheduledIntervalLimit?: LimitName;
    }
  | { readonly mode: 'push' };

export type SourceCostModel =
  | { readonly kind: 'free' }
  | {
      readonly kind: 'metered';
      readonly bucket: string;
      readonly daily_cap_limit_name?: LimitName;
    };

export interface SourcePartDescriptor {
  readonly partId: string;
  readonly displayName: string;
  readonly recordKind: MediaKind;
  readonly freshness: SourceFreshnessSpec;
  readonly costModel: SourceCostModel;
}

/**
 * A source whose data reaches Olympus through a helper program Olympus ships (L0 Amendment 17).
 *
 * A name the engine's table does not have is refused when the registry is built, and so is a
 * `handover` that `checkLocalRelPath(handover, false)` refuses. Only a source built into Olympus
 * may declare `local`.
 */
export interface SourceLocalSpec {
  /** The helper's name in the engine's one table of helpers. */
  readonly helper: string;
  /**
   * The one folder, relative to the helper's folder, where the helper hands over records and
   * media files it has not yet given to Olympus. `remove` works only inside it.
   */
  readonly handover: string;
}

/**
 * The hosts a source's requests may go to (L0 Amendment 21). Each entry is an origin:
 * `https://api.example.com`, or `https://*.example.net` for every host under a name.
 * `https` only, with one exception: an address on this machine written out whole with its port
 * (`http://127.0.0.1:8123`, `http://[::1]:8123`) may be `http`. Numbers only, never the name
 * `localhost`, never a pattern. An address on this machine or on a private network matches no
 * pattern and has to be written out whole, which only a built-in source may do.
 */
export interface SourceHttpSpec {
  /** Requests to these are signed with the account's stored sign-in. */
  readonly signed: readonly string[];
  /** Requests to these are sent with no sign-in (media hosts, public pages). */
  readonly open?: readonly string[];
}

/**
 * Declarative source descriptor (L0 Amendment 21).
 * `http` is optional for every source: a descriptor with no `http` has declared no origin, and
 * every `ctx.http` call it makes is `item_bad`.
 */
export interface SourceDescriptor {
  readonly sourceId: string;
  readonly displayName: string;
  readonly logoSvg: string;
  readonly auth: SourceAuthSpec;
  readonly http?: SourceHttpSpec;
  readonly capabilities: SourceCapabilities;
  readonly ruleGroupings: readonly OwnerRuleTargetKind[];
  readonly parts: readonly SourcePartDescriptor[];
  readonly local?: SourceLocalSpec;
}

// --- Normalized item batch (R31, R42, L0 Amendment 7) ---

/**
 * Sentinel value for `NormalizedSenderFact.forwarded_from` when a source flags a message as
 * forwarded without giving who originally sent it (for example, a messaging source that
 * exposes only a forwarded flag). The sender remains the forwarder and the origin is never
 * guessed. The one shared message formatter prints "forwarded" for this value.
 */
export const FORWARDED_ORIGIN_UNKNOWN = '[unknown]' as const;

export interface NormalizedSenderIdentity {
  readonly kind: IdentityKind;
  readonly value_norm: string;
  readonly display_name?: string | null;
  readonly name_source: IdentityNameSource;
  readonly is_shared?: boolean;
  /**
   * Present and not blank: the source says this identity is a stable id of the sender. The spine's
   * validation replaces a present reason with `explicit_link`, so the connector's or a client's words
   * stop there: not stored, not logged, not returned (L0 Amendment 42).
   */
  readonly link_reason?: string;
}

export interface NormalizedSenderFact {
  readonly identities: readonly NormalizedSenderIdentity[];
  readonly is_from_me: boolean;
  /**
   * Original author of a forwarded message when given by the source, or
   * `FORWARDED_ORIGIN_UNKNOWN` when the source reports only that the message was forwarded
   * without giving the origin (null/undefined when not forwarded). The sender (`identities` /
   * `is_from_me`) is the forwarder; the origin is never guessed. The one shared message
   * formatter prints "forwarded" for `FORWARDED_ORIGIN_UNKNOWN`.
   */
  readonly forwarded_from?: string | null;
  readonly quoted_author?: string | null;
}

export interface NormalizedConversation {
  readonly external_id: string;
  /**
   * Other ids the provider itself gives this same conversation (L0 Amendment 18): a chat with
   * two addresses, a group whose id changed. Stated by the provider, never guessed, never from
   * a name. A connector lists them on every record that carries them and keeps no memory of them.
   */
  readonly alias_external_ids?: readonly string[];
  readonly parent_external_id?: string | null;
  readonly kind: ConversationKind;
  readonly title: string;
  readonly last_item_at?: number | null;
  /** Group/chat member roster, including participants who have never sent a message (Plan 8). */
  readonly participants?: readonly NormalizedSenderIdentity[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedFolder {
  readonly external_id: string;
  readonly grouping_kind: GroupingKind;
  readonly name: string;
  readonly parent_external_id?: string | null;
  readonly path?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedAttachmentRef {
  readonly url?: string;
  /**
   * Honoured only for a source that declares `local` (L0 Amendment 17). It is relative to the
   * helper's folder, never absolute, passes `checkLocalRelPath`, lies inside the hand-over
   * (`localRelInside`), and names a regular file that is not a link; otherwise the item is
   * refused where the batch is taken, with an item error. A batch that arrives through
   * `/v1/ingest` carries no `local_path`.
   */
  readonly local_path?: string;
  readonly mime_type: string;
  readonly filename?: string;
  readonly size_bytes?: number;
}

export interface NormalizedItem {
  readonly part: string;
  readonly external_id: string;
  /**
   * Parts of an item only (attachments, embedded files) — never a reaction or an edit
   * (L0 Amendment 7). A reaction is not a child; it points at its target with a reply edge
   * (`reply_to_external_ids`), which may name a message not in the store.
   */
  readonly parent_external_id?: string | null;
  readonly conversation_external_id?: string | null;
  readonly folder_external_ids?: readonly string[];
  /**
   * Deterministic reply targets (including reactions pointing at their target message,
   * L0 Amendment 7). May name an `external_id` not in the store.
   */
  readonly reply_to_external_ids?: readonly string[];
  readonly media_kind: MediaKind;
  readonly message_kind?: MessageKind;
  readonly title?: string | null;
  readonly sender?: NormalizedSenderFact | null;
  readonly recipients?: readonly NormalizedSenderIdentity[];
  readonly canonical_url?: string | null;
  readonly body_text?: string | null;
  readonly authored_at?: number | null;
  readonly saved_at: number;
  readonly saved_at_estimated?: boolean;
  readonly status?: ItemStatus;
  readonly superseded_by_external_id?: string | null;
  readonly attachment_ref?: NormalizedAttachmentRef;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * One page of one pass over a folder's members (L0 Amendment 38). Membership has its own door: a
 * change of membership sends no item. `item_external_ids` holds at most `PUSH_BATCH_MAX_ITEMS`.
 * `listing` is the connector's own name for one pass over that folder; `last` is true on the
 * pass's final page. A pass that never sends `last` removes nothing.
 */
export interface NormalizedFolderMembers {
  readonly folder_external_id: string;
  readonly part: string;
  readonly item_external_ids: readonly string[];
  readonly listing: string;
  readonly last: boolean;
}

export interface NormalizedBatch {
  readonly conversations?: readonly NormalizedConversation[];
  readonly folders?: readonly NormalizedFolder[];
  readonly items: readonly NormalizedItem[];
  /** Folder membership pages (L0 Amendment 38). */
  readonly folder_members?: readonly NormalizedFolderMembers[];
  readonly cursor?: Readonly<Record<string, unknown>>;
  readonly done?: boolean;
}

// --- Connector HTTP with typed errors (R34) ---

export type ConnectorHttpOutcome =
  | 'ok'
  | 'auth_expired'
  | 'rate_limited'
  | 'transient'
  | 'item_bad';

/** What a provider billed for one request, read from its answer (L0 Amendment 34). */
export interface ConnectorBilled {
  readonly units: number;
  readonly cost_microusd: number;
}

/**
 * A metered request's price (L0 Amendment 34). `max_cost_microusd`: the most the request can cost,
 * said before it is sent (0 for a call the provider does not bill). `billed`: the pure function
 * that reads what the provider billed from an `ok` answer; required when the maximum is above 0.
 * The bucket is the part's, from its cost model; a request names none.
 */
export interface ConnectorRequestSpend {
  readonly max_cost_microusd: number;
  readonly billed?: (
    res: Extract<ConnectorHttpResponse, { readonly outcome: 'ok' }>,
  ) => ConnectorBilled;
}

export interface ConnectorHttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
  /** Required on a request of a metered part (L0 Amendment 34); see `ConnectorContext.http`. */
  readonly spend?: ConnectorRequestSpend;
}

export type ConnectorHttpResponse =
  | {
      readonly outcome: 'ok';
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly bodyText: string;
      readonly bodyBytes?: Uint8Array;
    }
  | { readonly outcome: 'auth_expired'; readonly status: number; readonly message: string }
  | {
      readonly outcome: 'rate_limited';
      readonly status: number;
      readonly retryAfterMs: number | null;
      readonly message: string;
    }
  | { readonly outcome: 'transient'; readonly status: number | null; readonly message: string }
  | { readonly outcome: 'item_bad'; readonly status: number; readonly message: string };

/** Encrypted per-account state store exposed ONLY to `custom_session` connectors (freeze review B.4). */
export interface CustomSessionStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<readonly string[]>;
}

// --- Connector local helper handle (L0 Amendment 17) ---

export type ConnectorLocalEntryKind = 'file' | 'dir' | 'other';

export interface ConnectorLocalEntry {
  /** One path segment, exactly as stored. */
  readonly name: string;
  readonly kind: ConnectorLocalEntryKind;
  /** Regular files only; null otherwise. */
  readonly size_bytes: number | null;
  readonly modified_ms: number | null;
}

export type ConnectorLocalFailure =
  /**
   * Not there, not that kind, a path the folder does not hold, an action the helper does not
   * have, a `list` of anything but the hand-over, or a `read` of a file above
   * `EXTRACT_MAX_FILE_BYTES` (L0 Amendment 35).
   */
  | { readonly outcome: 'item_bad'; readonly message: string }
  /** Could not be read or run now. */
  | { readonly outcome: 'transient'; readonly message: string };

export type ConnectorLocalListResult =
  | { readonly outcome: 'ok'; readonly entries: readonly ConnectorLocalEntry[] }
  | ConnectorLocalFailure;

export type ConnectorLocalReadResult =
  | { readonly outcome: 'ok'; readonly bytes: Uint8Array; readonly modified_ms: number }
  | ConnectorLocalFailure;

export type ConnectorLocalRemoveResult =
  /** `removed` is false when no file was there: a repeat after a crash is not an error. */
  { readonly outcome: 'ok'; readonly removed: boolean } | ConnectorLocalFailure;

export type ConnectorHelperRunResult =
  | { readonly outcome: 'ok'; readonly exit_code: number | null; readonly output: string }
  | ConnectorLocalFailure;

/**
 * Local helper folder and action handle (L0 Amendment 17).
 *
 * - The engine makes one folder for each account of a source that declares `local`, inside its
 *   data folder, owner-only, and gives the helper that folder. It is the helper's folder: `local`
 *   reaches it and nothing else. A connector never learns the folder's path and never names a
 *   place outside it.
 * - What a helper may keep: its sign-in and what it needs for its own fetching, and what it has
 *   not yet handed over. Message text and media are in the helper's folder only inside the
 *   hand-over. Every file in the hand-over is complete when it can be listed (the helper writes
 *   it under a name starting with `.` and renames it in; `list` leaves out names starting with
 *   `.` inside the hand-over). Record files sort by name, in byte order, in the order they were
 *   written, also across a restart of the helper.
 * - Taking the hand-over: a connector reads whole files in name order, emits their records, and
 *   after that `emit` returns removes each media file those records named and then the record
 *   file. It keeps no position inside a file, and nothing may depend on reading a file again
 *   after its removal.
 * - `rel` is a relative path with `/` between segments. A leading `/`, a `..` or `.` segment, an empty segment, a backslash
 *   or a NUL makes the call `item_bad` before the disk is touched. One function decides this,
 *   `checkLocalRelPath`, and every implementation calls it.
 * - A target is used only when its real path lies inside the folder's real path, which is worked
 *   out once when the context is made. A link is listed as `other` and is never followed, by
 *   `list` or by `read`.
 * - `list` answers for the descriptor's `handover` directory only: `rel` must equal `handover`.
 *   Any other `rel`, the empty string included, is `item_bad` before the disk is touched
 *   (L0 Amendment 35). It returns that directory's entries, sorted by name in byte order, and
 *   does not descend.
 * - `read` returns a whole regular file of at most `EXTRACT_MAX_FILE_BYTES`. A larger one is
 *   `item_bad`, decided from its size before a byte is read, never cut (L0 Amendment 35).
 * - `remove` unlinks one regular file inside the hand-over: `rel` must lie under the descriptor's
 *   `handover`, at least one segment deeper, decided by one function, `localRelInside`. Anywhere
 *   else in the helper's folder is `item_bad` and nothing is removed. A directory, a link or
 *   anything that is not a regular file is `item_bad`. No file there is `ok` with
 *   `removed: false`.
 * - `run` starts one of the helper's named actions. The engine's table holds, for each action,
 *   the program (shipped with Olympus and found at the engine's own install path, never looked up
 *   by name on the machine), its fixed arguments, and whether the call waits for the program to
 *   end (`exit_code` is its code) or returns once it has started (`exit_code` is null). A
 *   connector passes no argument and no environment. `output` is the program's standard output as
 *   text. A program that has neither ended nor written output for `HELPER_COMMAND_STALL_MS` is
 *   stopped and the call is `transient`.
 * - `http` is for the network. A `file:` address is `item_bad`.
 */
export interface ConnectorLocal {
  list(rel: string): Promise<ConnectorLocalListResult>;
  read(rel: string): Promise<ConnectorLocalReadResult>;
  remove(rel: string): Promise<ConnectorLocalRemoveResult>;
  run(action: string): Promise<ConnectorHelperRunResult>;
}

/**
 * Spine-supplied runtime context for connectors (freeze review B, L0 Amendment 21).
 * - `http` enforces declared origins (`SourceHttpSpec`) and sign-in attachment rules; see `http`.
 * - No credential getters/setters exist; declarative connectors never see a credential.
 * - A cursor is written only by `emit`, after the last write of the batch it came with has
 *   committed; every write of a batch can be repeated, so a batch written twice leaves the store
 *   as written once.
 */
export interface ConnectorContext {
  readonly accountId: string;
  readonly sourceId: string;
  readonly partId: string;
  readonly signal: AbortSignal;
  /**
   * The merged, frozen limits object (defaults, then `<data_dir>/limits.yaml`, then approved
   * raises) that the queue holds (L0 Amendment 8). A connector reads every tunable number from
   * here; a provider's own cap (the largest page the provider allows) is not a limit — it is a
   * named constant in the connector's own file with `// number-ok: <the provider's rule>` and a
   * line in its provider notes, and the page size used is the smaller of the two.
   */
  readonly limits: Limits;
  nowMs(): number;
  /**
   * Network HTTP client for connectors (L0 Amendment 21):
   * - A request goes only to a declared origin (`SourceDescriptor.http`). One to any other origin
   *   is answered `item_bad` before anything is sent, and the message names the host and never
   *   the path or the query.
   * - The stored sign-in is attached only for an origin in `signed` (refreshing once before
   *   reporting `auth_expired`). A header or query value the connector sets under the name the
   *   sign-in uses is refused the same way.
   * - No redirect is followed by itself. A redirect is returned to the connector as the response
   *   it is; following it is a new request through the same check.
   * - A `file:` address stays refused (Amendment 17), now because it is not `https`:
   *   `checkConnectorUrl` is the only check of an address on `ctx.http`.
   * - The request is sent to the address as parsed (the parsed address written out again), never
   *   to the text the connector gave. What was checked is what is asked.
   * - The sign-in addresses in `SourceAuthSpec` (`authUrl`, `tokenUrl`, `revocationUrl`) are the
   *   spine's own requests and are not in this list.
   * - One pure function decides origin and signing eligibility: `checkConnectorUrl`.
   *
   * Spend (L0 Amendment 34). What is recorded for a bucket and day never passes its cap:
   * - A request of a metered part carries `spend`; one that does not, or whose maximum is above 0
   *   with no `billed`, is answered `item_bad` before anything is sent.
   * - It is sent only while recorded plus held plus its own maximum is no more than the day's cap;
   *   otherwise it is answered `rate_limited` ("Daily spend cap reached") before anything is sent.
   *   The maximum is held from that check until the request ends.
   * - The hold ends once, where the request ends, in one step with the booking, and no other
   *   request of the bucket comes between: an `ok` answer handed to the connector books what
   *   `billed` says; an answer with a success status whose body the spine refused (over the size
   *   cap), or a `billed` that throws or gives anything but two whole numbers of 0 or more, books
   *   the maximum; no answer, or the provider's own error status, books nothing.
   * - No hold lives between requests and none is ended at a sync's end. The connector has no
   *   second call that books. The freshness check reads recorded plus held.
   * - Accepted: a provider that bills above the stated maximum is booked what `billed` says; a
   *   kill between an answer and its booking loses that one request's spend.
   */
  http(req: ConnectorHttpRequest): Promise<ConnectorHttpResponse>;
  getCursor(): Promise<Readonly<Record<string, unknown>>>;
  isKnownExternalId(externalId: string): Promise<boolean>;
  emit(batch: NormalizedBatch): Promise<{ readonly accepted: number }>;
  /** Provided by the spine ONLY when `descriptor.auth.kind === 'custom_session'`; undefined otherwise. */
  readonly sessionStore?: CustomSessionStore;
  /** Provided by the spine ONLY when the descriptor declares `local`; undefined otherwise. */
  readonly local?: ConnectorLocal;
}

export interface CustomSessionContext extends ConnectorContext {
  readonly sessionStore: CustomSessionStore;
}

// --- Custom-session sign-in lifecycle (ONLY for `auth.kind === 'custom_session'`, freeze review B.4) ---

export type AuthBeginResult = {
  readonly kind: 'qr' | 'code' | 'instructions';
  readonly prompt: string;
  readonly data?: string;
  readonly sessionId: string;
};

export interface AuthCompleteInput {
  readonly code?: string;
  readonly sessionId?: string;
  readonly params?: Readonly<Record<string, string>>;
}

export interface AuthSessionState {
  readonly status: 'ok' | 'auth_expired' | 'needs_owner';
  readonly external_account_id?: string;
  readonly display_name?: string;
  readonly message?: string;
}

export interface CustomSessionAuth {
  begin(ctx: CustomSessionContext): Promise<AuthBeginResult>;
  complete(ctx: CustomSessionContext, input: AuthCompleteInput): Promise<AuthSessionState>;
  validate(ctx: CustomSessionContext): Promise<AuthSessionState>;
  revoke(ctx: CustomSessionContext): Promise<void>;
}

export interface ConnectorAccountIdentity {
  readonly external_account_id: string;
  readonly display_name: string;
}

export interface ConnectorSyncResult {
  readonly outcome: ConnectorHttpOutcome;
  readonly items_emitted: number;
  /**
   * Records the connector read and did not emit because the source had already withheld their
   * content (L0 Amendment 17). A count and nothing else.
   */
  readonly items_skipped?: number;
  readonly retry_after_ms?: number | null;
  readonly message?: string;
}

export interface Connector {
  readonly descriptor: SourceDescriptor;
  sync(ctx: ConnectorContext): Promise<ConnectorSyncResult>;
  /** Optional: reads the signed-in external account id and display name via signed `ctx.http`. */
  identify?(ctx: ConnectorContext): Promise<ConnectorAccountIdentity>;
  /** Present ONLY when `descriptor.auth.kind === 'custom_session'`. Declarative sources omit it. */
  readonly session?: CustomSessionAuth;
}

// --- Connector URL host check (L0 Amendment 21): code in ../connectors/connector-url.ts ---

export { checkConnectorUrl, type ConnectorUrlCheckResult } from '../connectors/connector-url.ts';
export { isCustomSessionContext } from '../connectors/session-context.ts';
