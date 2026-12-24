import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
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
  resolveV1ItemPolicy,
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
  canonicalV1ExternalId,
  choosePrimaryCopy,
  collectItemLevelRecords,
  inferConvKind,
  parseJsonStrings,
  parseMs,
  v1SubjectKey,
  type MigratedChunk,
  type RawRow,
} from './v1-records.ts';
import {
  loadV1Settings,
  resolveV1AccountConfig,
  type MigratedOwnerRule,
  type V1AppliedSettingsEntry,
  type V1EntryOutcomeCount,
  type V1IgnoredSettingsCopy,
  type V1SettingsEntryCount,
} from './v1-settings.ts';
import { openV1TierSetSession } from './v1-sidecars.ts';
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
  assertAllowedV1Path,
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
  readonly extract_partial?: boolean;
  readonly extract_error: string | null;
  readonly ocr?: boolean;
  readonly original_path?: string | null;
  readonly mime_type?: string | null;
  readonly size_bytes?: number | null;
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
  readonly config_json?: string;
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
const WA_MEDIA_LOCATOR_PFX = 'whatsapp-media-file:v1:';

function resolveKeptOriginal(
  row: {
    readonly deferred_locator: string | null;
    readonly bytes_available: number | null;
    readonly mime_type: string | null;
    readonly size_bytes: number | null;
  } | null,
  readRoots: readonly string[],
): {
  readonly original_path: string;
  readonly mime_type: string | null;
  readonly size_bytes: number | null;
} | null {
  if (!row?.deferred_locator || row.bytes_available === 0) return null;
  if (!row.deferred_locator.startsWith(WA_MEDIA_LOCATOR_PFX)) return null;
  const rawPath = row.deferred_locator.slice(WA_MEDIA_LOCATOR_PFX.length);
  if (!isAbsolute(rawPath)) return null;
  let realPath: string;
  try {
    realPath = resolveV1PathInRoots(rawPath, readRoots);
  } catch {
    return null;
  }
  if (!existsSync(realPath)) return null;
  const st = statSync(realPath);
  if (!st.isFile()) return null;
  return {
    original_path: rawPath,
    mime_type: row.mime_type ?? null,
    size_bytes: typeof row.size_bytes === 'number' ? row.size_bytes : st.size,
  };
}

interface BatchBuf {
  items: MigratedItem[];
  settlements: MigratedItemSettlement[];
  convs: Map<string, NormalizedConversation>;
  folders: Map<string, MigratedFolder>;
  bytes: number;
}

/** Walks the whole yielded value and counts every string (UTF-8) and byte buffer, whatever its name. */
function measureValueBytes(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (value instanceof Uint8Array) return value.byteLength;
  if (!value || typeof value !== 'object') return 0;
  let total = 0;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) total += measureValueBytes(value[i]);
    return total;
  }
  const rec = value as Record<string, unknown>;
  for (const key in rec) if (Object.hasOwn(rec, key)) total += measureValueBytes(rec[key]);
  return total;
}

function measureItemBytes(item: MigratedItem, settlement: MigratedItemSettlement): number {
  return measureValueBytes(item) + measureValueBytes(settlement);
}

const emptyBuf = (): BatchBuf => ({
  items: [],
  settlements: [],
  convs: new Map(),
  folders: new Map(),
  bytes: 0,
});

function flushBuf(
  set: V1TierSet,
  part: string,
  account: string,
  configJson: string | null,
  buf: BatchBuf,
  done: boolean,
): MigratedSourceBatch {
  const out: MigratedSourceBatch = {
    v1_source_id: set.spec.v1SourceId,
    source: set.spec.v2Source,
    part,
    slot: set.slot,
    account_external_id: account,
    ...(configJson ? { config_json: configJson } : {}),
    batch: {
      conversations: [...buf.convs.values()],
      folders: [...buf.folders.values()],
      items: buf.items,
      done,
    },
    settlements: buf.settlements,
  };
  Object.assign(buf, emptyBuf());
  return out;
}

