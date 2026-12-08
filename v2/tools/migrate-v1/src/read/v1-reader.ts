// One shared strictly read-only reader for all ten v1 sources (Plan 12 steps 2-4, R24a-e, P15).
// Yields L0 `NormalizedBatch` alongside settled v1 privacy levels, chunks, optional vectors, and parity facts.

import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { DEFAULT_LIMITS, LEVEL_SECRET, type ConversationKind, type ExtractStatus, type IdentityKind, type Level, type NormalizedBatch, type NormalizedConversation, type NormalizedFolder, type NormalizedItem, type NormalizedSenderFact, type TierSource } from '@olympus/memory-core';
import { matchesForceLowestOwnerRule, readV1ExtractionJobs, readV1OwnerRules, readV1People, readV1XReconcileFolders, type MigratedOwnerRule, type MigratedPeopleData, type V1ExtractionInfo } from './v1-aux.ts';
import { resolveV1ItemLevel, type V1ChunkCoverageInput } from './v1-levels.ts';
import { discoverV1TierSets, inferV2MediaKind, type V1TierSet, type V1TrustDomainName } from './v1-sources.ts';
import { columnExists, tableExists, withV1Db, withV1ReadObserver } from './v1-sql.ts';

export interface MigratedChunk { readonly chunk_index: number; readonly start_char: number; readonly end_char: number; readonly text: string; readonly text_hash: string; readonly media_path: string | null; readonly media_sha256: string | null; readonly embedding: Uint8Array | null; readonly embedding_model: string | null; readonly embedding_dim: number | null; }
export interface V1ItemParityFact { readonly v1_source_id: string; readonly v1_provider: string; readonly v1_trust_domains: readonly V1TrustDomainName[]; readonly min_expected_level: Level; }
export interface MigratedItemSettlement { readonly external_id: string; readonly tier: Level; readonly tier_source: TierSource; readonly rejudge_pending: boolean; readonly secret_tombstone: boolean; readonly extract_status: ExtractStatus; readonly extract_error: string | null; readonly chunks: readonly MigratedChunk[]; readonly v1_parity: V1ItemParityFact; }
export interface MigratedSourceBatch { readonly v1_source_id: string; readonly source: string; readonly part: string; readonly slot: string; readonly account_external_id: string; readonly batch: NormalizedBatch; readonly settlements: readonly MigratedItemSettlement[]; }
export interface ReadV1Options { readonly carryVectors?: boolean; readonly compatibleEmbeddingModels?: ReadonlySet<string>; readonly batchSize?: number; readonly v1Sources?: readonly string[]; readonly ownerConfigDir?: string; readonly homeDir?: string; readonly whatsappStateDir?: string; readonly onReadPath?: (absPath: string) => void; }
export interface V1DataRootSnapshot { readonly ownerRules: readonly MigratedOwnerRule[]; readonly people: MigratedPeopleData; readonly tierSets: readonly V1TierSet[]; readonly batches: () => Generator<MigratedSourceBatch, void, void>; }

type Keyed = { provider: string; account_scope: string; conversation_key?: string; conv?: string; provider_item_id: string };
type RawRow = { item_pk: number; provider: string; account_scope: string; conv: string; provider_item_id: string; title: string | null; locator_uri: string | null; mime_type: string | null; authored_at: string | null; fetched_at: string | null; indexed_at: string | null; trust_tier: string | null; tombstoned: number; sync_run_id: string | null; sender_id: string | null; sender_label: string | null; sender_is_owner: number | null; folder_keys_json: string | null; labels_json: string | null };
type RawChunk = { chunk_index: number; bounded_text: string; content_hash: string; media_path: string | null; media_sha256: string | null; embedding: Uint8Array | null; embedding_model: string | null; embedding_dim: number | null };
type LedgerRow = Keyed & { metadata_tier: string | null; content_tier: string | null; target_metadata_tier: string | null; target_content_tier: string | null; stored_trust_domain: string | null; stored_trust_tier: string | null; decided_by: string; reasons_json: string; metadata_pending: number; content_pending: number; routed: number };
type SecretLocRow = Keyed & { locator: string | null; title: string | null; names_releasable: number; detected_at: string };

