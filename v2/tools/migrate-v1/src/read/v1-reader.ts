// One shared strictly read-only streaming reader for all ten v1 sources (Plan 12, R24a-e, P15).
// Wall 1: hands every record for an item (unfiltered) to resolveV1ItemLevel; Secret items cross as
//         one minimal 4-key shape built directly (names_releasable is never read).
// Wall 2: every side table joins through buildV1JoinKey / joinKey (including copy version).
// Wall 3 & 5: roots and the reader's tagged stage dir are frozen values; v2DataDir is required.
// Wall 4: createV1Reader(deps) is the single door with zero defaults.
// Wall 6: settings files are read across all locations with per-entry outcomes (no strict flag).
// Wall 7 & 8: folder mode from settings alone; one yield table; one batch buffer in flight.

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
  openV1XFolderReader,
  readV1ManualChoiceRules,
  readV1People,
  type MigratedPeopleData,
  type V1ExtractionReader,
} from './v1-aux.ts';
import {
  makeEmptyFileStateCounts,
  resolveV1FileState,
  resolveV1FolderMode,
  resolveV1FolderModeMatch,
  resolveV1YieldRow,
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
  type SnifferVerdictRow,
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
  assertAbsolutePath,
  prepareV1WorkDir,
  resolveV1PathInRoots,
  resolveV1RootSet,
  type V1ReadContext,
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
  readonly file_state_id?: V1FileStateId | null;
  readonly extract_status: ExtractStatus;
  readonly extract_error: string | null;
  readonly chunks: readonly MigratedChunk[];
  readonly level_records: readonly V1LevelRecord[];
  readonly v1_parity: V1ItemParityFact;
}
export type MigratedItem = Omit<NormalizedItem, 'media_kind'> & { readonly media_kind?: MediaKind };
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
  readonly onReadPath?: (absPath: string) => void;
}
export interface V1ReaderDeps {
  readonly limits: Limits;
  readonly v1Roots: readonly string[];
  readonly workDir: string;
  readonly v2DataDir: string;
  readonly ownerConfigDir: string | null;
  readonly homeDir?: string | null;
  readonly whatsappStateDir?: string | null;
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

const FAILED_EXTRACT = new Set(['failed', 'failed_terminal', 'failed_retryable']);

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

interface BatchBuf {
  items: MigratedItem[];
  settlements: MigratedItemSettlement[];
  convs: Map<string, NormalizedConversation>;
  folders: Map<string, MigratedFolder>;
}

function flushBuf(
  set: V1TierSet,
  part: string,
  account: string,
  buf: BatchBuf,
  done: boolean,
): MigratedSourceBatch {
  const out: MigratedSourceBatch = {
    v1_source_id: set.spec.v1SourceId,
    source: set.spec.v2Source,
    part,
    slot: set.slot,
    account_external_id: account,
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
  const xFolderReader = openV1XFolderReader(set.reconcileDbPath, opts.ctx);
  const canCarry = opts.carryVectors && Boolean(opts.compatibleModels?.size);
  const session = openV1TierSetSession(set, opts.ctx, canCarry, opts.compatibleModels);
  const part = set.family ?? set.spec.defaultPart;
  let activeAccount: string | null = null;
  const buf: BatchBuf = { items: [], settlements: [], convs: new Map(), folders: new Map() };

  try {
    for (const page of session.streamItemPages(opts.batchSize)) {
      const extractions = extractionReader.lookupForItems(page.providerItemIds);
      const pageFolderIds: string[] = [];
      for (const copies of page.groups.values()) {
        for (const c of copies) {
          if (c.row.folder_keys_json)
            pageFolderIds.push(...parseJsonArr(c.row.folder_keys_json).values);
        }
      }
      const xFolderNames = xFolderReader.lookupForFolders(pageFolderIds);

      for (const k of page.keys) {
        const allCopies = page.groups.get(k) ?? [];
        const secRows = page.secrets.get(k) ?? [];
        if (allCopies.length === 0 && secRows.length === 0) continue;
        const ledgerRows = page.ledger.get(k) ?? [];
        const tierCopyRows = page.tierCopies.get(k) ?? [];
        const overrideEntries = page.overrides.get(k) ?? [];
        const intentKinds = page.intents.get(k) ?? [];
        if (
          intentKinds.includes('deletion') &&
          !intentKinds.includes('secret') &&
          secRows.length === 0 &&
          !allCopies.some((c) => c.row.tombstoned === 1)
        ) {
          continue;
        }

        const snifferVerdicts: SnifferVerdictRow[] = [];
        const windowRows: WindowVerdictRow[] = [];
        for (const sk of collectSubjectKeys(allCopies, ledgerRows, tierCopyRows, secRows)) {
          const sv = page.snifferBySubj.get(sk);
          if (sv) snifferVerdicts.push(...sv);
          const wv = page.windowsBySubj.get(sk);
          if (wv) windowRows.push(...wv);
        }

        const activeCopies = allCopies.filter((c) => c.active);
        const governing = activeCopies.length > 0 ? activeCopies : allCopies;
        const primary = governing.length > 0 ? choosePrimaryCopy(governing) : null;
        const row = primary?.row ?? null;
        const sec = secRows[0] ?? null;
        const account = row?.account_scope || sec?.account_scope || 'acct-1';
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
        const ext = row
          ? (extractions.byKey.get(
              joinKey(
                extractions.hasAccountScope ? row.account_scope : '',
                row.provider,
                row.provider_item_id,
                extractions.hasSourceVersion ? (row.source_version ?? '') : '',
              ),
            ) ?? null)
          : null;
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
          primaryContentHash: row?.content_hash ?? null,
          rawBody,
          windowsByCopy: page.windowsByCopy,
          matchedRules,
          onRecordRead: (place) => {
            report.levelRecordCounts[place].recordsRead += 1;
          },
        });
        const resolved = resolveV1ItemLevel(levelRecords);
        noteReport(report, itemId, resolved, levelRecords);

        if (
          activeAccount !== null &&
          buf.items.length > 0 &&
          (activeAccount !== account || buf.items.length >= opts.batchSize)
        ) {
          yield flushBuf(set, part, activeAccount, buf, false);
        }
        activeAccount = account;

        const yieldRow = resolveV1YieldRow({
          hasStoreRow: row !== null,
          isDeleted: isDel,
          isSecret: resolved.tier === LEVEL_SECRET,
        });
        const authoredMs = row ? parseMs(row.authored_at) : null;
        const savedAt = row
          ? (parseMs(row.fetched_at) ?? parseMs(row.indexed_at) ?? authoredMs ?? 0)
          : (parseMs(sec?.detected_at ?? null) ?? 0);

        const pathScope = resolveV1FolderModeMatch(
          folderModeSettings,
          set.spec.v1SourceId,
          provider,
          locator,
        );
        const fKeyModes = fKeys.map((fk) =>
          resolveV1FolderMode(folderModeSettings, set.spec.v1SourceId, provider, fk),
        );
        const underNamesOnly =
          pathScope?.syncMode === 'names_only' ||
          pathScope?.syncMode === 'skip' ||
          fKeyModes.includes('names_only') ||
          fKeyModes.includes('skip');
        const fileState =
          yieldRow.carryFileStateId && !isDel
            ? resolveV1FileState({
                underNamesOnly,
                hasText: rawBody.length > 0,
                hasFailedExtract: !isDel && ext !== null && FAILED_EXTRACT.has(ext.status),
                neverRead:
                  ledgerRows.some((l) => l.content_read === 0) ||
                  row?.bytes_available === 0 ||
                  ext?.status === 'metadata_only' ||
                  ext?.policyDecision === 'metadata_only',
              })
            : null;
        const fileStateId =
          fileState && (isV1FileSource(set.spec.v1SourceId) || row?.family === 'file')
            ? fileState.id
            : null;
        if (fileStateId) {
          report.fileStateCounts[fileStateId].count += 1;
          report.fileStateCounts[fileStateId].ids.push(itemId);
        }

        const parity: V1ItemParityFact = {
          v1_source_id: set.spec.v1SourceId,
          v1_provider: provider,
          v1_trust_domains:
            allCopies.length > 0 ? [...new Set(allCopies.map((c) => c.domain))] : ['secure_local'],
          min_expected_level: resolved.minExpectedLevel,
        };
        const isTombstone = yieldRow.yields === 'secret_tombstone';

        if (isTombstone) {
          buf.items.push(
            buildSecretItem({ externalId: itemId, part, authoredAt: authoredMs, savedAt }),
          );
        } else {
          const outFolders = [...new Set([...fKeys, ...labels])];
          if (!isDel && underNamesOnly && fKeys.length === 0) {
            const fallback =
              pathScope?.key ??
              (locator && dirname(locator) !== '.' ? dirname(locator) : 'names-only');
            if (!outFolders.includes(fallback)) outFolders.unshift(fallback);
          }
          for (const fid of outFolders) {
            if (buf.folders.has(fid)) continue;
            const syncMode = resolveV1FolderMode(
              folderModeSettings,
              set.spec.v1SourceId,
              provider,
              fid,
            );
            const fk = joinKey(xFolderNames.hasAccountId ? account : '', 'x', fid);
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
            body_text: fileState?.keepText ? rawBody : null,
            authored_at: authoredMs,
            saved_at: savedAt,
            ...(row ? { saved_at_estimated: primary!.connectorId === 'x_bookmarks_archive' } : {}),
            status: yieldRow.yields === 'deleted_item' ? 'deleted' : 'live',
          });
        }

        buf.settlements.push({
          external_id: itemId,
          tier: isTombstone
            ? LEVEL_SECRET
            : isDel && resolved.tier === LEVEL_PRIVATE
              ? LEVEL_PRIVATE
              : resolved.tier,
          tier_source: resolved.tierSource,
          rejudge_pending: !isTombstone && !isDel && resolved.rejudgePending,
          secret_tombstone: isTombstone,
          file_state_id: fileStateId,
          extract_status: isTombstone ? 'skipped' : (fileState?.extractStatus ?? 'skipped'),
          extract_error:
            !isTombstone && fileState?.keepError ? (ext?.error ?? 'extract_failed') : null,
          chunks: !isTombstone && fileState?.keepText ? buildMigratedChunks(chosenChunks) : [],
          level_records: levelRecords,
          v1_parity: parity,
        });
      }
    }
    if (activeAccount !== null && buf.items.length > 0) {
      yield flushBuf(set, part, activeAccount, buf, true);
    }
  } finally {
    session.close();
    xFolderReader.close();
  }
}

