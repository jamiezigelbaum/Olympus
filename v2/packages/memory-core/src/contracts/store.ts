// Store contract (Plan 3.1, 3.2, R8, R9, R10, R15, P10, P17, P21).

import type { Limits } from '../limits.ts';
import type {
  LinkReasonCode,
  Account,
  AccountStatus,
  ChangeActor,
  Chunk,
  Conversation,
  CountBucket,
  DisambiguationCandidate,
  Folder,
  Identity,
  ItemFilter,
  ListGroupBy,
  OwnerRule,
  OwnerRuleKind,
  OwnerRuleTargetKind,
  PeopleExclusion,
  Person,
  ReadScope,
  Spending,
  SyncMode,
  WorkFailure,
  WorkStage,
} from '../types.ts';
import type { SecretScreen } from './secret-screen.ts';
import type {
  ApplyFolderMembersInput,
  ApplyFolderMembersResult,
  AccountHealthPatch,
  ApplyOwnerRuleChangeResult,
  FolderTreeLevel,
  FolderTreeLevelInput,
  IdentityKey,
  ItemOriginal,
  ImportSettledItemInput,
  ImportedItemInspection,
  ImportedItemKey,
  IngestionAuditReport,
  ItemLevelReason,
  ItemAttachmentInfo,
  JoinPeopleResult,
  NextPendingWorkOptions,
  OwnerRuleChange,
  OwnerRuleChangeCheck,
  PendingJudgeScope,
  PendingWorkItem,
  PruneFilteredItemsInput,
  PruneFilteredItemsResult,
  ReconcileIngestionInput,
  ReconcileIngestionResult,
  RecordExtractResultInput,
  RecordJudgeVerdictInput,
  RecordJudgeVerdictResult,
  RecordSpendingInput,
  RecordWorkFailureInput,
  ReplaceChunksInput,
  ReplaceChunksResult,
  RescreenItemResult,
  ScopedEdge,
  ScopedItem,
  StoreChunkWindow,
  StoreCoverageStats,
  StoreFtsQuery,
  StoreFtsResult,
  StoreListConversationsQuery,
  StoreListConversationsResult,
  StoreListFoldersQuery,
  StoreListFoldersResult,
  StoreListItemsQuery,
  StoreListItemsResult,
  StoreListParticipantsQuery,
  StoreListParticipantsResult,
  StoreSearchCount,
  StoreSearchCountQuery,
  StoreTitleQuery,
  StoreTitleResult,
  StoreVectorQuery,
  StoreVectorResult,
  UpsertAccountInput,
  UpsertConversationInput,
  UpsertConversationParticipantsInput,
  UpsertFolderInput,
  UpsertIdentityInput,
  UpsertItemInput,
  UpsertItemResult,
  ImportSettledItemResult,
  UpsertOwnerRuleInput,
  UpsertPersonInput,
} from './store-types.ts';

export type * from './store-types.ts';

export interface StoreJournalState {
  readonly clear_owed_since: number | null;
  readonly originals_owed: number;
  readonly media_owed: number;
}

export interface DeleteSourceDataOptions {
  readonly accountId?: string;
  readonly removeAccounts?: boolean;
}

export interface DeleteSourceDataResult {
  readonly source: string;
  readonly account_ids: readonly string[];
  readonly deleted_accounts: number;
  readonly deleted_items: number;
  readonly originals_owed: number;
  readonly media_owed: number;
  readonly clear_owed_since: number | null;
}

export interface ScopedItemOriginal {
  readonly item: ScopedItem;
  readonly original: ItemOriginal | null;
  readonly parent_external_id: string | null;
}

export interface Store {
  close(): Promise<void>;
  settleJournal(): Promise<StoreJournalState>;
  snapshotTo?(destPath: string): Promise<void>;
  deleteSourceData?(
    source: string,
    options?: DeleteSourceDataOptions,
  ): Promise<DeleteSourceDataResult>;
  /**
   * Executes multiple Store writes inside a single outer SQLite transaction so
   * batch syncs and migrations pay one fsync and one post-commit journal check
   * per batch instead of one per item. Inner Store calls use SQLite savepoints
   * and concurrent external writes wait until the batch commits or rolls back.
   */
  withWriteBatch<T>(fn: (tx: Store) => Promise<T>): Promise<T>;
  placeOriginal(input: {
    readonly item_id: string;
    readonly helper_rel: string;
  }): Promise<'placed' | 'not_wanted' | 'failed'>;
  placeOriginalBytes?(input: {
    readonly item_id: string;
    readonly bytes: Uint8Array;
  }): Promise<'placed' | 'not_wanted' | 'failed'>;

