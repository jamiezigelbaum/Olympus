// One shared strictly read-only streaming reader for all ten v1 sources (Plan 12, R24a-e, P15).
// Wall 1: hands every record for an item (unfiltered) to resolveV1ItemLevel; Secret items cross as
//         one minimal 4-key shape built directly (names_releasable is never read).
// Wall 2: every side table joins through buildV1JoinKey / joinKey (including copy version).
// Wall 3 & 5: roots and the reader's tagged stage dir are frozen values; v2DataDir is required.
// Wall 4: createV1Reader(deps) is the single door with zero defaults.
// Wall 6: settings files are read across all locations with conflict stop and entry counting.
// Wall 7: folder sync mode comes from settings alone; file state comes from one pure table.

import { dirname } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  type ExtractStatus,
  type Level,
  type Limits,
  type MediaKind,
  type NormalizedConversation,
  type NormalizedFolder,
  type NormalizedItem,
  type SyncMode,
  type TierSource,
} from '@olympus/memory-core';
import {
  matchingOwnerRules,
  openV1ExtractionReader,
  readV1ManualChoiceRules,
  readV1People,
  readV1XReconcileFolders,
  type MigratedPeopleData,
  type V1ExtractionReader,
} from './v1-aux.ts';
import {
  makeEmptyFileStateCounts,
  resolveV1FileState,
  resolveV1FolderMode,
  resolveV1FolderModeMatch,
  type V1FileStateCount,
  type V1FileStateId,
} from './v1-file-state.ts';
import {
  V1_LEVEL_PLACES,
  resolveV1ItemLevel,
  type V1LevelPlaceId,
  type V1LevelRecord,
  type V1ResolvedLevel,
} from './v1-levels.ts';
import {
  buildMigratedChunks,
  buildSecretItem,
  buildSenderFact,
  choosePrimaryCopy,
  collectItemLevelRecords,
  collectSubjectKeys,
  inferConvKind,
  parseJsonArr,
  parseMs,
  type MigratedChunk,
  type MigratedSecretItem,
} from './v1-records.ts';
import {
  loadV1Settings,
  type MigratedOwnerRule,
  type V1EntryOutcomeCount,
  type V1FolderModeSettings,
  type V1IgnoredSettingsCopy,
} from './v1-settings.ts';
import {
  joinKey,
  openV1TierSetSession,
  v1SubjectKey,
  type WindowVerdictRow,
} from './v1-sidecars.ts';
import {
  discoverV1TierSets,
  inferV2MediaKind,
  isV1FileSource,
  type V1TierSet,
  type V1TrustDomainName,
} from './v1-sources.ts';
import {
  assertNoV2Overlap,
  prepareV1WorkDir,
  resolveV1PathInRoots,
  resolveV1RootSet,
  type V1ReadContext,
  type V1ResolvedRoots,
  type V1StagedStoreReport,
} from './v1-sql.ts';

