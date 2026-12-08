// One shared strictly read-only reader for all ten v1 sources (Plan 12 steps 2-4, R24a-e, P15).
// Wall 1: hands every record for an item (unfiltered) to resolveV1ItemLevel once before yielding.
// Wall 2: every side table joins through buildV1JoinKey / joinKey.
// Wall 3: roots are decided once at start by real path; v2 data-dir overlap is refused.

import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  type ConversationKind,
  type ExtractStatus,
  type IdentityKind,
  type Level,
  type Limits,
  type NormalizedBatch,
  type NormalizedConversation,
  type NormalizedFolder,
  type NormalizedItem,
  type NormalizedSenderFact,
  type TierSource,
} from '@olympus/memory-core';
import {
  matchingOwnerRules,
  readV1ExtractionJobs,
  readV1ManualChoiceRules,
  readV1OwnerRules,
  readV1People,
  readV1XReconcileFolders,
  type MigratedOwnerRule,
  type MigratedPeopleData,
  type V1ExtractionIndex,
} from './v1-aux.ts';
import { resolveV1ItemLevel, type V1LevelRecord, type V1ResolvedLevel } from './v1-levels.ts';
import { collectItemLevelRecords, parseJsonArr } from './v1-records.ts';
import {
  joinKey,
  pushMapArr,
  readV1Sidecars,
  readV1StoreCopies,
  type LedgerRow,
  type RawChunk,
  type SecretLocRow,
  type StoreCopy,
  type WindowVerdictRow,
} from './v1-sidecars.ts';
import {
  discoverV1TierSets,
  inferV2MediaKind,
  type V1TierSet,
  type V1TrustDomainName,
} from './v1-sources.ts';
import { resolveV1Roots, withV1AllowedRoots, withV1ReadObserver } from './v1-sql.ts';

export { countV1ExcerptWindows } from './v1-records.ts';

export interface MigratedChunk {
  readonly chunk_index: number;
  readonly start_char: number;
  readonly end_char: number;
  readonly text: string;
  readonly text_hash: string;
  readonly media_path: string | null;
  readonly media_sha256: string | null;
  readonly embedding: Uint8Array | null;
  readonly embedding_model: string | null;
  readonly embedding_dim: number | null;
}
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
export interface MigratedSourceBatch {
  readonly v1_source_id: string;
  readonly source: string;
  readonly part: string;
  readonly slot: string;
  readonly account_external_id: string;
  readonly batch: NormalizedBatch;
  readonly settlements: readonly MigratedItemSettlement[];
}
export interface V1ReadReport {
  readonly roots: readonly string[];
  readonly skippedRoots: readonly string[];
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
  readonly ownerConfigDir?: string;
  readonly homeDir?: string;
  readonly whatsappStateDir?: string;
  readonly v2DataDir?: string;
  readonly onReadPath?: (absPath: string) => void;
}
export interface V1ReaderDeps {
  readonly limits: Limits;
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

const DOMAIN_RANK: Readonly<Record<V1TrustDomainName, number>> = {
  public_safe: 0,
  internal: 1,
  secure_local: 2,
};
const FAILED_EXTRACT_STATUSES = new Set(['failed', 'failed_terminal', 'failed_retryable']);
const subjectKey = (p: string, a: string, c: string, id: string): string =>
  createHash('sha256')
    .update(JSON.stringify([p, a, c, id]))
    .digest('hex');

const parseMs = (iso: string | null): number | null => {
  if (!iso) return null;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : null;
};

function buildSenderFact(
  senderId: string | null,
  senderLabel: string | null,
  isOwner: number | null,
): NormalizedSenderFact | null {
  if (!senderId && !senderLabel && isOwner === null) return null;
  const raw = senderId?.trim() || senderLabel?.trim() || '';
  if (!raw) return { identities: [], is_from_me: isOwner === 1 };
  let kind: IdentityKind = 'provider_id';
  let value = raw;
  if (raw.endsWith('@lid')) kind = 'whatsapp_lid';
  else if (raw.endsWith('@s.whatsapp.net')) {
    kind = 'phone';
    value = `+${raw.slice(0, -'@s.whatsapp.net'.length)}`;
  } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    kind = 'email';
    value = raw.toLowerCase();
  } else if (raw.startsWith('@')) {
    kind = 'handle';
    value = raw.slice(1).toLowerCase();
  }
  const identity = {
    kind,
    value_norm: value,
    display_name: senderLabel ?? null,
    name_source: senderLabel ? ('profile' as const) : ('raw' as const),
  };
  return { identities: [identity], is_from_me: isOwner === 1 };
}

