// Core data types, numeric privacy levels, branded ReadScope, schema row types,

// --- Privacy levels (R6, R40, R45) ---

export class ParentItemNotFoundError extends Error {
  readonly parentItemId: string;
  constructor(parentItemId: string) {
    super(`Parent item not found: ${parentItemId}`);
    this.name = 'ParentItemNotFoundError';
    this.parentItemId = parentItemId;
  }
}

export const LEVEL_PRIVATE = 0 as const;
export const LEVEL_SECURE = 10 as const;
export const LEVEL_RESERVED_LOCAL = 20 as const;
export const LEVEL_SECRET = 30 as const;

export const LEVELS = {
  Private: LEVEL_PRIVATE,
  Secure: LEVEL_SECURE,
  ReservedLocal: LEVEL_RESERVED_LOCAL,
  Secret: LEVEL_SECRET,
} as const;

export type Level =
  | typeof LEVEL_PRIVATE
  | typeof LEVEL_SECURE
  | typeof LEVEL_RESERVED_LOCAL
  | typeof LEVEL_SECRET;

export type ReadableLevel =
  | typeof LEVEL_PRIVATE
  | typeof LEVEL_SECURE
  | typeof LEVEL_RESERVED_LOCAL;

export type LevelName = 'Private' | 'Secure' | 'Secret';

export function isLevel(value: unknown): value is Level {
  return (
    value === LEVEL_PRIVATE ||
    value === LEVEL_SECURE ||
    value === LEVEL_RESERVED_LOCAL ||
    value === LEVEL_SECRET
  );
}

export function levelLabel(level: Level): LevelName | 'Reserved' {
  switch (level) {
    case LEVEL_PRIVATE:
      return 'Private';
    case LEVEL_SECURE:
      return 'Secure';
    case LEVEL_RESERVED_LOCAL:
      return 'Reserved';
    case LEVEL_SECRET:
      return 'Secret';
  }
}

// --- Runtime-minted ReadScope (R15, freeze review D, check-boundaries rule 3, L0 Amendment 24) ---

export function secureUnitKey(row: {
  readonly id: string;
  readonly conversation_id: string | null;
}): string {
  return row.conversation_id !== null && row.conversation_id.length > 0
    ? `conv:${row.conversation_id}`
    : `item:${row.id}`;
}

declare const READ_SCOPE_BRAND: unique symbol;

export interface ReadonlySecureUnits extends Iterable<string> {
  readonly size: number;
  has(unit: string): boolean;
  [Symbol.iterator](): IterableIterator<string>;
}

function createReadonlySecureUnits(units: ReadonlySecureUnits): ReadonlySecureUnits {
  const copy = new Set<string>(units);
  const snapshot = Object.freeze([...copy]);
  return Object.freeze<ReadonlySecureUnits>({
    size: copy.size,
    has(unit: string): boolean {
      return copy.has(unit);
    },
    [Symbol.iterator](): IterableIterator<string> {
      return snapshot[Symbol.iterator]();
    },
  });
}

export interface ReadScope {
  readonly [READ_SCOPE_BRAND]: true;
  readonly maxLevel: ReadableLevel;
  readonly callerId: string;
  readonly reason?: string;
  readonly secureUnits?: ReadonlySecureUnits;
  readonly metadataOnly?: true;
}

const MINTED_READ_SCOPES = new WeakSet<object>();

function isReadableLevel(level: unknown): level is ReadableLevel {
  return level === LEVEL_PRIVATE || level === LEVEL_SECURE || level === LEVEL_RESERVED_LOCAL;
}

export function createPrivateReadScope(callerId: string): ReadScope {
  if (!callerId.trim()) {
    throw new Error('ReadScope requires a non-empty callerId');
  }
  const scope = Object.freeze({
    maxLevel: LEVEL_PRIVATE,
    callerId,
  }) as ReadScope;
  MINTED_READ_SCOPES.add(scope);
  return scope;
}