  upsertItem(input: UpsertItemInput): Promise<UpsertItemResult>;
  recordJudgeVerdict(input: RecordJudgeVerdictInput): Promise<RecordJudgeVerdictResult>;
  recordExtractResult(input: RecordExtractResultInput): Promise<UpsertItemResult>;
  importSettledItem(input: ImportSettledItemInput): Promise<ImportSettledItemResult>;
  inspectImportedItems(
    keys: readonly ImportedItemKey[],
  ): Promise<readonly (ImportedItemInspection | null)[]>;
  replaceChunks(input: ReplaceChunksInput): Promise<ReplaceChunksResult>;
  rescreenItem(itemId: string): Promise<RescreenItemResult>;

  getItem(scope: ReadScope, itemId: string): Promise<ScopedItem | null>;
  getItemOriginal?(scope: ReadScope, itemId: string): Promise<ScopedItemOriginal | null>;
  explainItemLevel(scope: ReadScope, itemId: string): Promise<ItemLevelReason | null>;
  getItems(scope: ReadScope, itemIds: readonly string[]): Promise<readonly ScopedItem[]>;
  listItems(scope: ReadScope, query: StoreListItemsQuery): Promise<StoreListItemsResult>;
  listConversations(
    scope: ReadScope,
    query: StoreListConversationsQuery,
  ): Promise<StoreListConversationsResult>;
  listParticipants?(
    scope: ReadScope,
    query: StoreListParticipantsQuery,
  ): Promise<StoreListParticipantsResult>;
  listFolders(scope: ReadScope, query: StoreListFoldersQuery): Promise<StoreListFoldersResult>;
  countItems(
    scope: ReadScope,
    filter: ItemFilter,
    groupBy?: ListGroupBy,
    options?: { readonly limit?: number; readonly cursor?: string },
  ): Promise<{
    readonly exact_count: number;
    readonly buckets: readonly CountBucket[];
    readonly truncated?: boolean;
    readonly next_cursor?: string | null;
  }>;
  getConversationWindow(
    scope: ReadScope,
    conversationId: string,
    limit: number,
    beforeTimestampMs?: number,
  ): Promise<readonly ScopedItem[]>;
  getChunksForItem(
    scope: ReadScope,
    itemId: string,
    window: StoreChunkWindow,
  ): Promise<readonly Chunk[]>;
  searchFts(scope: ReadScope, query: StoreFtsQuery): Promise<StoreFtsResult>;
  searchVectors(scope: ReadScope, query: StoreVectorQuery): Promise<StoreVectorResult>;
  searchTitles(scope: ReadScope, query: StoreTitleQuery): Promise<StoreTitleResult>;
  countSearchMatches(scope: ReadScope, query: StoreSearchCountQuery): Promise<StoreSearchCount>;
  searchNames(
    scope: ReadScope,
    query: string,
    limit?: number,
    kinds?: readonly DisambiguationCandidate['kind'][],
  ): Promise<readonly DisambiguationCandidate[]>;
  getReplyEdges(
    scope: ReadScope,
    itemIds: readonly string[],
    perItem: number,
  ): Promise<readonly ScopedEdge[]>;
  getItemAttachments(
    scope: ReadScope,
    itemIds: readonly string[],
  ): Promise<ReadonlyMap<string, ItemAttachmentInfo>>;
  getCoverageStats(scope: ReadScope, filter?: ItemFilter): Promise<StoreCoverageStats>;
  getCoverageStatsForItems(
    scope: ReadScope,
    itemIds: readonly string[],
  ): Promise<StoreCoverageStats>;
  getIngestionAudit?(scope: ReadScope): Promise<IngestionAuditReport>;
  reconcileIngestion?(input: ReconcileIngestionInput): Promise<ReconcileIngestionResult>;
  pruneFilteredItems?(input?: PruneFilteredItemsInput): Promise<PruneFilteredItemsResult>;