function buildMigratedChunks(chunks: readonly RawChunk[]): MigratedChunk[] {
  const out: MigratedChunk[] = [];
  let off = 0;
  for (const c of chunks) {
    const mediaPath = c.media_sha256
      ? `${c.media_sha256.toLowerCase()}.jpg`
      : c.media_path
        ? basename(c.media_path)
        : null;
    out.push({
      chunk_index: c.chunk_index,
      start_char: off,
      end_char: off + c.bounded_text.length,
      text: c.bounded_text,
      text_hash: c.content_hash,
      media_path: mediaPath,
      media_sha256: c.media_sha256,
      embedding: c.embedding,
      embedding_model: c.embedding_model,
      embedding_dim: c.embedding_dim,
    });
    off += c.bounded_text.length;
  }
  return out;
}

const inferConvKind = (id: string, fallback: ConversationKind): ConversationKind =>
  id.endsWith('@g.us') ? 'group' : id.includes('topic') ? 'topic' : fallback;

function collectSubjectKeys(
  copies: readonly StoreCopy[],
  ledgerRows: readonly LedgerRow[],
  secRows: readonly SecretLocRow[],
): string[] {
  const seen = new Set<string>();
  for (const c of copies)
    seen.add(subjectKey(c.row.provider, c.row.account_scope, c.row.conv, c.row.provider_item_id));
  for (const l of ledgerRows)
    seen.add(subjectKey(l.provider, l.account_scope, l.conversation_key ?? '', l.provider_item_id));
  for (const s of secRows)
    seen.add(subjectKey(s.provider, s.account_scope, s.conversation_key ?? '', s.provider_item_id));
  return [...seen];
}

function choosePrimaryCopy(copies: readonly StoreCopy[]): StoreCopy {
  let best = copies[0]!;
  for (let i = 1; i < copies.length; i += 1) {
    const cand = copies[i]!;
    const diff = DOMAIN_RANK[cand.domain] - DOMAIN_RANK[best.domain];
    if (diff > 0 || (diff === 0 && best.chunks.length === 0 && cand.chunks.length > 0)) best = cand;
  }
  return best;
}

function noteReport(report: V1ReadReport, itemId: string, resolved: V1ResolvedLevel): void {
  if (resolved.secretFromOlderCopyOnly) {
    report.secretFromOlderCopyCount += 1;
    report.secretFromOlderCopyIds.push(itemId);
  }
  if (resolved.floorAboveOwnerChoice) {
    report.floorAboveOwnerChoiceCount += 1;
    report.floorAboveOwnerChoiceIds.push(itemId);
  }
}

interface BatchRunOpts {
  carryVectors: boolean;
  compatibleModels?: ReadonlySet<string>;
  batchSize?: number;
  allowedRoots: readonly string[];
  onReadPath?: (p: string) => void;
}