const RAW_JID_RE = /@(?:s\.whatsapp\.net|lid|g\.us|c\.us|broadcast|newsletter)$/i;
const RAW_PHONE_RE = /^\+?\d[\d\s\-()]{5,}$/;
const ATTACHMENT_FILENAME_RE =
  /^(?:(?:IMG|VID|AUD|PTT|DOC|WA)[-_][A-Za-z0-9_-]+|[^\n/\\]{1,180}\.(?:jpe?g|png|gif|webp|heic|heif|bmp|tiff?|mp4|mov|m4v|avi|mkv|webm|mp3|m4a|ogg|opus|wav|aac|flac|pdf|docx?|xlsx?|pptx?|csv|txt|rtf|zip|tar|gz|7z|vcf|ics))$/i;

function isFallbackConvTitle(title: string | null | undefined, convId: string): boolean {
  const s = typeof title === 'string' ? title.trim() : '';
  if (!s || s === convId) return true;
  return RAW_JID_RE.test(s) || RAW_PHONE_RE.test(s) || ATTACHMENT_FILENAME_RE.test(s);
}

function loadV1WhatsAppGroupNames(
  dataDir: string,
  ctx: V1ReadContext,
  extraDirs: {
    readonly whatsappStateDir: string | null;
    readonly whatsappLegacyDirs: readonly string[];
  },
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const candidateDirs = [
    join(dataDir, 'whatsapp-live'),
    ...(extraDirs.whatsappStateDir ? [extraDirs.whatsappStateDir] : []),
    ...extraDirs.whatsappLegacyDirs,
  ];
  for (const dir of candidateDirs) {
    const file = join(dir, 'group-names.json');
    if (!existsSync(file)) continue;
    try {
      const checked = assertAllowedV1Path(file, ctx);
      const raw = JSON.parse(readFileSync(checked, 'utf8')) as {
        readonly groups?: Record<string, unknown>;
      };
      const groups = raw?.groups;
      if (!groups || typeof groups !== 'object' || Array.isArray(groups)) continue;
      for (const [jid, val] of Object.entries(groups)) {
        if (typeof val !== 'string') continue;
        const clean = val.trim();
        const key = jid.trim().toLowerCase();
        if (key && clean && !RAW_JID_RE.test(clean) && !names.has(key)) {
          names.set(key, clean);
        }
      }
    } catch {
      // Best-effort: skip unreadable or out-of-root snapshots.
    }
  }
  return names;
}

function resolveV1ConversationTitle(params: {
  readonly conv: string;
  readonly convKind: NormalizedConversation['kind'];
  readonly provider: string;
  readonly itemTitle: string | null;
  readonly mediaKind: MediaKind;
  readonly senderLabel: string | null;
  readonly senderIsOwner: number | null;
  readonly whatsappGroupNames: ReadonlyMap<string, string>;
}): string {
  const { conv, convKind, provider, itemTitle, mediaKind, senderLabel, senderIsOwner } = params;
  const cleanItemTitle = itemTitle?.trim() || '';
  const itemTitleUsable =
    Boolean(cleanItemTitle) &&
    !RAW_JID_RE.test(cleanItemTitle) &&
    !(mediaKind !== 'text' && ATTACHMENT_FILENAME_RE.test(cleanItemTitle)) &&
    !ATTACHMENT_FILENAME_RE.test(cleanItemTitle);
  const cleanSender = senderIsOwner !== 1 ? senderLabel?.trim() || '' : '';
  const senderUsable = Boolean(cleanSender) && !RAW_JID_RE.test(cleanSender);

  if (provider === 'whatsapp') {
    if (convKind === 'group') {
      const mapped = params.whatsappGroupNames.get(conv.trim().toLowerCase());
      if (mapped) return mapped;
      return itemTitleUsable ? cleanItemTitle : '';
    }
    if (convKind === 'dm') {
      if (senderUsable) return cleanSender;
      if (itemTitleUsable) return cleanItemTitle;
      return '';
    }
  }
  if (convKind === 'dm' && !itemTitleUsable && senderUsable) {
    return cleanSender;
  }
  if (itemTitleUsable) return cleanItemTitle;
  return itemTitle ?? conv;
}