const DOMAIN_ORDER: readonly V1TrustDomainName[] = ['public_safe', 'internal', 'secure_local'];
const DOMAIN_RANK: Readonly<Record<V1TrustDomainName, number>> = { public_safe: 0, internal: 1, secure_local: 2 };
const key4 = (r: Keyed) => `${r.provider}\0${r.account_scope}\0${r.conversation_key ?? r.conv ?? ''}\0${r.provider_item_id}`;
const subjectKey = (p: string, a: string, c: string, id: string) => createHash('sha256').update(JSON.stringify([p, a, c, id])).digest('hex');
const parseMs = (iso: string | null): number | null => { if (!iso) return null; const n = Date.parse(iso); return Number.isFinite(n) ? n : null; };
const parseJsonArr = (raw: string | null): { readonly values: string[]; readonly bad: boolean } => {
  if (!raw) return { values: [], bad: false };
  try {
    const p = JSON.parse(raw);
    if (Array.isArray(p)) return { values: p.filter((x): x is string => typeof x === 'string'), bad: false };
    if (p && typeof p === 'object' && Array.isArray((p as { labels?: unknown }).labels)) return { values: (p as { labels: unknown[] }).labels.filter((x): x is string => typeof x === 'string'), bad: false };
    return { values: [], bad: true };
  } catch { return { values: [], bad: true }; }
};

function buildSenderFact(senderId: string | null, senderLabel: string | null, isOwner: number | null): NormalizedSenderFact | null {
  if (!senderId && !senderLabel && isOwner === null) return null;
  const raw = senderId?.trim() || senderLabel?.trim() || '';
  if (!raw) return { identities: [], is_from_me: isOwner === 1 };
  let kind: IdentityKind = 'provider_id', value = raw;
  if (raw.endsWith('@lid')) kind = 'whatsapp_lid';
  else if (raw.endsWith('@s.whatsapp.net')) { kind = 'phone'; value = `+${raw.slice(0, -'@s.whatsapp.net'.length)}`; }
  else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) { kind = 'email'; value = raw.toLowerCase(); }
  else if (raw.startsWith('@')) { kind = 'handle'; value = raw.slice(1).toLowerCase(); }
  return { identities: [{ kind, value_norm: value, display_name: senderLabel ?? null, name_source: senderLabel ? 'profile' : 'raw' }], is_from_me: isOwner === 1 };
}
const inferConvKind = (id: string, fallback: ConversationKind): ConversationKind => (id.endsWith('@g.us') ? 'group' : id.includes('topic') ? 'topic' : fallback);

function readSidecars(set: V1TierSet) {
  const ledger = new Map<string, LedgerRow>(), activeCopies = new Map<string, Set<V1TrustDomainName>>(), overrides = new Map<string, string>(), intents = new Map<string, string>(), unreadable = new Set<string>();
  const snifferBySubj = new Map<string, string[]>(), windows = new Map<string, Map<number, string[]>>(), secrets = new Map<string, SecretLocRow>();
  if (set.ledgerPath) withV1Db(set.ledgerPath, (db) => {
    if (tableExists(db, 'tier_items')) { const o = (c: string) => (columnExists(db, 'tier_items', c) ? c : `NULL AS ${c}`); for (const r of db.all<LedgerRow>(`SELECT provider, account_scope, conversation_key, provider_item_id, metadata_tier, content_tier, ${o('target_metadata_tier')}, ${o('target_content_tier')}, ${o('stored_trust_domain')}, ${o('stored_trust_tier')}, decided_by, reasons_json, metadata_pending, content_pending, routed FROM tier_items`)) ledger.set(key4(r), r); }
    if (tableExists(db, 'tier_copies')) for (const c of db.all<Keyed & { trust_domain: V1TrustDomainName }>("SELECT provider, account_scope, conversation_key, provider_item_id, trust_domain FROM tier_copies WHERE copy_state = 'current' AND layers IN ('content', 'both')")) { const k = key4(c), s = activeCopies.get(k) ?? new Set<V1TrustDomainName>(); s.add(c.trust_domain); activeCopies.set(k, s); }
    if (tableExists(db, 'tier_overrides')) for (const o of db.all<Keyed & { override_json: string }>('SELECT provider, account_scope, conversation_key, provider_item_id, override_json FROM tier_overrides')) { const k = key4(o); try { const p = JSON.parse(o.override_json) as { kind?: string; tier?: string }; if (p.kind === 'tier' && typeof p.tier === 'string') overrides.set(k, p.tier); else if (p.kind !== 'not_secret') unreadable.add(k); } catch { unreadable.add(k); } }
    if (tableExists(db, 'tier_write_intents')) for (const w of db.all<Keyed & { kind: string }>('SELECT provider, account_scope, conversation_key, provider_item_id, kind FROM tier_write_intents')) intents.set(key4(w), w.kind);
  });
  if (set.snifferPath) withV1Db(set.snifferPath, (db) => {
    if (tableExists(db, 'sniffer_verdicts') && columnExists(db, 'sniffer_verdicts', 'model_subject')) for (const v of db.all<{ model_subject: string; tier: string }>('SELECT model_subject, tier FROM sniffer_verdicts WHERE model_subject IS NOT NULL')) { const a = snifferBySubj.get(v.model_subject) ?? []; a.push(v.tier); snifferBySubj.set(v.model_subject, a); }
    if (tableExists(db, 'chunk_window_verdicts')) for (const w of db.all<{ subject_key: string; content_hash: string; window_index: number; tier: string }>('SELECT subject_key, content_hash, window_index, tier FROM chunk_window_verdicts')) { const wk = `${w.subject_key}\0${w.content_hash}`, m = windows.get(wk) ?? new Map<number, string[]>(), a = m.get(w.window_index) ?? []; a.push(w.tier); m.set(w.window_index, a); windows.set(wk, m); }
  });
  if (set.secretLocationsPath) withV1Db(set.secretLocationsPath, (db) => {
    if (tableExists(db, 'secret_locations')) for (const s of db.all<SecretLocRow>('SELECT provider, account_scope, conversation_key, provider_item_id, locator, title, names_releasable, detected_at FROM secret_locations')) secrets.set(key4(s), s);
  });
  return { ledger, activeCopies, overrides, intents, unreadable, snifferBySubj, windows, secrets };
}

