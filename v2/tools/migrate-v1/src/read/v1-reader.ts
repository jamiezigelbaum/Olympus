// One shared strictly read-only reader for all ten v1 sources (Plan 12 steps 2-4, R24a-e, P15).
// Groups every v1 record for a 2.0 item first, then calls resolveV1ItemLevel once before yielding.

import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_SECRET,
  type ConversationKind,
  type ExtractStatus,
  type IdentityKind,
  type Level,
  type NormalizedBatch,
  type NormalizedConversation,
  type NormalizedFolder,
  type NormalizedItem,
  type NormalizedSenderFact,
  type TierSource,
} from '@olympus/memory-core';
import {
  matchesForceLowestOwnerRule,
  readV1ExtractionJobs,
  readV1OwnerRules,
  readV1People,
  readV1XReconcileFolders,
  type MigratedOwnerRule,
  type MigratedPeopleData,
  type V1ExtractionInfo,
} from './v1-aux.ts';
import {
  mapV1TrustTier,
  resolveV1ItemLevel,
  type V1ChunkCoverageInput,
  type V1LedgerSignal,
} from './v1-levels.ts';
import {
  pushMapArr,
  readV1Sidecars,
  readV1StoreCopies,
  type LedgerRow,
  type SecretLocRow,
  type StoreCopy,
} from './v1-sidecars.ts';
import {
  allowedRootsForV1DataDir,
  discoverV1TierSets,
  inferV2MediaKind,
  type V1TierSet,
  type V1TrustDomainName,
} from './v1-sources.ts';
import { withV1AllowedRoots, withV1ReadObserver } from './v1-sql.ts';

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

export interface ReadV1Options {
  readonly carryVectors?: boolean;
  readonly compatibleEmbeddingModels?: ReadonlySet<string>;
  readonly batchSize?: number;
  readonly v1Sources?: readonly string[];
  readonly ownerConfigDir?: string;
  readonly homeDir?: string;
  readonly whatsappStateDir?: string;
  readonly onReadPath?: (absPath: string) => void;
}

export interface V1DataRootSnapshot {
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

function subjectKey(p: string, a: string, c: string, id: string): string {
  return createHash('sha256').update(JSON.stringify([p, a, c, id])).digest('hex');
}

function parseMs(iso: string | null): number | null {
  if (!iso) return null;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : null;
}

function parseJsonArr(raw: string | null): { readonly values: string[]; readonly bad: boolean } {
  if (!raw) return { values: [], bad: false };
  try {
    const p = JSON.parse(raw);
    if (Array.isArray(p)) {
      return { values: p.filter((x): x is string => typeof x === 'string'), bad: false };
    }
    if (p && typeof p === 'object' && Array.isArray((p as { labels?: unknown }).labels)) {
      const labels = (p as { labels: unknown[] }).labels;
      return { values: labels.filter((x): x is string => typeof x === 'string'), bad: false };
    }
    return { values: [], bad: true };
  } catch {
    return { values: [], bad: true };
  }
}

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
  if (raw.endsWith('@lid')) {
    kind = 'whatsapp_lid';
  } else if (raw.endsWith('@s.whatsapp.net')) {
    kind = 'phone';
    value = `+${raw.slice(0, -'@s.whatsapp.net'.length)}`;
  } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    kind = 'email';
    value = raw.toLowerCase();
  } else if (raw.startsWith('@')) {
    kind = 'handle';
    value = raw.slice(1).toLowerCase();
  }
  return {
    identities: [
      {
        kind,
        value_norm: value,
        display_name: senderLabel ?? null,
        name_source: senderLabel ? 'profile' : 'raw',
      },
    ],
    is_from_me: isOwner === 1,
  };
}

function inferConvKind(id: string, fallback: ConversationKind): ConversationKind {
  if (id.endsWith('@g.us')) return 'group';
  if (id.includes('topic')) return 'topic';
  return fallback;
}

function collectSubjectKeys(
  copies: readonly StoreCopy[],
  ledgerRows: readonly LedgerRow[],
  secRows: readonly SecretLocRow[],
): string[] {
  const seen = new Set<string>();
  for (const c of copies) {
    seen.add(subjectKey(c.row.provider, c.row.account_scope, c.row.conv, c.row.provider_item_id));
  }
  for (const l of ledgerRows) {
    seen.add(subjectKey(l.provider, l.account_scope, l.conversation_key ?? '', l.provider_item_id));
  }
  for (const s of secRows) {
    seen.add(subjectKey(s.provider, s.account_scope, s.conversation_key ?? '', s.provider_item_id));
  }
  return [...seen];
}