export function createMetadataReadScope(callerId: string): ReadScope {
  if (!callerId.trim()) {
    throw new Error('ReadScope requires a non-empty callerId');
  }
  const scope = Object.freeze({
    maxLevel: LEVEL_PRIVATE,
    callerId,
    metadataOnly: true,
  }) as ReadScope;
  MINTED_READ_SCOPES.add(scope);
  return scope;
}

export function createElevatedReadScope(params: {
  readonly maxLevel: ReadableLevel;
  readonly callerId: string;
  readonly reason: string;
  readonly secureUnits?: ReadonlySecureUnits;
}): ReadScope {
  if (!params.callerId.trim()) {
    throw new Error('ReadScope requires a non-empty callerId');
  }
  if (!params.reason.trim()) {
    throw new Error('Elevated ReadScope requires a non-empty reason');
  }
  if (!isReadableLevel(params.maxLevel)) {
    throw new Error(`Invalid readable maxLevel for ReadScope: ${String(params.maxLevel)}`);
  }
  if (
    'metadataOnly' in params &&
    (params as { readonly metadataOnly?: unknown }).metadataOnly !== undefined
  ) {
    throw new Error('createElevatedReadScope cannot mint a metadataOnly ReadScope');
  }
  if (params.secureUnits !== undefined && params.maxLevel !== LEVEL_SECURE) {
    throw new Error(
      `ReadScope with secureUnits requires maxLevel LEVEL_SECURE (${LEVEL_SECURE}), got ${String(params.maxLevel)}`,
    );
  }
  const copiedUnits =
    params.secureUnits !== undefined ? createReadonlySecureUnits(params.secureUnits) : undefined;
  const scope = Object.freeze({
    maxLevel: params.maxLevel,
    callerId: params.callerId,
    reason: params.reason,
    ...(copiedUnits !== undefined ? { secureUnits: copiedUnits } : {}),
  }) as ReadScope;
  MINTED_READ_SCOPES.add(scope);
  return scope;
}

export function isMintedReadScope(value: unknown): value is ReadScope {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (!MINTED_READ_SCOPES.has(value)) {
    return false;
  }
  const candidate = value as {
    readonly maxLevel?: unknown;
    readonly secureUnits?: unknown;
    readonly metadataOnly?: unknown;
  };
  if (!isReadableLevel(candidate.maxLevel)) {
    return false;
  }
  if (candidate.secureUnits !== undefined && candidate.maxLevel !== LEVEL_SECURE) {
    return false;
  }
  if (candidate.metadataOnly !== undefined) {
    if (
      candidate.metadataOnly !== true ||
      candidate.maxLevel !== LEVEL_PRIVATE ||
      candidate.secureUnits !== undefined
    ) {
      return false;
    }
  }
  return true;
}

export function assertMintedReadScope(scope: ReadScope): void {
  if (!isMintedReadScope(scope)) {
    throw new Error('Unminted or invalid ReadScope rejected');
  }
}

// --- Schema row types (Plan section 3.1, 0001_initial.sql) ---

export type AccountStatus =
  | 'active'
  | 'paused'
  | 'auth_error'
  | 'rate_limited'
  | 'needs_owner'
  | 'stale'
  | 'error';