function* readTierSetBatches(
  set: V1TierSet, ownerRules: readonly MigratedOwnerRule[], extractions: ReadonlyMap<string, V1ExtractionInfo>,
  opts: { carryVectors: boolean; compatibleModels?: ReadonlySet<string>; batchSize: number; onReadPath?: (p: string) => void },
): Generator<MigratedSourceBatch, void, void> {
  const sc = withV1ReadObserver(opts.onReadPath, () => readSidecars(set)), xFolderNames = withV1ReadObserver(opts.onReadPath, () => readV1XReconcileFolders(set.reconcileDbPath));
  const mediaVerdicts = new Map<string, string[]>(), canCarry = opts.carryVectors && Boolean(opts.compatibleModels && opts.compatibleModels.size > 0);
  const merged = new Map<string, { row: RawRow; topDomain: V1TrustDomainName; domains: V1TrustDomainName[]; trustTiers: (string | null)[]; chunks: RawChunk[]; connectorId: string | null }>();
  for (const domain of DOMAIN_ORDER) {
    const dbPath = set.stores[domain];
    if (!dbPath) continue;
    withV1ReadObserver(opts.onReadPath, () => withV1Db(dbPath, (db) => {
      if (!tableExists(db, 'items')) return;
      const runConn = new Map<string, string>(), embedMeta = new Map<string, number>(), embByChunk = new Map<number, { vec: Uint8Array; model: string; dim: number; hash: string; itemPk: number }>(), chunksByItem = new Map<number, RawChunk[]>();
      if (tableExists(db, 'sync_runs')) for (const r of db.all<{ sync_run_id: string; connector_id: string }>('SELECT sync_run_id, connector_id FROM sync_runs')) runConn.set(r.sync_run_id, r.connector_id);
      if (tableExists(db, 'media_judgments')) for (const m of db.all<{ media_sha256: string; verdict: string }>('SELECT media_sha256, verdict FROM media_judgments')) { const a = mediaVerdicts.get(m.media_sha256) ?? []; a.push(m.verdict); mediaVerdicts.set(m.media_sha256, a); }
      if (canCarry && tableExists(db, 'embedding_models')) for (const em of db.all<{ model_id: string; dimension: number }>("SELECT model_id, dimension FROM embedding_models WHERE embedding_backend = 'local'")) if (opts.compatibleModels!.has(em.model_id)) embedMeta.set(em.model_id, em.dimension);
      if (canCarry && embedMeta.size > 0 && tableExists(db, 'chunk_embeddings')) for (const ce of db.all<{ chunk_pk: number; item_pk: number; model_id: string; content_hash: string; embedding: Uint8Array }>('SELECT chunk_pk, item_pk, model_id, content_hash, embedding FROM chunk_embeddings')) {
        const dim = embedMeta.get(ce.model_id);
        if (dim !== undefined && ce.embedding && ce.embedding.byteLength === dim * Float32Array.BYTES_PER_ELEMENT) embByChunk.set(ce.chunk_pk, { vec: new Uint8Array(ce.embedding.buffer, ce.embedding.byteOffset, ce.embedding.byteLength), model: ce.model_id, dim, hash: ce.content_hash, itemPk: ce.item_pk });
      }
      if (tableExists(db, 'chunks')) {
        const mediaCols = columnExists(db, 'chunks', 'media_path') && columnExists(db, 'chunks', 'media_sha256') ? 'media_path, media_sha256' : 'NULL AS media_path, NULL AS media_sha256';
        const inputHashCol = columnExists(db, 'chunks', 'embedding_input_hash') ? 'embedding_input_hash' : 'NULL AS embedding_input_hash';
        for (const c of db.all<{ chunk_pk: number; item_pk: number; chunk_index: number; bounded_text: string; content_hash: string; embedding_input_hash: string | null; media_path: string | null; media_sha256: string | null }>(`SELECT chunk_pk, item_pk, chunk_index, bounded_text, content_hash, ${inputHashCol}, ${mediaCols} FROM chunks ORDER BY item_pk, chunk_index ASC`)) {
          const emb = embByChunk.get(c.chunk_pk), ok = emb && emb.itemPk === c.item_pk && emb.hash === (c.embedding_input_hash ?? c.content_hash) ? emb : null;
          const arr = chunksByItem.get(c.item_pk) ?? [];
          arr.push({ chunk_index: c.chunk_index, bounded_text: c.bounded_text, content_hash: c.content_hash, media_path: c.media_path, media_sha256: c.media_sha256, embedding: ok?.vec ?? null, embedding_model: ok?.model ?? null, embedding_dim: ok?.dim ?? null });
          chunksByItem.set(c.item_pk, arr);
        }
      }
      const convExpr = columnExists(db, 'items', 'normalized_conversation') ? 'normalized_conversation' : "COALESCE(provider_conversation_id, '')", opt = (c: string, alias = c) => (columnExists(db, 'items', c) ? `${c} AS ${alias}` : `NULL AS ${alias}`);
      for (const row of db.all<RawRow>(`SELECT item_pk, provider, account_scope, ${convExpr} AS conv, provider_item_id, title, locator_uri, mime_type, authored_at, fetched_at, indexed_at, trust_tier, tombstoned, ${opt('sync_run_id')}, ${opt('sender_id')}, ${opt('sender_label')}, ${opt('sender_is_owner')}, ${opt('source_scope_folder_keys_json', 'folder_keys_json')}, ${opt('classification_labels_json', 'labels_json')} FROM items ORDER BY item_pk ASC`)) {
        const k = key4(row), ldg = sc.ledger.get(k);
        if (row.tombstoned !== 1 && ldg?.routed === 1) { const cur = sc.activeCopies.get(k); if (cur && cur.size > 0 && !cur.has(domain)) continue; }
        const rowChunks = chunksByItem.get(row.item_pk) ?? [], connId = row.sync_run_id ? (runConn.get(row.sync_run_id) ?? null) : null, prev = merged.get(k);
        if (!prev) merged.set(k, { row, topDomain: domain, domains: [domain], trustTiers: [row.trust_tier], chunks: rowChunks, connectorId: connId });
        else {
          if (!prev.domains.includes(domain)) prev.domains.push(domain);
          prev.trustTiers.push(row.trust_tier);
          if (DOMAIN_RANK[domain] > DOMAIN_RANK[prev.topDomain]) { prev.row = row; prev.topDomain = domain; if (rowChunks.length > 0) prev.chunks = rowChunks; if (connId) prev.connectorId = connId; }
          else if (prev.chunks.length === 0 && rowChunks.length > 0) prev.chunks = rowChunks;
        }
      }
    }));
  }

  const part = set.family ?? set.spec.defaultPart, byScope = new Map<string, string[]>();
  for (const k of new Set<string>([...merged.keys(), ...sc.secrets.keys()])) {
    const scope = merged.get(k)?.row.account_scope || sc.secrets.get(k)?.account_scope || 'acct-1', a = byScope.get(scope) ?? [];
    a.push(k); byScope.set(scope, a);
  }
  for (const [accountExternalId, keys] of byScope.entries()) {
    let items: NormalizedItem[] = [], settlements: MigratedItemSettlement[] = [];
    let convs = new Map<string, NormalizedConversation>(), folders = new Map<string, NormalizedFolder>();
    const flush = (done: boolean): MigratedSourceBatch => {
      const out: MigratedSourceBatch = { v1_source_id: set.spec.v1SourceId, source: set.spec.v2Source, part, slot: set.slot, account_external_id: accountExternalId, batch: { conversations: [...convs.values()], folders: [...folders.values()], items, done }, settlements };
      items = []; settlements = []; convs = new Map(); folders = new Map(); return out;
    };
    for (const k of keys) {
      const m = merged.get(k), sec = sc.secrets.get(k), intent = sc.intents.get(k) ?? null;
      if (intent === 'deletion' && (!m || m.row.tombstoned !== 1)) continue;
      if (!m && sec) {
        const resolved = resolveV1ItemLevel({ activeTrustDomains: ['secure_local'], trustTiers: [], inSecretLocations: true, writeIntentKind: intent, bodyText: '', chunks: [] }), rel = sec.names_releasable === 1;
        items.push({ part, external_id: sec.provider_item_id, conversation_external_id: sec.conversation_key || null, media_kind: set.spec.defaultMediaKind, title: rel ? sec.title : null, canonical_url: rel ? sec.locator : null, body_text: null, authored_at: null, saved_at: parseMs(sec.detected_at) ?? 0, status: 'live' });
        settlements.push({ external_id: sec.provider_item_id, tier: resolved.tier, tier_source: resolved.tierSource, rejudge_pending: false, secret_tombstone: true, extract_status: 'skipped', extract_error: null, chunks: [], v1_parity: { v1_source_id: set.spec.v1SourceId, v1_provider: sec.provider, v1_trust_domains: ['secure_local'], min_expected_level: resolved.minExpectedLevel } });
      } else if (m) {
        const { row } = m, fKeys = parseJsonArr(row.folder_keys_json).values, labels = parseJsonArr(row.labels_json).values, folderIds = [...new Set([...fKeys, ...labels])];
        const ext = extractions.get(`${row.provider}\0${row.account_scope}\0${row.provider_item_id}`) ?? extractions.get(`${row.provider}\0${row.provider_item_id}`) ?? null;
        const isDel = row.tombstoned === 1, rawBody = isDel ? '' : (m.chunks.length > 0 ? m.chunks.map((c) => c.bounded_text).join('') : (ext?.ocrText ?? ''));
        const subj = subjectKey(row.provider, row.account_scope, row.conv, row.provider_item_id);
        const chunkCov: V1ChunkCoverageInput[] = m.chunks.map((c) => ({ text: c.bounded_text, windowVerdicts: sc.windows.get(`${subj}\0${c.content_hash}`) ?? new Map() }));
        const itemMedia: (string | null)[] = [];
        for (const c of m.chunks) if (c.media_sha256) { const mv = mediaVerdicts.get(c.media_sha256); if (mv && mv.length > 0) itemMedia.push(...mv); else itemMedia.push(null); }
        const ldg = sc.ledger.get(k), pr = ldg ? parseJsonArr(ldg.reasons_json) : { values: [], bad: false };
        const resolved = resolveV1ItemLevel({
          activeTrustDomains: m.domains, trustTiers: m.trustTiers,
          ledger: ldg ? { metadataTier: ldg.metadata_tier, contentTier: ldg.content_tier, targetMetadataTier: ldg.target_metadata_tier, targetContentTier: ldg.target_content_tier, storedTrustDomain: ldg.stored_trust_domain, storedTrustTier: ldg.stored_trust_tier, decidedBy: ldg.decided_by, reasons: pr.values, metadataPending: ldg.metadata_pending === 1, contentPending: ldg.content_pending === 1 } : (isDel ? undefined : null),
          overrideTier: sc.overrides.get(k) ?? null, snifferVerdicts: sc.snifferBySubj.get(subj) ?? [], mediaVerdicts: itemMedia, inSecretLocations: sec !== undefined, writeIntentKind: intent,
          signalUnreadable: sc.unreadable.has(k) || pr.bad,
          matchesForceLowestOwnerRule: matchesForceLowestOwnerRule(ownerRules, { provider: row.provider, locatorUri: row.locator_uri, senderLabel: row.sender_label, senderId: row.sender_id, folderKeys: fKeys, labels }),
          bodyText: rawBody, chunks: chunkCov,
        });
        const isSecret = resolved.tier === LEVEL_SECRET, withhold = isSecret && sec?.names_releasable !== 1, outFolders = withhold ? [] : folderIds;
        for (const fid of outFolders) if (!folders.has(fid)) folders.set(fid, { external_id: fid, grouping_kind: set.spec.groupingKind, name: xFolderNames.get(fid) ?? fid });
        if (!withhold && row.conv && !convs.has(row.conv)) convs.set(row.conv, { external_id: row.conv, kind: inferConvKind(row.conv, set.spec.defaultConversationKind), title: row.title ?? row.conv });
        const dropBody = isDel || isSecret, extFail = !dropBody && ext?.status === 'failed', bodyText = dropBody || extFail ? null : (rawBody.length > 0 ? rawBody : null);
        const extractStatus: ExtractStatus = dropBody ? 'skipped' : extFail ? 'failed' : (bodyText !== null ? 'ready' : 'skipped');
        const outChunks: MigratedChunk[] = [];
        if (!dropBody && !extFail) for (let off = 0, i = 0; i < m.chunks.length; i += 1) {
          const c = m.chunks[i]!;
          outChunks.push({ chunk_index: c.chunk_index, start_char: off, end_char: off + c.bounded_text.length, text: c.bounded_text, text_hash: c.content_hash, media_path: c.media_sha256 ? `${c.media_sha256.toLowerCase()}.jpg` : (c.media_path ? basename(c.media_path) : null), media_sha256: c.media_sha256, embedding: c.embedding, embedding_model: c.embedding_model, embedding_dim: c.embedding_dim });
          off += c.bounded_text.length;
        }
        const authoredMs = parseMs(row.authored_at);
        items.push({ part, external_id: row.provider_item_id, conversation_external_id: row.conv || null, ...(outFolders.length > 0 ? { folder_external_ids: outFolders } : {}), media_kind: inferV2MediaKind(row.mime_type, set.spec, set.family), title: withhold ? null : row.title, sender: withhold ? null : buildSenderFact(row.sender_id, row.sender_label, row.sender_is_owner), canonical_url: withhold ? null : row.locator_uri, body_text: bodyText, authored_at: authoredMs, saved_at: parseMs(row.fetched_at) ?? parseMs(row.indexed_at) ?? authoredMs ?? 0, saved_at_estimated: m.connectorId === 'x_bookmarks_archive', status: isDel ? 'deleted' : 'live' });
        settlements.push({ external_id: row.provider_item_id, tier: resolved.tier, tier_source: resolved.tierSource, rejudge_pending: !isDel && resolved.rejudgePending, secret_tombstone: resolved.secretTombstone, extract_status: extractStatus, extract_error: extFail ? (ext?.error ?? 'extract_failed') : null, chunks: outChunks, v1_parity: { v1_source_id: set.spec.v1SourceId, v1_provider: row.provider, v1_trust_domains: m.domains, min_expected_level: resolved.minExpectedLevel } });
      }
      if (items.length >= opts.batchSize) yield flush(false);
    }
    if (items.length > 0) yield flush(true);
  }
}