function* readTierSetBatches(
  set: V1TierSet,
  appliedSettings: readonly V1AppliedSettingsEntry[],
  extractionReader: V1ExtractionReader,
  report: V1ReadReport,
  opts: {
    carryVectors: boolean;
    batchSize: number;
    ctx: V1ReadContext;
    whatsappGroupNames: ReadonlyMap<string, string>;
  },
): Generator<MigratedSourceBatch, void, void> {
  const xFolderReader = openV1XFolderReader(set.reconcileDbPath, opts.ctx);
  const session = openV1TierSetSession(set, opts.ctx, opts.carryVectors);
  const part = set.family ?? set.spec.defaultPart;
  const accountConfig = resolveV1AccountConfig(
    appliedSettings,
    set.spec.v1SourceId,
    set.spec.v1Provider,
  );
  const configJson = Object.keys(accountConfig).length > 0 ? JSON.stringify(accountConfig) : null;
  let activeAccount: string | null = null;
  const buf = emptyBuf();

  try {
    for (const loaded of session.streamItems(opts.batchSize)) {
      const { allCopies, ledgerFacts, tierCopyFacts, overrideFacts, intentFact, secRows } = loaded;
      if (!allCopies.length && !secRows.length) continue;
      if (
        intentFact.hasDeletion &&
        !intentFact.hasSecret &&
        !secRows.length &&
        !allCopies.some((c) => c.row.tombstoned === 1 || c.anyTombstoned)
      )
        continue;

      const activeCopies = allCopies.filter((c) => c.active);
      const governing = activeCopies.length ? activeCopies : allCopies;
      const primary = governing.length ? choosePrimaryCopy(governing) : null;
      const [row, sec] = [primary?.row ?? null, secRows[0] ?? null];
      const account = row?.account_scope || sec?.account_scope || 'acct-1';
      const chosenChunks = primary
        ? primary.chunks.length
          ? primary.chunks
          : (governing.find((c) => c.chunks.length > 0)?.chunks ?? [])
        : [];
      const fKeys = row ? parseJsonStrings(row.folder_keys_json, true) : [];
      const labels = row ? parseJsonStrings(row.labels_json, true) : [];
      const [provider, itemId] = [
        row?.provider ?? sec!.provider,
        row?.provider_item_id ?? sec!.provider_item_id,
      ];
      const conv = row?.conv ?? sec?.conversation_key ?? '';
      const canonicalItemId = canonicalV1ExternalId(provider, conv, itemId);
      const locator = row ? row.locator_uri : (sec?.locator ?? null);
      const authoredMs = row ? parseMs(row.authored_at) : null;
      const savedAt = row
        ? (parseMs(row.fetched_at) ?? parseMs(row.indexed_at) ?? authoredMs ?? 0)
        : (parseMs(sec?.detected_at ?? null) ?? 0);
      const ext = row
        ? extractionReader.lookupItem({
            account: row.account_scope,
            provider: row.provider,
            providerItemId: row.provider_item_id,
            sourceVersion: row.source_version ?? '',
          })
        : null;
      const rawBody =
        !row || row.tombstoned === 1 ? '' : chosenChunks.map((c) => c.bounded_text).join('');
      const primarySubj = row
        ? v1SubjectKey(row.provider, row.account_scope, row.conv, row.provider_item_id)
        : null;
      const hashes = [
        ...new Set([
          ...chosenChunks.map((c) => c.content_hash),
          ...(row?.content_hash ? [row.content_hash] : []),
        ]),
      ];
      const { snifferFacts, windowFacts } = loaded.queryVerdicts(primarySubj, hashes);

      const { policy, defaultMatch } = resolveV1ItemPolicy(appliedSettings, {
        v1SourceId: set.spec.v1SourceId,
        provider,
        conv,
        path: locator,
        folders: fKeys,
        labels,
        sender: row?.sender_label ?? row?.sender_id ?? null,
        receivedMs: authoredMs ?? savedAt,
        mimeType: row?.mime_type ?? null,
        sizeBytes: row?.size_bytes ?? null,
      });

      const levelRecords = collectItemLevelRecords({
        allCopies,
        tierCopyFacts,
        ledgerFacts,
        overrideFacts,
        intentFact,
        secRows,
        snifferFacts,
        windowFacts,
        chosenChunks,
        primarySubj,
        rawBody,
        hasWindowVerdict: loaded.hasWindowVerdict,
        matchedRules: policy.rules,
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

      const accessMode = policy.access?.mode ?? defaultMatch?.syncMode ?? null;
      const underNamesOnly = accessMode === 'names_only' || accessMode === 'skip';
      const isFile = isV1FileSource(set.spec.v1SourceId) || row?.family === 'file';
      const neverRead =
        ledgerFacts.some((l) => l.anyUnread) ||
        row?.bytes_available === 0 ||
        ext?.status === 'metadata_only' ||
        ext?.policyDecision === 'metadata_only';
      const fileState = yieldRow.carryFileStateId
        ? resolveV1FileState({
            underNamesOnly,
            hasText: rawBody.length > 0,
            hasFailedExtract: ext !== null && FAILED_EXTRACT.has(ext.status),
            neverRead,
          })
        : null;
      const fileStateId = fileState && isFile ? fileState.id : null;
      if (isFile) report.fileYieldCounts[yieldRow.count] += 1;
      if (fileStateId) report.fileStateCounts[fileStateId].count += 1;

      const buildStandard = (status: 'live' | 'deleted', r: RawRow) => {
        const outIds = [...new Set([...fKeys, ...labels])];
        if (isFile && yieldRow.carryText && underNamesOnly && !fKeys.length) {
          const fallbackDir = locator && dirname(locator) !== '.' ? dirname(locator) : 'names-only';
          const fb = policy.access?.key ?? defaultMatch?.key ?? fallbackDir;
          if (!outIds.includes(fb)) outIds.unshift(fb);
        }
        const parentExternalId = r.parent_local_item_id
          ? loaded.lookupParentExternalId(r.provider, r.account_scope, r.parent_local_item_id)
          : null;
        const mediaKind = inferV2MediaKind(r.mime_type, set.spec, set.family);
        const convKind = conv ? inferConvKind(conv, set.spec.defaultConversationKind) : null;
        return {
          item: {
            part,
            external_id: canonicalItemId,
            ...(parentExternalId ? { parent_external_id: parentExternalId } : {}),
            conversation_external_id: conv || null,
            ...(outIds.length ? { folder_external_ids: outIds } : {}),
            media_kind: mediaKind,
            title: r.title,
            sender: buildSenderFact(r.sender_id, r.sender_label, r.sender_is_owner),
            canonical_url: locator,
            body_text: yieldRow.carryText && fileState?.keepText ? rawBody : null,
            authored_at: authoredMs,
            saved_at: savedAt,
            saved_at_estimated: primary!.connectorId === 'x_bookmarks_archive',
            status,
          } as MigratedItem,
          folders: outIds.map((fid): MigratedFolder => {
            const m = resolveV1FolderMode(appliedSettings, set.spec.v1SourceId, provider, fid);
            return {
              external_id: fid,
              grouping_kind: set.spec.groupingKind,
              name: xFolderReader.lookupFolder(account, fid) ?? fid,
              ...(m ? { sync_mode: m } : {}),
            };
          }),
          conv: conv
            ? ({
                external_id: conv,
                kind: convKind!,
                title: resolveV1ConversationTitle({
                  conv,
                  convKind: convKind!,
                  provider,
                  itemTitle: r.title,
                  mediaKind,
                  senderLabel: r.sender_label,
                  senderIsOwner: r.sender_is_owner,
                  whatsappGroupNames: opts.whatsappGroupNames,
                }),
              } as NormalizedConversation)
            : null,
        };
      };
      const emitted = (
        {
          secret_tombstone: () => ({
            item: buildSecretItem({
              externalId: canonicalItemId,
              part,
              authoredAt: authoredMs,
              savedAt,
            }),
            folders: [] as MigratedFolder[],
            conv: null as NormalizedConversation | null,
          }),
          deleted_item: () => buildStandard('deleted', row!),
          live_item: () => buildStandard('live', row!),
        } satisfies Record<V1YieldRow['yields'], () => unknown>
      )[yieldRow.yields]();
      const keepText = Boolean(fileState?.keepText);
      const isPartial = yieldRow.carryText && keepText && Boolean(ext?.partial);
      const isOcr = yieldRow.carryText && keepText && Boolean(ext?.ocr);
      const keptOriginal = yieldRow.carryText
        ? resolveKeptOriginal(row, opts.ctx.places.readRoots)
        : null;
      const shouldQueueKeptOriginal =
        yieldRow.carryText &&
        keptOriginal !== null &&
        !underNamesOnly &&
        !keepText &&
        fileState?.extractStatus === 'skipped';
      const settledExtractStatus: ExtractStatus = yieldRow.carryText
        ? shouldQueueKeptOriginal
          ? 'pending'
          : (fileState?.extractStatus ?? 'skipped')
        : 'skipped';
      const settledSkipError: string | null =
        settledExtractStatus === 'skipped' && yieldRow.carryText
          ? underNamesOnly
            ? 'names_only'
            : fileState?.id === 'empty_no_text'
              ? 'empty'
              : 'migrated_unextracted'
          : null;
      const trustDomains = allCopies.length
        ? [...new Set(allCopies.map((c) => c.domain))]
        : (['secure_local'] as const);
      const settlement: MigratedItemSettlement = {
        external_id: canonicalItemId,
        tier: resolveV1YieldLevel(yieldRow.levelRule, resolved.tier),
        tier_source: resolved.tierSource,
        rejudge_pending: yieldRow.carryRejudge && resolved.rejudgePending,
        secret_tombstone: yieldRow.secretTombstone,
        file_state_id: fileStateId,
        extract_status: settledExtractStatus,
        ...(isPartial ? { extract_partial: true } : {}),
        extract_error:
          yieldRow.carryExtractError && fileState?.keepError
            ? (ext?.error ?? 'extract_failed')
            : isPartial
              ? 'partial_read'
              : settledSkipError,
        ...(isOcr ? { ocr: true } : {}),
        ...(keptOriginal ?? {}),
        chunks: yieldRow.carryChunks && keepText ? buildMigratedChunks(chosenChunks) : [],
        level_records: levelRecords,
        v1_parity: {
          v1_source_id: set.spec.v1SourceId,
          v1_provider: provider,
          v1_trust_domains: trustDomains,
          min_expected_level: resolved.minExpectedLevel,
        },
      };

      const metaBytes = () =>
        (emitted.conv && !buf.convs.has(emitted.conv.external_id)
          ? measureValueBytes(emitted.conv)
          : 0) +
        emitted.folders.reduce(
          (n, f) => n + (buf.folders.has(f.external_id) ? 0 : measureValueBytes(f)),
          0,
        );
      const itemBytes = measureItemBytes(emitted.item, settlement);
      const overCap =
        activeAccount !== account ||
        buf.items.length >= opts.batchSize ||
        buf.bytes + itemBytes + metaBytes() > V1_BATCH_MAX_BYTES;
      if (activeAccount !== null && buf.items.length > 0 && overCap)
        yield flushBuf(set, part, activeAccount, configJson, buf, false);
      activeAccount = account;
      buf.bytes += itemBytes + metaBytes();
      for (const f of emitted.folders)
        if (!buf.folders.has(f.external_id)) buf.folders.set(f.external_id, f);
      if (emitted.conv) {
        const prevConv = buf.convs.get(emitted.conv.external_id);
        if (
          !prevConv ||
          (isFallbackConvTitle(prevConv.title, prevConv.external_id) &&
            !isFallbackConvTitle(emitted.conv.title, emitted.conv.external_id))
        ) {
          buf.convs.set(emitted.conv.external_id, emitted.conv);
        }
      }
      buf.items.push(emitted.item);
      buf.settlements.push(settlement);
    }
    if (activeAccount !== null && buf.items.length > 0)
      yield flushBuf(set, part, activeAccount, configJson, buf, true);
  } finally {
    session.close();
    xFolderReader.close();
  }
}

function assertDeps(deps: V1ReaderDeps): Limits {
  const req = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(msg);
  };
  const nonEmpty = (v: unknown) => typeof v === 'string' && Boolean(v.trim());
  req(Boolean(deps && typeof deps === 'object'), 'v1_deps_required: missing V1ReaderDeps');
  const lim = deps.limits as Partial<Limits> | undefined;
  req(Boolean(lim && typeof lim === 'object'), 'v1_limits_required: missing merged Limits');
  const cap = lim?.PUSH_BATCH_MAX_ITEMS;
  req(
    typeof cap === 'number' && Number.isInteger(cap) && cap >= 1,
    'v1_limits_invalid: PUSH_BATCH_MAX_ITEMS must be a positive integer',
  );
  req(Array.isArray(deps.v1Roots), 'v1_roots_required: missing v1Roots');
  req(nonEmpty(deps.v2DataDir), 'v1_v2_data_dir_required: missing v2DataDir');
  req(
    deps.ownerConfigDir === null || nonEmpty(deps.ownerConfigDir),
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
    if (!frozenRootSet.roots.length)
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
    const foundRoots = frozenRootSet.byPrimary.get(primaryRoot);
    if (!foundRoots)
      throw new Error(
        `v1_root_not_in_allowlist: ${dataDir} (${primaryRoot}) is not one of the configured v1Roots`,
      );
    const activeRoots = foundRoots;

    const stagedStores: V1StagedStoreReport[] = [];
    const ctx: V1ReadContext = {
      places,
      onReadPath: options.onReadPath,
      stagedStores,
      stagedSeen: new Set(),
    };
    const filter = options.v1Sources ? new Set(options.v1Sources) : null;
    const { ownerConfigDir, homeConfigRoots, whatsappStateDir, whatsappLegacyDirs } = frozenRootSet;
    const settings = loadV1Settings(activeRoots, ctx, { ownerConfigDir, homeConfigRoots });
    const tierSets = discoverV1TierSets(activeRoots, ctx, {
      whatsappStateDir,
      extraWhatsappDirs: whatsappLegacyDirs,
    }).filter((s) => !filter || filter.has(s.spec.v1SourceId));
    const manual = readV1ManualChoiceRules(tierSets, ctx);
    const ownerRules = [...settings.ownerRules, ...manual.rules];
    const levelRecordCounts = Object.fromEntries(
      V1_LEVEL_PLACES.map((s) => [s.id, { recordsRead: 0, recordsHandedOff: 0 }]),
    ) as Record<V1LevelPlaceId, V1LevelPlaceCount>;
    const { roots, skippedRoots } = frozenRootSet;
    const report: V1ReadReport = {
      roots,
      skippedRoots,
      levelRecordCounts,
      ownerRulesReadCount: ownerRules.length,
      ownerRulesYieldedCount: ownerRules.length,
      settingsEntryCounts: settings.settingsEntryCounts,
      ignoredSettingsCopies: settings.ignoredSettingsCopies,
      manualChoiceCounts: manual.counts,
      fileStateCounts: makeEmptyFileStateCounts(),
      fileYieldCounts: makeEmptyFileYieldCounts(),
      stagedStores,
      removedStagedCopies: [...removedStagedCopies],
      secretFromOlderCopyCount: 0,
      floorAboveOwnerChoiceCount: 0,
    };
    function* batches(): Generator<MigratedSourceBatch, void, void> {
      const extractionReader = openV1ExtractionReader(activeRoots, ctx);
      const whatsappGroupNames = loadV1WhatsAppGroupNames(primaryRoot, ctx, {
        whatsappStateDir,
        whatsappLegacyDirs,
      });
      try {
        const bOpts = {
          carryVectors: options.carryVectors === true,
          batchSize,
          ctx,
          whatsappGroupNames,
        };
        for (const set of tierSets)
          yield* readTierSetBatches(set, settings.appliedEntries, extractionReader, report, bOpts);
      } finally {
        extractionReader.close();
      }
    }
    return {
      roots,
      skippedRoots,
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