  upsertAccount(input: UpsertAccountInput): Promise<Account>;
  getAccount(accountId: string): Promise<Account | null>;
  listAccounts(filter?: {
    readonly source?: string;
    readonly status?: AccountStatus;
  }): Promise<readonly Account[]>;
  updateAccountHealth(accountId: string, patch: AccountHealthPatch): Promise<Account>;
  renameAccount?(accountId: string, displayName: string): Promise<Account | null>;
  upsertConversation(input: UpsertConversationInput): Promise<Conversation>;
  upsertConversationParticipants?(input: UpsertConversationParticipantsInput): Promise<void>;
  findConversation(accountId: string, externalId: string): Promise<Conversation | null>;
  upsertFolder(input: UpsertFolderInput): Promise<Folder>;
  findFolder?(accountId: string, externalId: string): Promise<Folder | null>;
  findFolderByTarget?(input: {
    readonly account_id?: string;
    readonly source?: string;
    readonly folder: string;
  }): Promise<Folder | null>;
  setFolderSyncMode?(folderId: string, syncMode: SyncMode | null): Promise<Folder | null>;
  getFolderTreeLevel?(scope: ReadScope, input: FolderTreeLevelInput): Promise<FolderTreeLevel>;
  resolveFolderSyncModes?(
    accountId: string,
    folderIds: readonly string[],
  ): Promise<ReadonlyMap<string, SyncMode>>;
  resolveFolderSyncModesByExternalId?(
    accountId: string,
    externalIds: readonly string[],
  ): Promise<ReadonlyMap<string, SyncMode>>;
  applyFolderMembers(input: ApplyFolderMembersInput): Promise<ApplyFolderMembersResult>;
  upsertPerson(input: UpsertPersonInput): Promise<Person>;
  renamePerson?(personId: string, displayName: string): Promise<Person | null>;
  upsertIdentity(input: UpsertIdentityInput): Promise<Identity>;
  findIdentity(key: IdentityKey): Promise<Identity | null>;
  joinPeople(
    fromPersonId: string,
    intoPersonId: string,
    reason: LinkReasonCode,
  ): Promise<JoinPeopleResult>;
  getPersonWithIdentities(
    personId: string,
  ): Promise<{ readonly person: Person; readonly identities: readonly Identity[] } | null>;
  ensureOwnerPerson(): Promise<Person>;
  addPeopleExclusion(personAId: string, personBId: string): Promise<PeopleExclusion>;
  listPeopleExclusions(personId: string): Promise<readonly PeopleExclusion[]>;

  applyOwnerRuleChange(
    change: OwnerRuleChange,
    opts: {
      readonly tap: 'given' | 'none';
      readonly actor: ChangeActor;
      readonly op: string;
      readonly nowMs: number;
    },
  ): Promise<ApplyOwnerRuleChangeResult>;
  checkOwnerRuleChange(change: OwnerRuleChange): Promise<OwnerRuleChangeCheck>;
  upsertOwnerRule(input: UpsertOwnerRuleInput): Promise<{
    readonly rule: OwnerRule;
    readonly affected_item_count: number;
    readonly change_id?: string;
  }>;
  deleteOwnerRule(
    ruleId: string,
    change?: { readonly actor: ChangeActor; readonly op: string },
  ): Promise<{
    readonly deleted: boolean;
    readonly affected_item_count: number;
    readonly change_id?: string;
  }>;
  undoOwnerRuleChange(
    changeId: string,
    nowMs: number,
  ): Promise<{ readonly undone: boolean; readonly affected_item_count: number }>;
  listOwnerRules(
    filter: {
      readonly target_kind?: OwnerRuleTargetKind;
      readonly target_id?: string;
      readonly rule_kind?: OwnerRuleKind;
      readonly exclude_source_origin?: string;
    } | null,
    page: { readonly limit: number; readonly cursor?: string },
  ): Promise<{ readonly rules: readonly OwnerRule[]; readonly next_cursor: string | null }>;

  getActiveIndexVersion(): Promise<string | null>;
  setActiveIndexVersion(
    version: string,
  ): Promise<{ readonly changed: boolean; readonly embed_owed: number }>;
  nextPendingWork(
    stage: WorkStage,
    options: NextPendingWorkOptions,
  ): Promise<readonly PendingWorkItem[]>;
  countPendingWork?(stage: WorkStage): Promise<number>;
  countPendingJudge?(scope: PendingJudgeScope): Promise<number>;
  recordWorkFailure(input: RecordWorkFailureInput): Promise<WorkFailure>;
  clearWorkFailure(itemId: string, stage: WorkStage): Promise<void>;
  listWorkFailures(filter?: {
    readonly stage?: WorkStage;
    readonly parked?: boolean;
    readonly limit?: number;
  }): Promise<readonly WorkFailure[]>;

  recordSpending(input: RecordSpendingInput): Promise<Spending>;
  getDailySpending(
    bucket: string,
    dayUtc: string,
  ): Promise<{
    readonly bucket: string;
    readonly day_utc: string;
    readonly total_microusd: number;
    readonly total_units: number;
  }>;
  listSpending(filter?: {
    readonly bucket?: string;
    readonly day_utc?: string;
    readonly limit?: number;
  }): Promise<readonly Spending[]>;
}

export interface StoreDeps {
  readonly secretScreen: SecretScreen;
  readonly limits: Limits;
  readonly dbFilename?: string;
  readonly readonly?: boolean;
  readonly onSlowSql?: (name: string, durationMs: number) => void;
  /** Number of concurrent read-only WAL worker threads for heavy read queries (0/undefined = main thread). */
  readonly readWorkerPoolSize?: number;
}

export type OpenStore = (dataDir: string, deps: StoreDeps) => Promise<Store>;