export function readV1DataRoot(dataDir: string, options: ReadV1Options = {}): V1DataRootSnapshot {
  const { ownerRules, people, extractions, tierSets } = withV1ReadObserver(options.onReadPath, () => {
    const filter = options.v1Sources ? new Set(options.v1Sources) : null;
    return { ownerRules: readV1OwnerRules(dataDir, { ownerConfigDir: options.ownerConfigDir, homeDir: options.homeDir }), people: readV1People(dataDir), extractions: readV1ExtractionJobs(dataDir), tierSets: discoverV1TierSets(dataDir, { whatsappStateDir: options.whatsappStateDir }).filter((s) => !filter || filter.has(s.spec.v1SourceId)) };
  });
  const opts = { carryVectors: options.carryVectors === true, compatibleModels: options.compatibleEmbeddingModels, batchSize: options.batchSize ?? DEFAULT_LIMITS.PUSH_BATCH_MAX_ITEMS, onReadPath: options.onReadPath };
  return { ownerRules, people, tierSets, *batches() { for (const set of tierSets) yield* readTierSetBatches(set, ownerRules, extractions, opts); } };
}
export function* readV1SourceBatches(dataDir: string, options: ReadV1Options = {}): Generator<MigratedSourceBatch, void, void> { yield* readV1DataRoot(dataDir, options).batches(); }
