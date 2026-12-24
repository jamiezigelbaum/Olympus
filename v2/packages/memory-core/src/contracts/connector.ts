// Connector contract: SourceDescriptor, SourceHttpSpec, checkConnectorUrl, normalized item batch,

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
  ParticipantRole,
  SyncMode,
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
      /** Optional OAuth 2.0 Dynamic Client Registration endpoint (RFC 7591) used when `dcr` is true. */
      readonly registrationUrl?: string;
      /** Optional RFC 8707 resource indicator passed on authorization, token exchange, and refresh. */
      readonly resource?: string;
      /** Optional publisher public OAuth client ID (PKCE / Desktop app); overridden by BYO credentials. */
      readonly defaultClientId?: string;
      /** Optional publisher installed-app non-confidential client secret (e.g. Google Desktop); overridden by BYO. */
      readonly defaultClientSecret?: string;
      /** Optional HTTPS callback relay URL for providers that forbid loopback HTTP callbacks. */
      readonly callbackRelayUrl?: string;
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

export type SourceFreshnessSpec =
  | {
      readonly mode: 'interval';
      readonly intervalLimit: LimitName;
    }
  | {
      readonly mode: 'on_ask';
      readonly scheduledIntervalLimit?: LimitName;
    }
  | {
      readonly mode: 'push';
      readonly localScheduledIntervalLimit?: LimitName;
    };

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

export interface SourceLocalSpec {
  readonly helper: string;
  readonly handover: string;
}

export interface SourceHttpSpec {
  readonly signed: readonly string[];
  readonly open?: readonly string[];
}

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

export const FORWARDED_ORIGIN_UNKNOWN = '[unknown]' as const;

export interface NormalizedSenderIdentity {
  readonly kind: IdentityKind;
  readonly value_norm: string;
  readonly display_name?: string | null;
  readonly name_source: IdentityNameSource;
  readonly is_shared?: boolean;
  readonly link_reason?: string;
  readonly role?: ParticipantRole;
  readonly joined_at?: number | null;
}

export interface NormalizedSenderFact {
  readonly identities: readonly NormalizedSenderIdentity[];
  readonly is_from_me: boolean;
  readonly forwarded_from?: string | null;
  readonly quoted_author?: string | null;
}

export interface NormalizedConversation {
  readonly external_id: string;
  readonly alias_external_ids?: readonly string[];
  readonly parent_external_id?: string | null;
  readonly kind: ConversationKind;
  readonly title: string;
  readonly last_item_at?: number | null;
  readonly participants?: readonly NormalizedSenderIdentity[];
  readonly roster_complete?: boolean;
  readonly roster_synced_at?: number | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedFolder {
  readonly external_id: string;
  readonly grouping_kind: GroupingKind;
  readonly name: string;
  readonly parent_external_id?: string | null;
  readonly path?: string | null;
  readonly default_sync_mode?: SyncMode;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedAttachmentRef {
  readonly url?: string;
  readonly local_path?: string;
  /** Base64-encoded inline binary payload (e.g. a pushed thumbnail over `/v1/ingest`). */
  readonly inline_bytes_base64?: string;
  readonly mime_type: string;
  readonly filename?: string;
  readonly size_bytes?: number;
}

export interface NormalizedItem {
  readonly part: string;
  readonly external_id: string;
  readonly parent_external_id?: string | null;
  readonly conversation_external_id?: string | null;
  readonly folder_external_ids?: readonly string[];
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
  /**
   * When true and `body_text` is present, marks `extract_status = 'ready'` on ingest
   * even when `attachment_ref` is attached (e.g. photo libraries indexed via metadata +
   * visual embeddings without flooding background VLM `see` queues).
   */
  readonly defer_media_extract?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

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

export interface ConnectorBilled {
  readonly units: number;
  readonly cost_microusd: number;
}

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

export interface CustomSessionStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<readonly string[]>;
}

// --- Connector local helper handle (L0 Amendment 17) ---

export type ConnectorLocalEntryKind = 'file' | 'dir' | 'other';

export interface ConnectorLocalEntry {
  readonly name: string;
  readonly kind: ConnectorLocalEntryKind;
  readonly size_bytes: number | null;
  readonly modified_ms: number | null;
}

export type ConnectorLocalFailure =
  | { readonly outcome: 'item_bad'; readonly message: string }
  | { readonly outcome: 'transient'; readonly message: string };

export type ConnectorLocalListResult =
  | { readonly outcome: 'ok'; readonly entries: readonly ConnectorLocalEntry[] }
  | ConnectorLocalFailure;

export type ConnectorLocalReadResult =
  | { readonly outcome: 'ok'; readonly bytes: Uint8Array; readonly modified_ms: number }
  | ConnectorLocalFailure;

export type ConnectorLocalRemoveResult =
  | { readonly outcome: 'ok'; readonly removed: boolean }
  | ConnectorLocalFailure;

export type ConnectorHelperRunResult =
  | { readonly outcome: 'ok'; readonly exit_code: number | null; readonly output: string }
  | ConnectorLocalFailure;

export interface ConnectorLocal {
  list(rel: string): Promise<ConnectorLocalListResult>;
  read(rel: string): Promise<ConnectorLocalReadResult>;
  remove(rel: string): Promise<ConnectorLocalRemoveResult>;
  run(action: string): Promise<ConnectorHelperRunResult>;
}

export interface ConnectorContext {
  readonly accountId: string;
  readonly sourceId: string;
  readonly partId: string;
  readonly signal: AbortSignal;
  readonly limits: Limits;
  nowMs(): number;
  http(req: ConnectorHttpRequest): Promise<ConnectorHttpResponse>;
  getCursor(): Promise<Readonly<Record<string, unknown>>>;
  isKnownExternalId(externalId: string): Promise<boolean>;
  getFolderSyncMode?(folderExternalId: string): Promise<SyncMode | null>;
  emit(batch: NormalizedBatch): Promise<{ readonly accepted: number }>;
  readonly sessionStore?: CustomSessionStore;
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
  readonly items_skipped?: number;
  readonly retry_after_ms?: number | null;
  readonly message?: string;
}

export interface ConnectorOriginalTarget {
  readonly external_id: string;
  readonly parent_external_id: string | null;
  readonly part: string;
  readonly media_kind: MediaKind;
  readonly title: string | null;
  readonly metadata_json: string | null;
  readonly canonical_url?: string | null;
}

export interface ConnectorFetchedOriginal {
  readonly bytes: Uint8Array;
  readonly mime_type: string;
  readonly filename: string;
}

export interface Connector {
  readonly descriptor: SourceDescriptor;
  sync(ctx: ConnectorContext): Promise<ConnectorSyncResult>;
  identify?(ctx: ConnectorContext): Promise<ConnectorAccountIdentity>;
  fetchOriginal?(
    ctx: ConnectorContext,
    target: ConnectorOriginalTarget,
  ): Promise<ConnectorFetchedOriginal | null>;
  readonly session?: CustomSessionAuth;
}

// --- Connector URL host check (L0 Amendment 21): code in ../connectors/connector-url.ts ---

export { checkConnectorUrl, type ConnectorUrlCheckResult } from '../connectors/connector-url.ts';
export { isCustomSessionContext } from '../connectors/session-context.ts';