export type { MigratedChunk, MigratedSecretItem } from './v1-records.ts';
export interface V1ItemParityFact {
  readonly v1_source_id: string;
  readonly v1_provider: string;
  readonly v1_trust_domains: readonly V1TrustDomainName[];
  readonly min_expected_level: Level;
}
export interface MigratedItemSettlement {
  readonly external_id: string;
  readonly tier: Level;
  readonly tier_source: TierSource;
  readonly rejudge_pending: boolean;
  readonly secret_tombstone: boolean;
  readonly extract_status: ExtractStatus;
  readonly extract_error: string | null;
  readonly chunks: readonly MigratedChunk[];
  readonly level_records: readonly V1LevelRecord[];
  readonly v1_parity: V1ItemParityFact;
}
export type MigratedItem = Omit<NormalizedItem, 'media_kind'> & {
  readonly media_kind?: MediaKind;
};
export interface MigratedFolder extends NormalizedFolder {
  readonly sync_mode?: SyncMode | null;
}
export interface MigratedBatch {
  readonly conversations?: readonly NormalizedConversation[];
  readonly folders?: readonly MigratedFolder[];
  readonly items: readonly MigratedItem[];
  readonly cursor?: Readonly<Record<string, unknown>>;
  readonly done?: boolean;
}
export interface MigratedSourceBatch {
  readonly v1_source_id: string;
  readonly source: string;
  readonly part: string;
  readonly slot: string;
  readonly account_external_id: string;
  readonly batch: MigratedBatch;
  readonly settlements: readonly MigratedItemSettlement[];
}
export interface V1LevelPlaceCount {
  recordsRead: number;
  recordsHandedOff: number;
}
export interface V1ReadReport {
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
  readonly levelRecordCounts: Record<V1LevelPlaceId, V1LevelPlaceCount>;
  readonly ownerRuleIdsRead: readonly string[];
  readonly ownerRuleIdsYielded: readonly string[];
  readonly settingsEntryCounts: Readonly<Record<string, V1EntryOutcomeCount>>;
  readonly ignoredSettingsCopies: readonly V1IgnoredSettingsCopy[];
  readonly manualChoiceCounts: V1EntryOutcomeCount;
  readonly fileStateCounts: Record<V1FileStateId, V1FileStateCount>;
  readonly stagedStores: readonly V1StagedStoreReport[];
  readonly removedStagedCopies: readonly string[];
  secretFromOlderCopyCount: number;
  readonly secretFromOlderCopyIds: string[];
  floorAboveOwnerChoiceCount: number;
  readonly floorAboveOwnerChoiceIds: string[];
}
export interface ReadV1Options {
  readonly carryVectors?: boolean;
  readonly compatibleEmbeddingModels?: ReadonlySet<string>;
  readonly batchSize?: number;
  readonly v1Sources?: readonly string[];
  readonly ownerConfigDir?: string | null;
  readonly homeDir?: string;
  readonly whatsappStateDir?: string;
  readonly v2DataDir?: string;
  readonly onReadPath?: (absPath: string) => void;
}
export interface V1ReaderDeps {
  readonly limits: Limits;
  readonly v1Roots: readonly string[];
  readonly workDir: string;
  readonly v2DataDir: string;
  readonly ownerConfigDir: string | null;
}
export interface V1DataRootSnapshot {
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
  readonly report: V1ReadReport;
  readonly ownerRules: readonly MigratedOwnerRule[];
  readonly people: MigratedPeopleData;
  readonly tierSets: readonly V1TierSet[];
  readonly batches: () => Generator<MigratedSourceBatch, void, void>;
}
export interface V1Reader {
  readDataRoot(dataDir: string, options?: ReadV1Options): V1DataRootSnapshot;
  readSourceBatches(
    dataDir: string,
    options?: ReadV1Options,
  ): Generator<MigratedSourceBatch, void, void>;
}

const FAILED_EXTRACT_STATUSES = new Set(['failed', 'failed_terminal', 'failed_retryable']);

function makeEmptyLevelRecordCounts(): Record<V1LevelPlaceId, V1LevelPlaceCount> {
  const out = {} as Record<V1LevelPlaceId, V1LevelPlaceCount>;
  for (const spec of V1_LEVEL_PLACES) out[spec.id] = { recordsRead: 0, recordsHandedOff: 0 };
  return out;
}

function noteReport(
  report: V1ReadReport,
  itemId: string,
  resolved: V1ResolvedLevel,
  levelRecords: readonly V1LevelRecord[],
): void {
  for (const rec of levelRecords) report.levelRecordCounts[rec.place].recordsHandedOff += 1;
  if (resolved.secretFromOlderCopyOnly) {
    report.secretFromOlderCopyCount += 1;
    report.secretFromOlderCopyIds.push(itemId);
  }
  if (resolved.floorAboveOwnerChoice) {
    report.floorAboveOwnerChoiceCount += 1;
    report.floorAboveOwnerChoiceIds.push(itemId);
  }
}

interface AccountBatchBuffer {
  items: MigratedItem[];
  settlements: MigratedItemSettlement[];
  convs: Map<string, NormalizedConversation>;
  folders: Map<string, MigratedFolder>;
}

function flushAccountBuffer(
  set: V1TierSet,
  part: string,
  accountExternalId: string,
  buf: AccountBatchBuffer,
  done: boolean,
): MigratedSourceBatch {
  const out: MigratedSourceBatch = {
    v1_source_id: set.spec.v1SourceId,
    source: set.spec.v2Source,
    part,
    slot: set.slot,
    account_external_id: accountExternalId,
    batch: {
      conversations: [...buf.convs.values()],
      folders: [...buf.folders.values()],
      items: buf.items,
      done,
    },
    settlements: buf.settlements,
  };
  buf.items = [];
  buf.settlements = [];
  buf.convs = new Map();
  buf.folders = new Map();
  return out;
}