export interface Account {
  readonly id: string;
  readonly source: string;
  readonly part: string;
  readonly external_account_id: string;
  readonly display_name: string;
  readonly status: AccountStatus;
  readonly cursor_json: string;
  readonly config_json: string;
  readonly last_success_at: number | null;
  readonly last_attempt_at: number | null;
  readonly next_attempt_at: number | null;
  readonly consecutive_failures: number;
  readonly last_error: AccountErrorCode | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export type ConversationKind = 'dm' | 'group' | 'channel' | 'thread' | 'topic';

export interface Conversation {
  readonly id: string;
  readonly account_id: string;
  readonly external_id: string;
  readonly parent_conversation_id: string | null;
  readonly kind: ConversationKind;
  readonly title: string;
  readonly last_item_at: number | null;
  readonly metadata_json: string;
}

export type GroupingKind = 'folder' | 'label' | 'tag' | 'notebook';
export type SyncMode = 'full' | 'names_only' | 'skip';

export interface Folder {
  readonly id: string;
  readonly account_id: string;
  readonly external_id: string;
  readonly grouping_kind: GroupingKind;
  readonly name: string;
  readonly parent_folder_id: string | null;
  readonly path: string | null;
  readonly sync_mode: SyncMode | null;
  readonly metadata_json: string;
}

export interface Person {
  readonly id: string;
  readonly display_name: string;
  readonly is_owner: boolean;
  readonly is_exchanged: boolean;
  readonly created_at: number;
  readonly updated_at: number;
}

export type IdentityKind = 'phone' | 'email' | 'handle' | 'provider_id' | (string & {});
export const STRONG_IDENTITY_KINDS = ['email', 'phone'] as const;
export type StrongIdentityKind = (typeof STRONG_IDENTITY_KINDS)[number];
export function isStrongIdentityKind(kind: string): kind is StrongIdentityKind {
  return (STRONG_IDENTITY_KINDS as readonly string[]).includes(kind);
}
export type IdentityNameSource = 'contact' | 'profile' | 'raw';
export const IDENTITY_NAME_SOURCE_ORDER: readonly IdentityNameSource[] = [
  'raw',
  'profile',
  'contact',
];

export interface Identity {
  readonly id: string;
  readonly person_id: string;
  readonly kind: IdentityKind;
  readonly value_norm: string;
  readonly display_name: string | null;
  readonly name_source: IdentityNameSource;
  readonly is_shared: boolean;
  readonly link_reason: LinkReasonCode;
  readonly source: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface PeopleExclusion {
  readonly person_a_id: string;
  readonly person_b_id: string;
  readonly created_at: number;
}

export type MediaKind = 'text' | 'audio' | 'image' | 'document' | 'bookmark' | 'email' | 'video';

export type MessageKind = 'message' | 'reaction' | 'edit' | 'system';
export type ItemStatus = 'live' | 'superseded' | 'deleted';

export const EXTRACT_ERROR_CODES = {
  // Explicit skip reasons (extract_status = 'skipped')
  names_only: 'folder or scope is configured as names_only or skip',
  no_file: 'the item names no file to read',
  too_large: 'the file is above EXTRACT_MAX_FILE_BYTES',
  unsupported: 'no extractor reads this kind of file',
  encrypted_pdf: 'the PDF is password-protected or encrypted',
  empty: 'the file holds nothing to read',
  migrated_unextracted: 'migrated from v1 without extracted text or original',
  // Explicit failure reasons (extract_status = 'failed')
  not_regular_file: 'the original is not a regular file',
  work_folder: 'the extract work folder refused the file',
  invalid_media: 'the media could not be decoded',
  audio_prep_failed: 'audio decoding or chunking failed in the sandbox',
  audio_truncated: 'audio decoded to zero samples or truncated',
  child_failed: 'the sandboxed extractor exited with an error',
  model_call_failed: 'the media extraction model call failed',
  sandbox_unavailable: 'the extractor could not start its sandbox',
  failed: 'anything else',
} as const;
export type ExtractErrorCode = keyof typeof EXTRACT_ERROR_CODES;

export const EXTRACT_SKIP_REASON_CODES: ReadonlySet<ExtractErrorCode> = new Set<ExtractErrorCode>([
  'names_only',
  'no_file',
  'too_large',
  'unsupported',
  'encrypted_pdf',
  'empty',
  'migrated_unextracted',
]);

export const RECOVERABLE_EXTRACT_ERROR_CODES: ReadonlySet<ExtractErrorCode> =
  new Set<ExtractErrorCode>([
    'sandbox_unavailable',
    'model_call_failed',
    'child_failed',
    'audio_prep_failed',
    'work_folder',
    'failed',
  ]);

export const WORK_FAILURE_CODES = {
  original_missing: 'the original was not where the store said',
  original_unreadable: 'the original could not be read',
  no_connector: 'no connector serves the item',
  cancelled: 'the work was stopped',
  stalled: 'the work made no progress in time',
  model_unavailable: 'no model was available for the job',
  model_cap_reached: 'the spending cap was reached',
  model_bad_output: 'the model answered outside its shape',
  provider_error: 'the provider failed the call',
  extract_failed: 'the extractor failed and may succeed later',
  internal: 'anything else',
} as const;
export type WorkFailureCode = keyof typeof WORK_FAILURE_CODES;

export const RECOVERABLE_WORK_FAILURE_CODES: ReadonlySet<WorkFailureCode> =
  new Set<WorkFailureCode>([
    'model_unavailable',
    'provider_error',
    'stalled',
    'cancelled',
    'extract_failed',
    'model_cap_reached',
    'model_bad_output',
    'original_unreadable',
  ]);

export const ACCOUNT_ERROR_CODES = {
  auth_expired: 'the sign-in expired',
  rate_limited: 'the provider asked us to wait',
  item_bad: 'the source sent something it cannot read',
  no_connector: 'no connector serves the account',
  transient: 'anything else',
} as const;
export type AccountErrorCode = keyof typeof ACCOUNT_ERROR_CODES;

export const LINK_REASON_CODES = {
  self: 'the identity stands for its own person',
  shared_email: 'the same email was seen',
  shared_phone: 'the same phone number was seen',
  explicit_link: 'the source says this identity is a stable id of the sender',
} as const;
export type LinkReasonCode = keyof typeof LINK_REASON_CODES;
export type TierSource = 'pending' | 'owner_rule' | 'judge' | 'manual' | 'secret_screen';
export type ExtractStatus = 'pending' | 'ready' | 'failed' | 'skipped';

export interface Item {
  readonly id: string;
  readonly account_id: string;
  readonly source: string;
  readonly part: string;
  readonly external_id: string;
  readonly parent_item_id: string | null;
  readonly conversation_id: string | null;
  readonly media_kind: MediaKind;
  readonly message_kind: MessageKind;
  readonly title: string | null;
  readonly sender_identity_id: string | null;
  readonly is_from_me: boolean;
  readonly forwarded_from: string | null;
  readonly quoted_author: string | null;
  readonly canonical_url: string | null;
  readonly body_text: string | null;
  readonly body_hash: string | null;
  readonly authored_at: number | null;
  readonly saved_at: number;
  readonly saved_at_estimated: boolean;
  readonly updated_at: number;
  readonly status: ItemStatus;
  readonly superseded_by: string | null;
  readonly deleted_at: number | null;
  readonly tier: Level;
  readonly tier_source: TierSource;
  readonly tier_model: string | null;
  readonly judge_version: string | null;
  readonly judged_hash: string | null;
  readonly judged_at: number | null;
  readonly screened_hash: string | null;
  readonly extract_status: ExtractStatus;
  readonly extract_partial: boolean;
  readonly extract_model: string | null;
  readonly extract_error: ExtractErrorCode | null;
  readonly metadata_json: string;
}

export interface ItemFolder {
  readonly item_id: string;
  readonly folder_id: string;
  readonly added_at: number;
}

export type ItemPersonRole = 'sender' | 'recipient' | 'participant' | 'owner_tagged';

export interface ItemPerson {
  readonly item_id: string;
  readonly person_id: string;
  readonly role: ItemPersonRole;
  readonly created_at: number;
}

export interface Chunk {
  readonly id: string;
  readonly item_id: string;
  readonly last_item_id: string | null;
  readonly chunk_index: number;
  readonly start_char: number;
  readonly end_char: number;
  readonly heading: string | null;
  readonly text: string;
  readonly text_hash: string;
  readonly media_path: string | null;
  readonly media_sha256: string | null;
  readonly embedding: Uint8Array | null;
  readonly embedding_model: string | null;
  readonly embedding_dim: number | null;
  readonly index_version: string;
  readonly created_at: number;
}

export type EdgeKind = 'replies_to';

export interface Edge {
  readonly src_id: string;
  readonly account_id: string;
  readonly dst_external_id: string;
  readonly dst_id: string | null;
  readonly kind: EdgeKind;
  readonly created_at: number;
}

export type OwnerRuleTargetKind =
  | 'source'
  | 'account'
  | 'folder'
  | 'conversation'
  | 'label'
  | 'tag'
  | 'notebook'
  | 'person'
  | 'item';

export type OwnerRuleKind = 'tier' | 'person_about' | 'person_correction';
export type OwnerRuleOrigin = 'dashboard' | 'agent' | 'migrator';

export interface OwnerRule {
  readonly id: string;
  readonly target_kind: OwnerRuleTargetKind;
  readonly target_id: string;
  readonly rule_kind: OwnerRuleKind;
  readonly tier: Level | null;
  readonly value_json: string;
  readonly source_origin: OwnerRuleOrigin;
  readonly created_at: number;
  readonly updated_at: number;
}

export type WorkStage = 'extract' | 'screen' | 'judge' | 'embed';

export interface WorkFailure {
  readonly item_id: string;
  readonly stage: WorkStage;
  readonly attempts: number;
  readonly next_attempt_at: number;
  readonly last_error: WorkFailureCode;
  readonly parked: boolean;
}

export type ChangeActor = 'owner_agent' | 'owner_dashboard' | 'owner_cli';

export interface Change {
  readonly id: string;
  readonly actor: ChangeActor;
  readonly op: string;
  readonly target_kind: string;
  readonly target_id: string;
  readonly before_json: string;
  readonly after_json: string;
  readonly undone_at: number | null;
  readonly created_at: number;
}

export type SpendingJob = 'sync' | 'sort' | 'answer' | 'embed' | 'rerank' | 'transcribe' | 'see';

export interface Spending {
  readonly id: string;
  readonly bucket: string;
  readonly job: SpendingJob | null;
  readonly model_short_name: string | null;
  readonly day_utc: string;
  readonly cost_microusd: number;
  readonly units: number;
  readonly created_at: number;
}

// --- Shared filter (Plan section 5.1) ---

export interface ItemFilter {
  source?: string | string[];
  account_id?: string;
  conversation_id?: string;
  conversation_query?: string;
  folder?: string;
  person?: string;
  author?: string;
  from_me?: boolean;
  parent_item_id?: string;
  top_level_only?: boolean;
  has_attachment?: boolean;
  media_kind?: MediaKind | MediaKind[];
  date_field?: 'authored_at' | 'saved_at';
  after?: number;
  before?: number;
}

// --- Message format with senders (R42) ---

export interface ResolvedSender {
  readonly person_id: string | null;
  readonly identity_id: string | null;
  readonly is_from_me: boolean;
  readonly display_name: string;
  readonly name_source: IdentityNameSource | 'owner' | 'fallback';
  readonly forwarded_from?: string | null;
  readonly quoted_author?: string | null;
}

export interface FormattedMessage {
  readonly item_id: string;
  readonly timestamp_ms: number;
  readonly sender: ResolvedSender;
  readonly message_kind: MessageKind;
  readonly formatted_line: string | null;
  readonly text: string | null;
  readonly secure: boolean;
  readonly tier_source?: TierSource;
  readonly omitted_reason?:
    | 'secure_withheld'
    | 'pending_extract'
    | 'deleted'
    | 'sent_to_owner'
    | 'send_not_confirmed';
}

export type * from './verb-types.ts';
