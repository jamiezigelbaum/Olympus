// Connector contract: SourceDescriptor, normalized item batch, connector context,
// typed HTTP errors, sign-in lifecycle, and spend reporting (Plan section 9, R23, R31, R34, R42).
// Interfaces and constants only.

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
  | { readonly mode: 'interval'; readonly intervalLimit: LimitName }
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
      readonly estimated_microusd_per_item: number;
      readonly daily_cap_limit_name?: LimitName;
    };

export interface SourcePartDescriptor {
  readonly partId: string;
  readonly displayName: string;
  readonly recordKind: MediaKind;
  readonly freshness: SourceFreshnessSpec;
  readonly costModel: SourceCostModel;
}

export interface SourceDescriptor {
  readonly sourceId: string;
  readonly displayName: string;
  readonly logoSvg: string;
  readonly auth: SourceAuthSpec;
  readonly capabilities: SourceCapabilities;
  readonly ruleGroupings: readonly OwnerRuleTargetKind[];
  readonly parts: readonly SourcePartDescriptor[];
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

export interface NormalizedBatch {
  readonly conversations?: readonly NormalizedConversation[];
  readonly folders?: readonly NormalizedFolder[];
  readonly items: readonly NormalizedItem[];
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

export interface ConnectorHttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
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

export interface ConnectorSpendInput {
  readonly bucket: string;
  readonly cost_microusd: number;
  readonly units: number;
}

/** Encrypted per-account state store exposed ONLY to `custom_session` connectors (freeze review B.4). */
export interface CustomSessionStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<readonly string[]>;
}

/**
 * Spine-supplied runtime context for connectors (freeze review B).
 * - `http` automatically signs requests from stored credentials per SourceAuthSpec and refreshes once before reporting `auth_expired`.
 * - No credential getters/setters exist; declarative connectors never see a credential.
 * - Cursors advance exclusively inside `emit({ ..., cursor })` in the batch's transaction.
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
  http(req: ConnectorHttpRequest): Promise<ConnectorHttpResponse>;
  getCursor(): Promise<Readonly<Record<string, unknown>>>;
  isKnownExternalId(externalId: string): Promise<boolean>;
  emit(batch: NormalizedBatch): Promise<{ readonly accepted: number }>;
  recordSpend(entry: ConnectorSpendInput): Promise<void>;
  /** Provided by the spine ONLY when `descriptor.auth.kind === 'custom_session'`; undefined otherwise. */
  readonly sessionStore?: CustomSessionStore;
}

export interface CustomSessionContext extends ConnectorContext {
  readonly sessionStore: CustomSessionStore;
}

// --- Custom-session sign-in lifecycle (ONLY for `auth.kind === 'custom_session'`, freeze review B.4) ---

export type AuthBeginResult =
  | {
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