function* readTierSetBatches(
  set: V1TierSet,
  ownerRules: readonly MigratedOwnerRule[],
  extractions: V1ExtractionIndex,
  report: V1ReadReport,
  opts: BatchRunOpts,
): Generator<MigratedSourceBatch, void, void> {
  const runScoped = <T>(fn: () => T): T =>
    withV1AllowedRoots(opts.allowedRoots, () => withV1ReadObserver(opts.onReadPath, fn));

  const sc = runScoped(() => readV1Sidecars(set));
  const xFolderNames = runScoped(() => readV1XReconcileFolders(set.reconcileDbPath));
  const canCarry = opts.carryVectors && Boolean(opts.compatibleModels?.size);
  const { groups, mediaVerdicts } = runScoped(() =>
    readV1StoreCopies(set, sc, canCarry, opts.compatibleModels),
  );

  const part = set.family ?? set.spec.defaultPart;
  const byScope = new Map<string, string[]>();
  for (const k of new Set<string>([...groups.keys(), ...sc.secrets.keys()])) {
    pushMapArr(
      byScope,
      groups.get(k)?.[0]?.row.account_scope || sc.secrets.get(k)?.[0]?.account_scope || 'acct-1',
      k,
    );
  }

  for (const [accountExternalId, keys] of byScope.entries()) {
    let items: NormalizedItem[] = [];
    let settlements: MigratedItemSettlement[] = [];
    let convs = new Map<string, NormalizedConversation>();
    let folders = new Map<string, NormalizedFolder>();

    const flush = (done: boolean): MigratedSourceBatch => {
      const batch: NormalizedBatch = {
        conversations: [...convs.values()],
        folders: [...folders.values()],
        items,
        done,
      };
      const out: MigratedSourceBatch = {
        v1_source_id: set.spec.v1SourceId,
        source: set.spec.v2Source,
        part,
        slot: set.slot,
        account_external_id: accountExternalId,
        batch,
        settlements,
      };
      items = [];
      settlements = [];
      convs = new Map();
      folders = new Map();
      return out;
    };

    for (const k of keys) {
      const allCopies = groups.get(k) ?? [];
      const secRows = sc.secrets.get(k) ?? [];
      if (allCopies.length === 0 && secRows.length === 0) continue;
      const ledgerRows = sc.ledger.get(k) ?? [];
      const tierCopyRows = sc.tierCopies.get(k) ?? [];
      const overrideEntries = sc.overrides.get(k) ?? [];
      const intentKinds = sc.intents.get(k) ?? [];
      const onlyDeletion =
        intentKinds.includes('deletion') && !intentKinds.includes('secret') && secRows.length === 0;
      if (onlyDeletion && !allCopies.some((c) => c.row.tombstoned === 1)) continue;

      const snifferVerdicts: string[] = [];
      const windowRows: WindowVerdictRow[] = [];
      for (const sk of collectSubjectKeys(allCopies, ledgerRows, secRows)) {
        const sv = sc.snifferBySubj.get(sk);
        if (sv) snifferVerdicts.push(...sv);
        const wv = sc.windowsBySubj.get(sk);
        if (wv) windowRows.push(...wv);
      }

      const activeList = allCopies.filter((c) => c.active);
      const governing = activeList.length > 0 ? activeList : allCopies;
      const primary = governing.length > 0 ? choosePrimaryCopy(governing) : null;
      const row = primary?.row ?? null;
      const sec = secRows[0] ?? null;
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
        ? subjectKey(row.provider, row.account_scope, row.conv, row.provider_item_id)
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
        windowsByCopy: sc.windowsByCopy,
        mediaVerdicts,
        matchedRules,
      });
      const resolved = resolveV1ItemLevel(levelRecords);
      noteReport(report, itemId, resolved);

      const isSecret = resolved.tier === LEVEL_SECRET;
      const releasable = secRows.length > 0 && secRows.every((s) => s.names_releasable === 1);
      const withhold = isSecret && !releasable;
      const outFolders = withhold ? [] : [...new Set([...fKeys, ...labels])];
      for (const fid of outFolders) {
        if (folders.has(fid)) continue;
        const fk = joinKey(xFolderNames.hasAccountId ? accountExternalId : '', 'x', fid);
        folders.set(fid, {
          external_id: fid,
          grouping_kind: set.spec.groupingKind,
          name: xFolderNames.byKey.get(fk) ?? fid,
        });
      }
      if (row && !withhold && conv && !convs.has(conv)) {
        convs.set(conv, {
          external_id: conv,
          kind: inferConvKind(conv, set.spec.defaultConversationKind),
          title: row.title ?? conv,
        });
      }
      const dropBody = !row || isDel || isSecret;
      const extFail = !dropBody && ext !== null && FAILED_EXTRACT_STATUSES.has(ext.status);
      const bodyText = dropBody || extFail ? null : rawBody.length > 0 ? rawBody : null;
      const extractStatus: ExtractStatus = dropBody
        ? 'skipped'
        : extFail
          ? 'failed'
          : bodyText !== null
            ? 'ready'
            : 'skipped';
      const authoredMs = row ? parseMs(row.authored_at) : null;
      const savedAt = row
        ? (parseMs(row.fetched_at) ?? parseMs(row.indexed_at) ?? authoredMs ?? 0)
        : (parseMs(sec?.detected_at ?? null) ?? 0);
      items.push({
        part,
        external_id: itemId,
        conversation_external_id: withhold ? null : conv || null,
        ...(outFolders.length > 0 ? { folder_external_ids: outFolders } : {}),
        media_kind: row
          ? inferV2MediaKind(row.mime_type, set.spec, set.family)
          : set.spec.defaultMediaKind,
        title: withhold ? null : row ? row.title : (sec?.title ?? null),
        ...(row
          ? {
              sender: withhold
                ? null
                : buildSenderFact(row.sender_id, row.sender_label, row.sender_is_owner),
            }
          : {}),
        canonical_url: withhold ? null : locator,
        body_text: bodyText,
        authored_at: authoredMs,
        saved_at: savedAt,
        ...(row ? { saved_at_estimated: primary!.connectorId === 'x_bookmarks_archive' } : {}),
        status: isDel ? 'deleted' : 'live',
      });
      settlements.push({
        external_id: itemId,
        tier: isDel && resolved.tier === LEVEL_PRIVATE ? LEVEL_PRIVATE : resolved.tier,
        tier_source: resolved.tierSource,
        rejudge_pending: !isDel && resolved.rejudgePending,
        secret_tombstone: resolved.secretTombstone,
        extract_status: extractStatus,
        extract_error: extFail ? (ext?.error ?? 'extract_failed') : null,
        chunks: !dropBody && !extFail ? buildMigratedChunks(chosenChunks) : [],
        level_records: levelRecords,
        v1_parity: {
          v1_source_id: set.spec.v1SourceId,
          v1_provider: provider,
          v1_trust_domains:
            allCopies.length > 0 ? [...new Set(allCopies.map((c) => c.domain))] : ['secure_local'],
          min_expected_level: resolved.minExpectedLevel,
        },
      });
      if (opts.batchSize !== undefined && items.length >= opts.batchSize) yield flush(false);
    }
    if (items.length > 0) yield flush(true);
  }
}