interface BatchRunOpts {
  readonly carryVectors: boolean;
  readonly compatibleModels?: ReadonlySet<string>;
  readonly batchSize: number;
  readonly ctx: V1ReadContext;
}

function* readTierSetBatches(
  set: V1TierSet,
  ownerRules: readonly MigratedOwnerRule[],
  folderModeSettings: V1FolderModeSettings,
  extractionReader: V1ExtractionReader,
  report: V1ReadReport,
  opts: BatchRunOpts,
): Generator<MigratedSourceBatch, void, void> {
  const xFolderNames = readV1XReconcileFolders(set.reconcileDbPath, opts.ctx);
  const canCarry = opts.carryVectors && Boolean(opts.compatibleModels?.size);
  const session = openV1TierSetSession(set, opts.ctx, canCarry, opts.compatibleModels);
  const part = set.family ?? set.spec.defaultPart;
  const buffers = new Map<string, AccountBatchBuffer>();
  const getBuf = (accountId: string): AccountBatchBuffer => {
    let b = buffers.get(accountId);
    if (!b) {
      b = { items: [], settlements: [], convs: new Map(), folders: new Map() };
      buffers.set(accountId, b);
    }
    return b;
  };

  try {
    for (const page of session.streamItemPages(opts.batchSize)) {
      const extractions = extractionReader.lookupForItems(page.providerItemIds);
      for (const k of page.keys) {
        const allCopies = page.groups.get(k) ?? [];
        const secRows = page.secrets.get(k) ?? [];
        if (allCopies.length === 0 && secRows.length === 0) continue;
        const ledgerRows = page.ledger.get(k) ?? [];
        const tierCopyRows = page.tierCopies.get(k) ?? [];
        const overrideEntries = page.overrides.get(k) ?? [];
        const intentKinds = page.intents.get(k) ?? [];
        const onlyDeletion =
          intentKinds.includes('deletion') &&
          !intentKinds.includes('secret') &&
          secRows.length === 0;
        if (onlyDeletion && !allCopies.some((c) => c.row.tombstoned === 1)) continue;

        const snifferVerdicts: string[] = [];
        const windowRows: WindowVerdictRow[] = [];
        for (const sk of collectSubjectKeys(allCopies, ledgerRows, tierCopyRows, secRows)) {
          const sv = page.snifferBySubj.get(sk);
          if (sv) snifferVerdicts.push(...sv);
          const wv = page.windowsBySubj.get(sk);
          if (wv) windowRows.push(...wv);
        }

        const activeList = allCopies.filter((c) => c.active);
        const governing = activeList.length > 0 ? activeList : allCopies;
        const primary = governing.length > 0 ? choosePrimaryCopy(governing) : null;
        const row = primary?.row ?? null;
        const sec = secRows[0] ?? null;
        const accountExternalId = row?.account_scope || sec?.account_scope || 'acct-1';
        const chosenChunks = primary
          ? primary.chunks.length > 0
            ? primary.chunks
            : (governing.find((c) => c.chunks.length > 0)?.chunks ?? [])
          : [];
        const fKeys = row ? parseJsonArr(row.folder_keys_json).values : [];
        const labels = row ? parseJsonArr(row.labels_json).values : [];
        const provider = row?.provider ?? sec!.provider;
        const itemId = row?.provider_item_id ?? sec!.provider_item_id;
        const conv = row?.conv ?? sec?.conversation_key ?? '';
        const locator = row ? row.locator_uri : (sec?.locator ?? null);
        const extKey = row
          ? joinKey(
              extractions.hasAccountScope ? row.account_scope : '',
              row.provider,
              row.provider_item_id,
              extractions.hasSourceVersion ? (row.source_version ?? '') : '',
            )
          : '';
        const ext = row ? (extractions.byKey.get(extKey) ?? null) : null;
        const isDel = row?.tombstoned === 1;
        const rawBody =
          !row || isDel
            ? ''
            : chosenChunks.length > 0
              ? chosenChunks.map((c) => c.bounded_text).join('')
              : (ext?.ocrText ?? '');
        const primarySubj = row
          ? v1SubjectKey(row.provider, row.account_scope, row.conv, row.provider_item_id)
          : null;
        const matchedRules = matchingOwnerRules(ownerRules, {
          provider,
          conv,
          locatorUri: locator,
          senderLabel: row?.sender_label ?? null,
          senderId: row?.sender_id ?? null,
          folderKeys: fKeys,
          labels,
        });
        const levelRecords = collectItemLevelRecords({
          allCopies,
          tierCopyRows,
          ledgerRows,
          overrideEntries,
          intentKinds,
          secRows,
          snifferVerdicts,
          windowRows,
          chosenChunks,
          primarySubj,
          rawBody,
          windowsByCopy: page.windowsByCopy,
          matchedRules,
          onRecordRead: (place) => {
            report.levelRecordCounts[place].recordsRead += 1;
          },
        });
        const resolved = resolveV1ItemLevel(levelRecords);
        noteReport(report, itemId, resolved, levelRecords);

        const buf = getBuf(accountExternalId);
        if (buf.items.length >= opts.batchSize) {
          yield flushAccountBuffer(set, part, accountExternalId, buf, false);
        }

        const isSecret = resolved.tier === LEVEL_SECRET;
        const authoredMs = row ? parseMs(row.authored_at) : null;
        const savedAt = row
          ? (parseMs(row.fetched_at) ?? parseMs(row.indexed_at) ?? authoredMs ?? 0)
          : (parseMs(sec?.detected_at ?? null) ?? 0);

        if (isSecret) {
          buf.items.push(
            buildSecretItem({ externalId: itemId, part, authoredAt: authoredMs, savedAt }),
          );
          buf.settlements.push({
            external_id: itemId,
            tier: LEVEL_SECRET,
            tier_source: resolved.tierSource,
            rejudge_pending: false,
            secret_tombstone: true,
            extract_status: 'skipped',
            extract_error: null,
            chunks: [],
            level_records: levelRecords,
            v1_parity: {
              v1_source_id: set.spec.v1SourceId,
              v1_provider: provider,
              v1_trust_domains:
                allCopies.length > 0
                  ? [...new Set(allCopies.map((c) => c.domain))]
                  : ['secure_local'],
              min_expected_level: resolved.minExpectedLevel,
            },
          });
          continue;
        }

        const pathScope = resolveV1FolderModeMatch(
          folderModeSettings,
          set.spec.v1SourceId,
          provider,
          locator,
        );
        const underNamesOnly =
          pathScope?.syncMode === 'names_only' ||
          fKeys.some(
            (fk) =>
              resolveV1FolderMode(folderModeSettings, set.spec.v1SourceId, provider, fk) ===
              'names_only',
          );
        const extFail = !isDel && ext !== null && FAILED_EXTRACT_STATUSES.has(ext.status);
        const neverRead =
          ledgerRows.some((l) => l.content_read === 0) ||
          row?.bytes_available === 0 ||
          ext?.status === 'metadata_only' ||
          ext?.policyDecision === 'metadata_only';

        const outFolders = [...new Set([...fKeys, ...labels])];
        if (!isDel && underNamesOnly && fKeys.length === 0) {
          const fallbackFolder =
            pathScope?.key ??
            (locator && dirname(locator) !== '.' ? dirname(locator) : 'names-only');
          if (!outFolders.includes(fallbackFolder)) outFolders.unshift(fallbackFolder);
        }
        for (const fid of outFolders) {
          if (buf.folders.has(fid)) continue;
          const syncMode = resolveV1FolderMode(
            folderModeSettings,
            set.spec.v1SourceId,
            provider,
            fid,
          );
          const fk = joinKey(xFolderNames.hasAccountId ? accountExternalId : '', 'x', fid);
          buf.folders.set(fid, {
            external_id: fid,
            grouping_kind: set.spec.groupingKind,
            name: xFolderNames.byKey.get(fk) ?? fid,
            ...(syncMode ? { sync_mode: syncMode } : {}),
          });
        }
        if (row && conv && !buf.convs.has(conv)) {
          buf.convs.set(conv, {
            external_id: conv,
            kind: inferConvKind(conv, set.spec.defaultConversationKind),
            title: row.title ?? conv,
          });
        }

        let bodyText: string | null = null;
        let extractStatus: ExtractStatus = 'skipped';
        let extractError: string | null = null;
        let outChunks: MigratedChunk[] = [];
        if (row && !isDel) {
          const fileState = resolveV1FileState({
            underNamesOnly,
            hasText: rawBody.length > 0,
            hasFailedExtract: extFail,
            neverRead,
          });
          if (isV1FileSource(set.spec.v1SourceId) || row.family === 'file') {
            report.fileStateCounts[fileState.id].count += 1;
            report.fileStateCounts[fileState.id].ids.push(itemId);
          }
          bodyText = fileState.keepText ? rawBody : null;
          extractStatus = fileState.extractStatus;
          extractError = fileState.keepError ? (ext?.error ?? 'extract_failed') : null;
          outChunks = fileState.keepText ? buildMigratedChunks(chosenChunks) : [];
        }

        buf.items.push({
          part,
          external_id: itemId,
          conversation_external_id: conv || null,
          ...(outFolders.length > 0 ? { folder_external_ids: outFolders } : {}),
          media_kind: row
            ? inferV2MediaKind(row.mime_type, set.spec, set.family)
            : set.spec.defaultMediaKind,
          title: row ? row.title : null,
          ...(row
            ? { sender: buildSenderFact(row.sender_id, row.sender_label, row.sender_is_owner) }
            : {}),
          canonical_url: locator,
          body_text: bodyText,
          authored_at: authoredMs,
          saved_at: savedAt,
          ...(row ? { saved_at_estimated: primary!.connectorId === 'x_bookmarks_archive' } : {}),
          status: isDel ? 'deleted' : 'live',
        });
        buf.settlements.push({
          external_id: itemId,
          tier: isDel && resolved.tier === LEVEL_PRIVATE ? LEVEL_PRIVATE : resolved.tier,
          tier_source: resolved.tierSource,
          rejudge_pending: !isDel && resolved.rejudgePending,
          secret_tombstone: false,
          extract_status: extractStatus,
          extract_error: extractError,
          chunks: outChunks,
          level_records: levelRecords,
          v1_parity: {
            v1_source_id: set.spec.v1SourceId,
            v1_provider: provider,
            v1_trust_domains:
              allCopies.length > 0
                ? [...new Set(allCopies.map((c) => c.domain))]
                : ['secure_local'],
            min_expected_level: resolved.minExpectedLevel,
          },
        });
      }
    }
    for (const [accountExternalId, buf] of buffers.entries()) {
      if (buf.items.length > 0) yield flushAccountBuffer(set, part, accountExternalId, buf, true);
    }
  } finally {
    session.close();
  }
}