function assertDeps(deps: V1ReaderDeps): Limits {
  if (!deps || typeof deps !== 'object') {
    throw new Error(
      'v1_deps_required: createV1Reader requires { limits, v1Roots, workDir, v2DataDir, ownerConfigDir }',
    );
  }
  const lim = deps.limits as Partial<Limits> | undefined;
  if (!lim || typeof lim !== 'object') {
    throw new Error('v1_limits_required: createV1Reader requires a merged Limits object');
  }
  if (
    typeof lim.PUSH_BATCH_MAX_ITEMS !== 'number' ||
    !Number.isInteger(lim.PUSH_BATCH_MAX_ITEMS) ||
    lim.PUSH_BATCH_MAX_ITEMS < 1
  ) {
    throw new Error('v1_limits_invalid: limits.PUSH_BATCH_MAX_ITEMS must be a positive integer');
  }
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
  return deps.limits;
}

/** Sole factory for the v1 read-only migrator reader (Wall 4: one door, zero defaults). */
export function createV1Reader(deps: V1ReaderDeps): V1Reader {
  const limits = assertDeps(deps);
  const frozenRootSet = resolveV1RootSet(deps.v1Roots, deps.v2DataDir, {
    ownerConfigDir: deps.ownerConfigDir,
    homeDir: deps.homeDir ?? null,
    whatsappStateDir: deps.whatsappStateDir ?? null,
  });
  const { places, removedStagedCopies } = prepareV1WorkDir(
    deps.workDir,
    frozenRootSet.roots,
    deps.v2DataDir,
  );

  const readDataRoot = (dataDir: string, options: ReadV1Options = {}): V1DataRootSnapshot => {
    assertAbsolutePath(dataDir, 'dataDir');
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
    const primaryRoot = resolveV1PathInRoots(dataDir, frozenRootSet.roots);
    const resolvedRoots = frozenRootSet.byPrimary.get(primaryRoot);
    if (!resolvedRoots) {
      throw new Error(
        `v1_root_not_in_allowlist: ${dataDir} (${primaryRoot}) is not one of the configured v1Roots`,
      );
    }

    const stagedStores: V1StagedStoreReport[] = [];
    const ctx: V1ReadContext = {
      places,
      onReadPath: options.onReadPath,
      stagedStores,
      stagedSeen: new Set(),
    };
    const filter = options.v1Sources ? new Set(options.v1Sources) : null;
    const settings = loadV1Settings(resolvedRoots, ctx, {
      ownerConfigDir: frozenRootSet.ownerConfigDir,
      homeConfigRoots: frozenRootSet.homeConfigRoots,
    });
    const people = readV1People(resolvedRoots, ctx);
    const tierSets = discoverV1TierSets(resolvedRoots, ctx, {
      whatsappStateDir: frozenRootSet.whatsappStateDir,
      extraWhatsappDirs: frozenRootSet.whatsappLegacyDirs,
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