function choosePrimaryCopy(copies: readonly StoreCopy[]): StoreCopy {
  let best = copies[0]!;
  for (let i = 1; i < copies.length; i += 1) {
    const cand = copies[i]!;
    const rankDiff = DOMAIN_RANK[cand.domain] - DOMAIN_RANK[best.domain];
    if (rankDiff > 0 || (rankDiff === 0 && best.chunks.length === 0 && cand.chunks.length > 0)) {
      best = cand;
    }
  }
  return best;
}

function* readTierSetBatches(
  set: V1TierSet,
  ownerRules: readonly MigratedOwnerRule[],
  extractions: ReadonlyMap<string, V1ExtractionInfo>,
  opts: {
    carryVectors: boolean;
    compatibleModels?: ReadonlySet<string>;
    batchSize: number;
    allowedRoots: readonly string[];
    onReadPath?: (p: string) => void;
  },
): Generator<MigratedSourceBatch, void, void> {
  const runScoped = <T>(fn: () => T): T =>
    withV1AllowedRoots(opts.allowedRoots, () => withV1ReadObserver(opts.onReadPath, fn));

  const sc = runScoped(() => readV1Sidecars(set));
  const xFolderNames = runScoped(() => readV1XReconcileFolders(set.reconcileDbPath));
  const canCarry =
    opts.carryVectors && Boolean(opts.compatibleModels && opts.compatibleModels.size > 0);
  const { groups, mediaVerdicts } = runScoped(() =>
    readV1StoreCopies(set, sc, canCarry, opts.compatibleModels),
  );

  const part = set.family ?? set.spec.defaultPart;
  const byScope = new Map<string, string[]>();
  const allKeys = new Set<string>([...groups.keys(), ...sc.secrets.keys()]);
  for (const k of allKeys) {
    const scope =
      groups.get(k)?.[0]?.row.account_scope || sc.secrets.get(k)?.[0]?.account_scope || 'acct-1';
    pushMapArr(byScope, scope, k);
  }

  for (const [accountExternalId, keys] of byScope.entries()) {
    let items: NormalizedItem[] = [];
    let settlements: MigratedItemSettlement[] = [];
    let convs = new Map<string, NormalizedConversation>();
    let folders = new Map<string, NormalizedFolder>();

    const flush = (done: boolean): MigratedSourceBatch => {
      const out: MigratedSourceBatch = {
        v1_source_id: set.spec.v1SourceId,
        source: set.spec.v2Source,
        part,
        slot: set.slot,
        account_external_id: accountExternalId,
        batch: {
          conversations: [...convs.values()],
          folders: [...folders.values()],
          items,
          done,
        },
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
      const ledgerRows = sc.ledger.get(k) ?? [];
      const overrideTiers = sc.overrides.get(k) ?? [];
      const intentKinds = sc.intents.get(k) ?? [];

      const hasDelIntent =
        intentKinds.includes('deletion') && !intentKinds.includes('secret') && secRows.length === 0;
      if (hasDelIntent && !allCopies.some((c) => c.row.tombstoned === 1)) continue;

      let reasonsBad = false;
      const ledgerSignals: V1LedgerSignal[] = ledgerRows.map((l) => {
        const parsed = parseJsonArr(l.reasons_json);
        if (parsed.bad) reasonsBad = true;
        return {
          metadataTier: l.metadata_tier,
          contentTier: l.content_tier,
          targetMetadataTier: l.target_metadata_tier,
          targetContentTier: l.target_content_tier,
          storedTrustDomain: l.stored_trust_domain,
          storedTrustTier: l.stored_trust_tier,
          decidedBy: l.decided_by,
          reasons: parsed.values,
          metadataPending: l.metadata_pending === 1,
          contentPending: l.content_pending === 1,
        };
      });

      const subjKeys = collectSubjectKeys(allCopies, ledgerRows, secRows);
      const snifferVerdicts: string[] = [];
      const extraWindowVerdicts: string[] = [];
      for (const sk of subjKeys) {
        const sv = sc.snifferBySubj.get(sk);
        if (sv) snifferVerdicts.push(...sv);
        const wv = sc.windowsBySubj.get(sk);
        if (wv) extraWindowVerdicts.push(...wv);
      }

      if (allCopies.length === 0 && secRows.length > 0) {
        const sec = secRows[0]!;
        const resolved = resolveV1ItemLevel({
          activeTrustDomains: ['secure_local'],
          trustTiers: [],
          ledgers: ledgerSignals.length > 0 ? ledgerSignals : undefined,
          overrideTiers,
          snifferVerdicts,
          extraWindowVerdicts,
          inSecretLocations: true,
          writeIntentKinds: intentKinds,
          signalUnreadable: sc.unreadable.has(k) || reasonsBad,
          bodyText: '',
          chunks: [],
        });
        const releasable = secRows.every((s) => s.names_releasable === 1);
        items.push({
          part,
          external_id: sec.provider_item_id,
          conversation_external_id: releasable ? (sec.conversation_key || null) : null,
          media_kind: set.spec.defaultMediaKind,
          title: releasable ? sec.title : null,
          canonical_url: releasable ? sec.locator : null,
          body_text: null,
          authored_at: null,
          saved_at: parseMs(sec.detected_at) ?? 0,
          status: 'live',
        });
        settlements.push({
          external_id: sec.provider_item_id,
          tier: resolved.tier,
          tier_source: resolved.tierSource,
          rejudge_pending: false,
          secret_tombstone: true,
          extract_status: 'skipped',
          extract_error: null,
          chunks: [],
          v1_parity: {
            v1_source_id: set.spec.v1SourceId,
            v1_provider: sec.provider,
            v1_trust_domains: ['secure_local'],
            min_expected_level: resolved.minExpectedLevel,
          },
        });
      } else if (allCopies.length > 0) {
        const activeList = allCopies.filter((c) => c.active);
        const governing = activeList.length > 0 ? activeList : allCopies;
        const primary = choosePrimaryCopy(governing);
        const row = primary.row;
        const chosenChunks =
          primary.chunks.length > 0
            ? primary.chunks
            : (governing.find((c) => c.chunks.length > 0)?.chunks ?? []);
        const activeDomains = [...new Set(governing.map((c) => c.domain))];
        const trustTiers: (string | null)[] = governing.map((c) => c.row.trust_tier);
        for (const c of allCopies) {
          if (!c.active && c.row.trust_tier && mapV1TrustTier(c.row.trust_tier) === LEVEL_SECRET) {
            trustTiers.push(c.row.trust_tier);
          }
        }

        const fKeys = parseJsonArr(row.folder_keys_json).values;
        const labels = parseJsonArr(row.labels_json).values;
        const folderIds = [...new Set([...fKeys, ...labels])];
        const ext =
          extractions.get(`${row.provider}\0${row.account_scope}\0${row.provider_item_id}`) ??
          extractions.get(`${row.provider}\0${row.provider_item_id}`) ??
          null;
        const isDel = row.tombstoned === 1;
        const rawBody = isDel
          ? ''
          : chosenChunks.length > 0
            ? chosenChunks.map((c) => c.bounded_text).join('')
            : (ext?.ocrText ?? '');
        const primarySubj = subjectKey(
          row.provider,
          row.account_scope,
          row.conv,
          row.provider_item_id,
        );
        const chunkCov: V1ChunkCoverageInput[] = chosenChunks.map((c) => ({
          text: c.bounded_text,
          windowVerdicts: sc.windowsByChunk.get(`${primarySubj}\0${c.content_hash}`) ?? new Map(),
        }));
        const itemMedia: (string | null)[] = [];
        for (const copy of allCopies) {
          for (const c of copy.chunks) {
            if (!c.media_sha256) continue;
            const mv = mediaVerdicts.get(c.media_sha256);
            if (mv && mv.length > 0) itemMedia.push(...mv);
            else itemMedia.push(null);
          }
        }

        const resolved = resolveV1ItemLevel({
          activeTrustDomains: activeDomains,
          trustTiers,
          ledgers: ledgerSignals.length > 0 ? ledgerSignals : (isDel ? undefined : null),
          overrideTiers,
          snifferVerdicts,
          extraWindowVerdicts,
          mediaVerdicts: itemMedia,
          inSecretLocations: secRows.length > 0,
          writeIntentKinds: intentKinds,
          signalUnreadable: sc.unreadable.has(k) || reasonsBad,
          matchesForceLowestOwnerRule: matchesForceLowestOwnerRule(ownerRules, {
            provider: row.provider,
            locatorUri: row.locator_uri,
            senderLabel: row.sender_label,
            senderId: row.sender_id,
            folderKeys: fKeys,
            labels,
          }),
          bodyText: rawBody,
          chunks: chunkCov,
        });

        const isSecret = resolved.tier === LEVEL_SECRET;
        const releasable = secRows.length > 0 && secRows.every((s) => s.names_releasable === 1);
        const withhold = isSecret && !releasable;
        const outFolders = withhold ? [] : folderIds;
        for (const fid of outFolders) {
          if (!folders.has(fid)) {
            folders.set(fid, {
              external_id: fid,
              grouping_kind: set.spec.groupingKind,
              name: xFolderNames.get(fid) ?? fid,
            });
          }
        }
        if (!withhold && row.conv && !convs.has(row.conv)) {
          convs.set(row.conv, {
            external_id: row.conv,
            kind: inferConvKind(row.conv, set.spec.defaultConversationKind),
            title: row.title ?? row.conv,
          });
        }
        const dropBody = isDel || isSecret;
        const extFail = !dropBody && ext !== null && FAILED_EXTRACT_STATUSES.has(ext.status);
        const bodyText = dropBody || extFail ? null : (rawBody.length > 0 ? rawBody : null);
        const extractStatus: ExtractStatus = dropBody
          ? 'skipped'
          : extFail
            ? 'failed'
            : bodyText !== null
              ? 'ready'
              : 'skipped';
        const outChunks: MigratedChunk[] = [];
        if (!dropBody && !extFail) {
          let off = 0;
          for (let i = 0; i < chosenChunks.length; i += 1) {
            const c = chosenChunks[i]!;
            outChunks.push({
              chunk_index: c.chunk_index,
              start_char: off,
              end_char: off + c.bounded_text.length,
              text: c.bounded_text,
              text_hash: c.content_hash,
              media_path: c.media_sha256
                ? `${c.media_sha256.toLowerCase()}.jpg`
                : c.media_path
                  ? basename(c.media_path)
                  : null,
              media_sha256: c.media_sha256,
              embedding: c.embedding,
              embedding_model: c.embedding_model,
              embedding_dim: c.embedding_dim,
            });
            off += c.bounded_text.length;
          }
        }
        const authoredMs = parseMs(row.authored_at);
        items.push({
          part,
          external_id: row.provider_item_id,
          conversation_external_id: withhold ? null : (row.conv || null),
          ...(outFolders.length > 0 ? { folder_external_ids: outFolders } : {}),
          media_kind: inferV2MediaKind(row.mime_type, set.spec, set.family),
          title: withhold ? null : row.title,
          sender: withhold
            ? null
            : buildSenderFact(row.sender_id, row.sender_label, row.sender_is_owner),
          canonical_url: withhold ? null : row.locator_uri,
          body_text: bodyText,
          authored_at: authoredMs,
          saved_at: parseMs(row.fetched_at) ?? parseMs(row.indexed_at) ?? authoredMs ?? 0,
          saved_at_estimated: primary.connectorId === 'x_bookmarks_archive',
          status: isDel ? 'deleted' : 'live',
        });
        settlements.push({
          external_id: row.provider_item_id,
          tier: resolved.tier,
          tier_source: resolved.tierSource,
          rejudge_pending: !isDel && resolved.rejudgePending,
          secret_tombstone: resolved.secretTombstone,
          extract_status: extractStatus,
          extract_error: extFail ? (ext?.error ?? 'extract_failed') : null,
          chunks: outChunks,
          v1_parity: {
            v1_source_id: set.spec.v1SourceId,
            v1_provider: row.provider,
            v1_trust_domains: activeDomains,
            min_expected_level: resolved.minExpectedLevel,
          },
        });
      }
      if (items.length >= opts.batchSize) yield flush(false);
    }
    if (items.length > 0) yield flush(true);
  }
}

export function readV1DataRoot(dataDir: string, options: ReadV1Options = {}): V1DataRootSnapshot {
  const allowedRoots = allowedRootsForV1DataDir(dataDir);
  const { ownerRules, people, extractions, tierSets } = withV1AllowedRoots(allowedRoots, () =>
    withV1ReadObserver(options.onReadPath, () => {
      const filter = options.v1Sources ? new Set(options.v1Sources) : null;
      return {
        ownerRules: readV1OwnerRules(dataDir, {
          ownerConfigDir: options.ownerConfigDir,
          homeDir: options.homeDir,
        }),
        people: readV1People(dataDir),
        extractions: readV1ExtractionJobs(dataDir),
        tierSets: discoverV1TierSets(dataDir, {
          whatsappStateDir: options.whatsappStateDir,
        }).filter((s) => !filter || filter.has(s.spec.v1SourceId)),
      };
    }),
  );
  const opts = {
    carryVectors: options.carryVectors === true,
    compatibleModels: options.compatibleEmbeddingModels,
    batchSize: options.batchSize ?? DEFAULT_LIMITS.PUSH_BATCH_MAX_ITEMS,
    allowedRoots,
    onReadPath: options.onReadPath,
  };
  return {
    ownerRules,
    people,
    tierSets,
    *batches() {
      for (const set of tierSets) yield* readTierSetBatches(set, ownerRules, extractions, opts);
    },
  };
}

export function* readV1SourceBatches(
  dataDir: string,
  options: ReadV1Options = {},
): Generator<MigratedSourceBatch, void, void> {
  yield* readV1DataRoot(dataDir, options).batches();
}