function validateLimits(limits: unknown): Limits {
  if (!limits || typeof limits !== 'object') {
    throw new Error('v1_limits_required: createV1Reader requires a merged Limits object');
  }
  const maxBatch = (limits as Partial<Limits>).PUSH_BATCH_MAX_ITEMS;
  if (typeof maxBatch !== 'number' || !Number.isInteger(maxBatch) || maxBatch < 1) {
    throw new Error('v1_limits_invalid: limits.PUSH_BATCH_MAX_ITEMS must be a positive integer');
  }
  return limits as Limits;
}

/** Sole factory for the v1 read-only migrator reader (Wall 4: one door, zero defaults). */
export function createV1Reader(deps: V1ReaderDeps): V1Reader {
  if (!deps || typeof deps !== 'object') {
    throw new Error(
      'v1_deps_required: createV1Reader requires { limits, v1Roots, workDir, v2DataDir, ownerConfigDir }',
    );
  }
  const limits = validateLimits(deps.limits);
  if (!Array.isArray(deps.v1Roots)) {
    throw new Error('v1_roots_required: createV1Reader requires v1Roots: readonly string[]');
  }
  if (typeof deps.v2DataDir !== 'string' || !deps.v2DataDir.trim()) {
    throw new Error('v1_v2_data_dir_required: createV1Reader requires a non-empty v2DataDir path');
  }
  if (
    deps.ownerConfigDir !== null &&
    (typeof deps.ownerConfigDir !== 'string' || !deps.ownerConfigDir.trim())
  ) {
    throw new Error(
      'v1_owner_config_dir_required: createV1Reader requires ownerConfigDir (a non-empty path or null)',
    );
  }

  const frozenRootSet = resolveV1RootSet(deps.v1Roots, deps.v2DataDir);
  if (deps.ownerConfigDir !== null && frozenRootSet.roots.length > 0) {
    resolveV1PathInRoots(deps.ownerConfigDir, frozenRootSet.roots);
  }
  const { places, removedStagedCopies } = prepareV1WorkDir(
    deps.workDir,
    frozenRootSet.roots,
    deps.v2DataDir,
  );

  const readDataRoot = (dataDir: string, options: ReadV1Options = {}): V1DataRootSnapshot => {
    if (frozenRootSet.roots.length === 0) {
      throw new Error('v1_roots_required: cannot read with an empty v1Roots allowlist');
    }
    const maxBatch = limits.PUSH_BATCH_MAX_ITEMS;
    if (options.batchSize !== undefined) {
      if (!Number.isInteger(options.batchSize) || options.batchSize < 1) {
        throw new Error(`v1_invalid_batch_size: ${String(options.batchSize)}`);
      }
      if (options.batchSize > maxBatch) {
        throw new Error(
          `v1_batch_size_exceeds_limit: batchSize ${options.batchSize} exceeds PUSH_BATCH_MAX_ITEMS cap (${maxBatch})`,
        );
      }
    }
    const batchSize = options.batchSize ?? maxBatch;
    if (options.v2DataDir !== undefined) {
      assertNoV2Overlap(frozenRootSet.roots, [places.writeStageDir], options.v2DataDir);
    }

    const primaryRoot = resolveV1PathInRoots(dataDir, frozenRootSet.roots);
    const resolvedRoots: V1ResolvedRoots =
      frozenRootSet.byPrimary.get(primaryRoot) ??
      Object.freeze({
        primaryRoot,
        roots: frozenRootSet.roots,
        skippedRoots: frozenRootSet.skippedRoots,
        configRoots: Object.freeze([]),
        whatsappLegacyDirs: Object.freeze([]),
        standaloneLinux: false,
      });

    const stagedStores: V1StagedStoreReport[] = [];
    const ctx: V1ReadContext = {
      places,
      onReadPath: options.onReadPath,
      stagedStores,
      stagedSeen: new Set(),
    };

    const filter = options.v1Sources ? new Set(options.v1Sources) : null;
    const effectiveOwnerConfigDir =
      options.ownerConfigDir !== undefined ? options.ownerConfigDir : deps.ownerConfigDir;
    const settings = loadV1Settings(resolvedRoots, ctx, {
      ownerConfigDir: effectiveOwnerConfigDir,
      homeDir: options.homeDir,
    });
    const people = readV1People(resolvedRoots, ctx);
    const tierSets = discoverV1TierSets(resolvedRoots, ctx, {
      whatsappStateDir: options.whatsappStateDir,
    }).filter((s) => !filter || filter.has(s.spec.v1SourceId));
    const { rules: manualRules, counts: manualChoiceCounts } = readV1ManualChoiceRules(
      tierSets,
      ctx,
    );
    const ownerRules = [...settings.ownerRules, ...manualRules];
    const ownerRuleIds = ownerRules.map((r) => r.ruleInput.id ?? r.id);

    const report: V1ReadReport = {
      roots: frozenRootSet.roots,
      skippedRoots: frozenRootSet.skippedRoots,
      levelRecordCounts: makeEmptyLevelRecordCounts(),
      ownerRuleIdsRead: ownerRuleIds,
      ownerRuleIdsYielded: [...ownerRuleIds],
      settingsEntryCounts: settings.settingsEntryCounts,
      ignoredSettingsCopies: settings.ignoredSettingsCopies,
      manualChoiceCounts,
      fileStateCounts: makeEmptyFileStateCounts(),
      stagedStores,
      removedStagedCopies: [...removedStagedCopies],
      secretFromOlderCopyCount: 0,
      secretFromOlderCopyIds: [],
      floorAboveOwnerChoiceCount: 0,
      floorAboveOwnerChoiceIds: [],
    };
    const opts: BatchRunOpts = {
      carryVectors: options.carryVectors === true,
      compatibleModels: options.compatibleEmbeddingModels,
      batchSize,
      ctx,
    };

    return {
      roots: frozenRootSet.roots,
      skippedRoots: frozenRootSet.skippedRoots,
      report,
      ownerRules,
      people,
      tierSets,
      *batches() {
        const extractionReader = openV1ExtractionReader(resolvedRoots, ctx);
        try {
          for (const set of tierSets) {
            yield* readTierSetBatches(
              set,
              ownerRules,
              settings.folderModeSettings,
              extractionReader,
              report,
              opts,
            );
          }
        } finally {
          extractionReader.close();
        }
      },
    };
  };

  return {
    readDataRoot,
    readSourceBatches: (dataDir: string, options: ReadV1Options = {}) =>
      readDataRoot(dataDir, options).batches(),
  };
}