function readV1DataRootImpl(
  dataDir: string,
  options: ReadV1Options,
  batchSize: number | undefined,
): V1DataRootSnapshot {
  const resolvedRoots = resolveV1Roots(dataDir, { v2DataDir: options.v2DataDir });
  const report: V1ReadReport = {
    roots: resolvedRoots.roots,
    skippedRoots: resolvedRoots.skippedRoots,
    secretFromOlderCopyCount: 0,
    secretFromOlderCopyIds: [],
    floorAboveOwnerChoiceCount: 0,
    floorAboveOwnerChoiceIds: [],
  };
  const { ownerRules, people, extractions, tierSets } = withV1AllowedRoots(
    resolvedRoots.roots,
    () =>
      withV1ReadObserver(options.onReadPath, () => {
        const filter = options.v1Sources ? new Set(options.v1Sources) : null;
        const fileRules = readV1OwnerRules(resolvedRoots, {
          ownerConfigDir: options.ownerConfigDir,
          homeDir: options.homeDir,
        });
        const peopleData = readV1People(resolvedRoots);
        const extractionIndex = readV1ExtractionJobs(resolvedRoots);
        const sets = discoverV1TierSets(resolvedRoots, {
          whatsappStateDir: options.whatsappStateDir,
        }).filter((s) => !filter || filter.has(s.spec.v1SourceId));
        return {
          ownerRules: [...fileRules, ...readV1ManualChoiceRules(sets)],
          people: peopleData,
          extractions: extractionIndex,
          tierSets: sets,
        };
      }),
  );
  const opts: BatchRunOpts = {
    carryVectors: options.carryVectors === true,
    compatibleModels: options.compatibleEmbeddingModels,
    batchSize,
    allowedRoots: resolvedRoots.roots,
    onReadPath: options.onReadPath,
  };
  return {
    roots: resolvedRoots.roots,
    skippedRoots: resolvedRoots.skippedRoots,
    report,
    ownerRules,
    people,
    tierSets,
    *batches() {
      for (const set of tierSets)
        yield* readTierSetBatches(set, ownerRules, extractions, report, opts);
    },
  };
}

/** Creates a v1 reader bound to the merged Limits object (Named Fix 2, Amendment 8). */
export const createV1Reader = (deps: V1ReaderDeps) => ({
  readDataRoot: (dataDir: string, options: ReadV1Options = {}): V1DataRootSnapshot =>
    readV1DataRootImpl(dataDir, options, options.batchSize ?? deps.limits.PUSH_BATCH_MAX_ITEMS),
  readSourceBatches: (
    dataDir: string,
    options: ReadV1Options = {},
  ): Generator<MigratedSourceBatch, void, void> =>
    readV1DataRootImpl(
      dataDir,
      options,
      options.batchSize ?? deps.limits.PUSH_BATCH_MAX_ITEMS,
    ).batches(),
});

export const readV1DataRoot = (dataDir: string, options: ReadV1Options = {}): V1DataRootSnapshot =>
  readV1DataRootImpl(dataDir, options, options.batchSize);

export function* readV1SourceBatches(
  dataDir: string,
  options: ReadV1Options = {},
): Generator<MigratedSourceBatch, void, void> {
  yield* readV1DataRootImpl(dataDir, options, options.batchSize).batches();
}
