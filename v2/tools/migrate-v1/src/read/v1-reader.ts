// One shared strictly read-only streaming reader for all ten v1 sources (Plan 12, R24a-e, P15).
// Wall 1: hands every record for an item (unfiltered) to resolveV1ItemLevel; Secret items cross as
//         one minimal 4-key shape built directly (names_releasable is never read).
// Wall 2: every side table joins through buildV1JoinKey / joinKey (including copy version).
// Wall 3 & 5: roots and the reader's tagged stage dir are frozen values; v2DataDir is required.
// Wall 4: createV1Reader(deps) is the single door with zero defaults.
// Wall 6: every settings copy is checked whole against its closed shape before reading entries.
// Wall 7 & 8: 5-row yield table decides every yielded field; five bounded sizes; counts-only report.

import { dirname } from 'node:path';
import {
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
  streamV1PeoplePages,
  type MigratedPeoplePage,
  type V1ExtractionReader,
} from './v1-aux.ts';
import {
  makeEmptyFileStateCounts,
  makeEmptyFileYieldCounts,
  resolveV1FileState,
  resolveV1FolderMode,
  resolveV1FolderModeMatch,
  resolveV1YieldLevel,
  resolveV1YieldRow,
  type V1FileStateCount,
  type V1FileStateId,
  type V1FileYieldCountKey,
  type V1YieldRow,
} from './v1-file-state.ts';
import {
  V1_LEVEL_PLACES,
  resolveV1ItemLevel,
  type V1LevelPlaceId,
  type V1LevelRecord,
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
  type V1SettingsEntryCount,
} from './v1-settings.ts';
import {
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
  V1_BATCH_MAX_BYTES,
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
  readonly ownerRulesReadCount: number;
  readonly ownerRulesYieldedCount: number;
  readonly settingsEntryCounts: Readonly<Record<string, V1SettingsEntryCount>>;
  readonly ignoredSettingsCopies: readonly V1IgnoredSettingsCopy[];
  readonly manualChoiceCounts: V1EntryOutcomeCount;
  readonly fileStateCounts: Record<V1FileStateId, V1FileStateCount>;
  readonly fileYieldCounts: Record<V1FileYieldCountKey, number>;
  readonly stagedStores: readonly V1StagedStoreReport[];
  readonly removedStagedCopies: readonly string[];
  secretFromOlderCopyCount: number;
  floorAboveOwnerChoiceCount: number;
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
  readonly tierSets: readonly V1TierSet[];
  readonly pages: () => Generator<MigratedPeoplePage | MigratedSourceBatch, void, void>;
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
const EMPTY_INTENT = Object.freeze({ secretCount: 0, hasDeletion: false });
const utf8Bytes = (s: string | null | undefined): number => (s ? Buffer.byteLength(s, 'utf8') : 0);

interface BatchBuf {
  items: MigratedItem[];
  settlements: MigratedItemSettlement[];
  convs: Map<string, NormalizedConversation>;
  folders: Map<string, MigratedFolder>;
  bytes: number;
}

function measureItemBytes(item: MigratedItem, settlement: MigratedItemSettlement): number {
  let bytes =
    utf8Bytes(item.body_text) +
    utf8Bytes(item.title) +
    utf8Bytes(item.canonical_url) +
    utf8Bytes(settlement.extract_error);
  for (const ch of settlement.chunks) bytes += utf8Bytes(ch.text) + (ch.embedding?.byteLength ?? 0);
  return bytes;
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
  Object.assign(buf, {
    items: [],
    settlements: [],
    convs: new Map(),
    folders: new Map(),
    bytes: 0,
  });
  return out;
}

function* readTierSetBatches(
  set: V1TierSet,
  ownerRules: readonly MigratedOwnerRule[],
  folderModeSettings: V1FolderModeSettings,
  extractionReader: V1ExtractionReader,
  report: V1ReadReport,
  opts: {
    carryVectors: boolean;
    compatibleModels?: ReadonlySet<string>;
    batchSize: number;
    ctx: V1ReadContext;
  },
): Generator<MigratedSourceBatch, void, void> {
  const xFolderReader = openV1XFolderReader(set.reconcileDbPath, opts.ctx);
  const canCarry = opts.carryVectors && Boolean(opts.compatibleModels?.size);
  const session = openV1TierSetSession(set, opts.ctx, canCarry, opts.compatibleModels);
  const part = set.family ?? set.spec.defaultPart;
  let activeAccount: string | null = null;
  const buf: BatchBuf = {
    items: [],
    settlements: [],
    convs: new Map(),
    folders: new Map(),
    bytes: 0,
  };

  try {
    for (const page of session.streamItemPages(opts.batchSize)) {
      for (const k of page.keys) {
        const allCopies = page.groups.get(k) ?? [];
        const secRows = page.secrets.get(k) ?? [];
        if (allCopies.length === 0 && secRows.length === 0) continue;
        const ledgerRows = page.ledger.get(k) ?? [];
        const tierCopyRows = page.tierCopies.get(k) ?? [];
        const overrideEntries = page.overrides.get(k) ?? [];
        const intentFact = page.intentFacts.get(k) ?? EMPTY_INTENT;
        if (
          intentFact.hasDeletion &&
          intentFact.secretCount === 0 &&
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
          ? extractionReader.lookupItem({
              account: row.account_scope,
              provider: row.provider,
              providerItemId: row.provider_item_id,
              sourceVersion: row.source_version ?? '',
            })
          : null;
        const rawBody =
          !row || row.tombstoned === 1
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
          intentFact,
          secRows,
          snifferVerdicts,
          windowRows,
          chosenChunks,
          primarySubj,
          primaryContentHash: row?.content_hash ?? null,
          rawBody,
          hasWindowVerdict: page.hasWindowVerdict,
          matchedRules,
          onRecordRead: (place) => {
            report.levelRecordCounts[place].recordsRead += 1;
          },
        });
        const resolved = resolveV1ItemLevel(levelRecords);
        for (const rec of levelRecords) report.levelRecordCounts[rec.place].recordsHandedOff += 1;
        if (resolved.secretFromOlderCopyOnly) report.secretFromOlderCopyCount += 1;
        if (resolved.floorAboveOwnerChoice) report.floorAboveOwnerChoiceCount += 1;

        // Single row lookup: every yielded field and count bucket comes strictly from yieldRow.
        const yieldRow = resolveV1YieldRow({
          hasStoreRow: row !== null,
          isDeleted: row?.tombstoned === 1,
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
        const isFile = isV1FileSource(set.spec.v1SourceId) || row?.family === 'file';
        const fileState = yieldRow.carryFileStateId
          ? resolveV1FileState({
              underNamesOnly,
              hasText: rawBody.length > 0,
              hasFailedExtract: ext !== null && FAILED_EXTRACT.has(ext.status),
              neverRead:
                ledgerRows.some((l) => l.content_read === 0) ||
                row?.bytes_available === 0 ||
                ext?.status === 'metadata_only' ||
                ext?.policyDecision === 'metadata_only',
            })
          : null;
        const fileStateId = fileState && isFile ? fileState.id : null;
        if (isFile) report.fileYieldCounts[yieldRow.count] += 1;
        if (fileStateId) report.fileStateCounts[fileStateId].count += 1;

        const buildStandard = (status: 'live' | 'deleted') => {
          const outIds = [...new Set([...fKeys, ...labels])];
          if (yieldRow.carryText && underNamesOnly && fKeys.length === 0) {
            const fb =
              pathScope?.key ??
              (locator && dirname(locator) !== '.' ? dirname(locator) : 'names-only');
            if (!outIds.includes(fb)) outIds.unshift(fb);
          }
          return {
            item: {
              part,
              external_id: itemId,
              conversation_external_id: conv || null,
              ...(outIds.length > 0 ? { folder_external_ids: outIds } : {}),
              media_kind: row
                ? inferV2MediaKind(row.mime_type, set.spec, set.family)
                : set.spec.defaultMediaKind,
              title: row ? row.title : null,
              ...(row
                ? { sender: buildSenderFact(row.sender_id, row.sender_label, row.sender_is_owner) }
                : {}),
              canonical_url: locator,
              body_text: yieldRow.carryText && fileState?.keepText ? rawBody : null,
              authored_at: authoredMs,
              saved_at: savedAt,
              ...(row
                ? { saved_at_estimated: primary!.connectorId === 'x_bookmarks_archive' }
                : {}),
              status,
            } as MigratedItem,
            folders: outIds.map((fid): MigratedFolder => {
              const m = resolveV1FolderMode(folderModeSettings, set.spec.v1SourceId, provider, fid);
              return {
                external_id: fid,
                grouping_kind: set.spec.groupingKind,
                name: xFolderReader.lookupFolder(account, fid) ?? fid,
                ...(m ? { sync_mode: m } : {}),
              };
            }),
            conv:
              row && conv
                ? ({
                    external_id: conv,
                    kind: inferConvKind(conv, set.spec.defaultConversationKind),
                    title: row.title ?? conv,
                  } as NormalizedConversation)
                : null,
          };
        };
        const emitted = (
          {
            secret_tombstone: () => ({
              item: buildSecretItem({ externalId: itemId, part, authoredAt: authoredMs, savedAt }),
              folders: [] as MigratedFolder[],
              conv: null as NormalizedConversation | null,
            }),
            deleted_item: () => buildStandard('deleted'),
            live_item: () => buildStandard('live'),
          } satisfies Record<V1YieldRow['yields'], () => unknown>
        )[yieldRow.yields]();
        const settlement: MigratedItemSettlement = {
          external_id: itemId,
          tier: resolveV1YieldLevel(yieldRow.levelRule, resolved.tier),
          tier_source: resolved.tierSource,
          rejudge_pending: yieldRow.carryRejudge && resolved.rejudgePending,
          secret_tombstone: yieldRow.secretTombstone,
          file_state_id: fileStateId,
          extract_status: yieldRow.carryText ? (fileState?.extractStatus ?? 'skipped') : 'skipped',
          extract_error:
            yieldRow.carryExtractError && fileState?.keepError
              ? (ext?.error ?? 'extract_failed')
              : null,
          chunks:
            yieldRow.carryChunks && fileState?.keepText ? buildMigratedChunks(chosenChunks) : [],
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
        };

        const itemBytes = measureItemBytes(emitted.item, settlement);
        if (
          activeAccount !== null &&
          buf.items.length > 0 &&
          (activeAccount !== account ||
            buf.items.length >= opts.batchSize ||
            buf.bytes + itemBytes > V1_BATCH_MAX_BYTES)
        ) {
          yield flushBuf(set, part, activeAccount, buf, false);
        }
        activeAccount = account;
        for (const folder of emitted.folders) {
          if (!buf.folders.has(folder.external_id)) buf.folders.set(folder.external_id, folder);
        }
        if (emitted.conv && !buf.convs.has(emitted.conv.external_id)) {
          buf.convs.set(emitted.conv.external_id, emitted.conv);
        }
        buf.items.push(emitted.item);
        buf.settlements.push(settlement);
        buf.bytes += itemBytes;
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
  const req = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(msg);
  };
  req(Boolean(deps && typeof deps === 'object'), 'v1_deps_required: missing V1ReaderDeps');
  const lim = deps.limits as Partial<Limits> | undefined;
  req(Boolean(lim && typeof lim === 'object'), 'v1_limits_required: missing merged Limits');
  req(
    typeof lim?.PUSH_BATCH_MAX_ITEMS === 'number' &&
      Number.isInteger(lim.PUSH_BATCH_MAX_ITEMS) &&
      lim.PUSH_BATCH_MAX_ITEMS >= 1,
    'v1_limits_invalid: PUSH_BATCH_MAX_ITEMS must be a positive integer',
  );
  req(Array.isArray(deps.v1Roots), 'v1_roots_required: missing v1Roots');
  req(
    typeof deps.v2DataDir === 'string' && Boolean(deps.v2DataDir.trim()),
    'v1_v2_data_dir_required: missing v2DataDir',
  );
  req(
    deps.ownerConfigDir === null ||
      (typeof deps.ownerConfigDir === 'string' && Boolean(deps.ownerConfigDir.trim())),
    'v1_owner_config_dir_required: ownerConfigDir must be a non-empty path or null',
  );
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
    if (frozenRootSet.roots.length === 0)
      throw new Error('v1_roots_required: cannot read with an empty v1Roots allowlist');
    const maxBatch = limits.PUSH_BATCH_MAX_ITEMS;
    if (options.batchSize !== undefined) {
      if (!Number.isInteger(options.batchSize) || options.batchSize < 1)
        throw new Error(`v1_invalid_batch_size: ${String(options.batchSize)}`);
      if (options.batchSize > maxBatch)
        throw new Error(
          `v1_batch_size_exceeds_limit: batchSize ${options.batchSize} exceeds PUSH_BATCH_MAX_ITEMS cap (${maxBatch})`,
        );
    }
    const batchSize = options.batchSize ?? maxBatch;
    const primaryRoot = resolveV1PathInRoots(dataDir, frozenRootSet.roots);
    const resolvedRoots = frozenRootSet.byPrimary.get(primaryRoot);
    if (!resolvedRoots)
      throw new Error(
        `v1_root_not_in_allowlist: ${dataDir} (${primaryRoot}) is not one of the configured v1Roots`,
      );
    const activeRoots = resolvedRoots;

    const stagedStores: V1StagedStoreReport[] = [];
    const ctx: V1ReadContext = {
      places,
      onReadPath: options.onReadPath,
      stagedStores,
      stagedSeen: new Set(),
    };
    const filter = options.v1Sources ? new Set(options.v1Sources) : null;
    const settings = loadV1Settings(activeRoots, ctx, {
      ownerConfigDir: frozenRootSet.ownerConfigDir,
      homeConfigRoots: frozenRootSet.homeConfigRoots,
    });
    const tierSets = discoverV1TierSets(activeRoots, ctx, {
      whatsappStateDir: frozenRootSet.whatsappStateDir,
      extraWhatsappDirs: frozenRootSet.whatsappLegacyDirs,
    }).filter((s) => !filter || filter.has(s.spec.v1SourceId));
    const { rules: manualRules, counts: manualChoiceCounts } = readV1ManualChoiceRules(
      tierSets,
      ctx,
    );
    const ownerRules = [...settings.ownerRules, ...manualRules];
    const levelRecordCounts = Object.fromEntries(
      V1_LEVEL_PLACES.map((s) => [s.id, { recordsRead: 0, recordsHandedOff: 0 }]),
    ) as Record<V1LevelPlaceId, V1LevelPlaceCount>;

    const report: V1ReadReport = {
      roots: frozenRootSet.roots,
      skippedRoots: frozenRootSet.skippedRoots,
      levelRecordCounts,
      ownerRulesReadCount: ownerRules.length,
      ownerRulesYieldedCount: ownerRules.length,
      settingsEntryCounts: settings.settingsEntryCounts,
      ignoredSettingsCopies: settings.ignoredSettingsCopies,
      manualChoiceCounts,
      fileStateCounts: makeEmptyFileStateCounts(),
      fileYieldCounts: makeEmptyFileYieldCounts(),
      stagedStores,
      removedStagedCopies: [...removedStagedCopies],
      secretFromOlderCopyCount: 0,
      floorAboveOwnerChoiceCount: 0,
    };
    function* batches(): Generator<MigratedSourceBatch, void, void> {
      const extractionReader = openV1ExtractionReader(activeRoots, ctx);
      try {
        for (const set of tierSets) {
          yield* readTierSetBatches(
            set,
            ownerRules,
            settings.folderModeSettings,
            extractionReader,
            report,
            {
              carryVectors: options.carryVectors === true,
              compatibleModels: options.compatibleEmbeddingModels,
              batchSize,
              ctx,
            },
          );
        }
      } finally {
        extractionReader.close();
      }
    }

    return {
      roots: frozenRootSet.roots,
      skippedRoots: frozenRootSet.skippedRoots,
      report,
      ownerRules,
      tierSets,
      *pages() {
        yield* streamV1PeoplePages(activeRoots, ctx);
        yield* batches();
      },
      batches,
    };
  };

  return {
    readDataRoot,
    readSourceBatches: (dataDir: string, options: ReadV1Options = {}) =>
      readDataRoot(dataDir, options).batches(),
  };
}
