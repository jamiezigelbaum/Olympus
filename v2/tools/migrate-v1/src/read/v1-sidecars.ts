// Streaming one-item-at-a-time SQLite loader for a v1 tier set (strictly read-only, Rule 8).
// Wall 1: collects every level fact across every store and sidecar with zero filtering on level.
// Wall 2: every side table joins through buildV1JoinKey(account, source, providerItemId, copy?).
// Rule 8: page buffer holds item rows' own columns only; per-item chunks, vectors, media and
//         single-row SQL level facts are loaded at the item's turn and let go after batching.

import { createHash } from 'node:crypto';
import { LEVEL_SECURE, type Level } from '@olympus/memory-core';
import {
  V1_LEDGER_TIER_MAP,
  V1_SNIFFER_VERDICT_MAP,
  V1_TRUST_DOMAIN_MAP,
  V1_TRUST_TIER_MAP,
  V1_WINDOW_VERDICT_MAP,
  sqlLevelCaseExpr,
} from './v1-levels.ts';
import type { V1TierSet, V1TrustDomainName } from './v1-sources.ts';
import {
  V1_READ_PAGE_SIZE,
  columnExists,
  forEachInRow,
  openV1ReadOnly,
  streamRowidPages,
  tableExists,
  type V1ReadContext,
  type V1ReadOnlyDb,
} from './v1-sql.ts';

export interface V1JoinKeyParts {
  readonly account: string;
  readonly source: string;
  readonly providerItemId: string;
  readonly copy?: string;
}
export const buildV1JoinKey = (p: V1JoinKeyParts): string =>
  JSON.stringify(
    p.copy !== undefined
      ? [p.account, p.source, p.providerItemId, p.copy]
      : [p.account, p.source, p.providerItemId],
  );
export const joinKey = (a: string, s: string, id: string, copy?: string): string =>
  buildV1JoinKey({ account: a, source: s, providerItemId: id, copy });

export interface Keyed {
  provider: string;
  account_scope: string;
  conversation_key?: string;
  conv?: string;
  provider_item_id: string;
}
export interface RawRow extends Keyed {
  item_pk: number;
  family: string | null;
  conv: string;
  title: string | null;
  locator_uri: string | null;
  mime_type: string | null;
  authored_at: string | null;
  fetched_at: string | null;
  indexed_at: string | null;
  content_hash: string | null;
  trust_tier: string | null;
  tombstoned: number;
  sync_run_id: string | null;
  sender_id: string | null;
  sender_label: string | null;
  sender_is_owner: number | null;
  folder_keys_json: string | null;
  labels_json: string | null;
  bytes_available: number | null;
  size_bytes: number | null;
  source_version: string | null;
}
export interface RawChunk {
  chunk_index: number;
  bounded_text: string;
  content_hash: string;
  media_path: string | null;
  media_sha256: string | null;
  media_verdicts: readonly string[];
  embedding: Uint8Array | null;
  embedding_model: string | null;
  embedding_provider: string | null;
  embedding_backend: string | null;
  embedding_dim: number | null;
  embedding_epoch: string | null;
  embedding_current: boolean;
  embedding_stored_numbers: number;
}
export interface LedgerFact {
  readonly autoMetaClaim: Level | null;
  readonly autoMetaOkClaim: Level | null;
  readonly autoContClaim: Level | null;
  readonly autoContOkClaim: Level | null;
  readonly ovMetaClaim: Level | null;
  readonly ovMetaOkClaim: Level | null;
  readonly ovContClaim: Level | null;
  readonly ovContOkClaim: Level | null;
  readonly ruleMetaClaim: Level | null;
  readonly ruleMetaOkClaim: Level | null;
  readonly ruleContClaim: Level | null;
  readonly ruleContOkClaim: Level | null;
  readonly targetMetaClaim: Level | null;
  readonly targetContClaim: Level | null;
  readonly storedDomainClaim: Level | null;
  readonly storedTrustClaim: Level | null;
  readonly anyPending: boolean;
  readonly anyRouted: boolean;
  readonly anyUnread: boolean;
  readonly convKeys: readonly string[];
}
export interface TierCopyFact {
  readonly curBodyClaim: Level | null;
  readonly oldBodyClaim: Level | null;
  readonly curMetaClaim: Level | null;
  readonly oldMetaClaim: Level | null;
  readonly convKeys: readonly string[];
}
export interface OverrideFact {
  readonly maxClaim: Level | null;
  readonly maxKnownClaim: Level | null;
  readonly hasUnreadable: boolean;
}
export type IntentFact = { readonly hasSecret: boolean; readonly hasDeletion: boolean };
export type SnifferFact = { readonly curMax: Level | null; readonly oldMax: Level | null };
export type WindowFact = SnifferFact & { readonly curKnown: boolean };
export interface SecretLocRow extends Keyed {
  locator: string | null;
  detected_at: string;
}
export interface StoreCopy {
  readonly domain: V1TrustDomainName;
  readonly row: RawRow;
  readonly maxTrustClaim: Level;
  readonly anyTombstoned: boolean;
  readonly chunks: readonly RawChunk[];
  readonly connectorId: string | null;
  readonly active: boolean;
}
export interface V1LoadedItem {
  readonly allCopies: readonly StoreCopy[];
  readonly ledgerFacts: readonly LedgerFact[];
  readonly tierCopyFacts: readonly TierCopyFact[];
  readonly overrideFacts: readonly OverrideFact[];
  readonly intentFact: IntentFact;
  readonly secRows: readonly SecretLocRow[];
  readonly queryVerdicts: (
    subjs: readonly string[],
    primarySubj: string | null,
    curHashes: readonly string[],
  ) => {
    readonly snifferFacts: readonly SnifferFact[];
    readonly windowFacts: readonly WindowFact[];
  };
  readonly hasWindowVerdict: (subj: string, hash: string, idx: number) => boolean;
}
export interface V1TierSetSession {
  streamItems(pageSize: number): Generator<V1LoadedItem, void, void>;
  close(): void;
}

type KeyRow = Pick<Keyed, 'provider' | 'account_scope' | 'provider_item_id'>;
type EmbRow = {
  chunk_pk: number;
  item_pk: number;
  model_id: string;
  content_hash: string;
  embedding: Uint8Array;
};
type ChunkRow = Pick<
  RawChunk,
  'chunk_index' | 'bounded_text' | 'content_hash' | 'media_path' | 'media_sha256'
> & { chunk_pk: number; item_pk: number; embedding_input_hash: string | null };
type EmbedMeta = {
  readonly provider: string | null;
  readonly dimension: number | null;
  readonly backend: string | null;
  readonly epoch: string | null;
};
type OpenStore = ReturnType<typeof openStoreHandle>;
type VerdictSpec = {
  from: string;
  col: string;
  expr: { claimSql: string; knownSql: string };
  hasHash: boolean;
  allowNull: boolean;
};

const DOMAINS: readonly V1TrustDomainName[] = ['public_safe', 'internal', 'secure_local'];
const ITEM_W = 'provider = ? AND account_scope = ? AND provider_item_id = ?';
const ITEM_W_QUAL = 'items.provider = ? AND items.account_scope = ? AND items.provider_item_id = ?';
const TRUST_EXPR = sqlLevelCaseExpr(V1_TRUST_TIER_MAP, 'trust_tier');
const ITEM_AGG_SQL =
  `SELECT COUNT(*) AS cnt, MAX(${TRUST_EXPR.claimSql}) AS mt, ` +
  `MAX(CASE WHEN tombstoned = 1 THEN 1 ELSE 0 END) AS tb FROM items WHERE ${ITEM_W}`;
const INTENT_SQL =
  "SELECT COALESCE(MAX(CASE WHEN kind = 'secret' THEN 1 ELSE 0 END), 0) AS s, " +
  `COALESCE(MAX(CASE WHEN kind = 'deletion' THEN 1 ELSE 0 END), 0) AS d FROM tier_write_intents WHERE ${ITEM_W}`;
const SECRET_SQL = `SELECT COUNT(*) AS cnt, MIN(conversation_key) AS ck, MIN(locator) AS loc, MAX(detected_at) AS det FROM secret_locations WHERE ${ITEM_W}`;
const WIN_SQL =
  'SELECT 1 FROM chunk_window_verdicts WHERE subject_key = ? AND content_hash = ? AND window_index = ? LIMIT 1';
const CONN_SQL = 'SELECT connector_id FROM sync_runs WHERE sync_run_id = ? LIMIT 1';
const COPY_DOM_EXPR = sqlLevelCaseExpr(V1_TRUST_DOMAIN_MAP, 'trust_domain');
const COPY_AGG_SQL =
  'SELECT COUNT(*) AS cnt, ' +
  `MAX(CASE WHEN COALESCE(copy_state, '') = 'current' AND COALESCE(layers, '') != 'metadata' THEN ${COPY_DOM_EXPR.claimSql} END) AS cb, ` +
  `MAX(CASE WHEN COALESCE(copy_state, '') != 'current' AND COALESCE(layers, '') != 'metadata' THEN ${COPY_DOM_EXPR.claimSql} END) AS ob, ` +
  `MAX(CASE WHEN COALESCE(copy_state, '') = 'current' AND layers = 'metadata' THEN ${COPY_DOM_EXPR.claimSql} END) AS cm, ` +
  `MAX(CASE WHEN COALESCE(copy_state, '') != 'current' AND layers = 'metadata' THEN ${COPY_DOM_EXPR.claimSql} END) AS om, ` +
  "MAX(CASE WHEN copy_state = 'current' AND layers IN ('content', 'both') AND trust_domain = 'public_safe' THEN 1 ELSE 0 END) AS dp, " +
  "MAX(CASE WHEN copy_state = 'current' AND layers IN ('content', 'both') AND trust_domain = 'internal' THEN 1 ELSE 0 END) AS di, " +
  "MAX(CASE WHEN copy_state = 'current' AND layers IN ('content', 'both') AND trust_domain = 'secure_local' THEN 1 ELSE 0 END) AS ds, " +
  `MIN(conversation_key) AS ck1, MAX(conversation_key) AS ck2 FROM tier_copies WHERE ${ITEM_W}`;
const OV_TIER_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, "json_extract(override_json, '$.tier')");
const OV_OBJ = "(json_valid(override_json) = 1 AND json_type(override_json) = 'object')";
const OV_IS_TIER = `(${OV_OBJ} AND json_extract(override_json, '$.kind') = 'tier' AND json_type(override_json, '$.tier') = 'text')`;
const OV_IS_NOT_SECRET = `(${OV_OBJ} AND json_extract(override_json, '$.kind') = 'not_secret')`;
const OV_AGG_SQL =
  'SELECT COUNT(*) AS cnt, ' +
  `MAX(CASE WHEN ${OV_IS_TIER} THEN ${OV_TIER_EXPR.claimSql} END) AS mc, ` +
  `MAX(CASE WHEN ${OV_IS_TIER} AND ${OV_TIER_EXPR.knownSql} = 1 THEN ${OV_TIER_EXPR.claimSql} END) AS mkc, ` +
  `MAX(CASE WHEN NOT ${OV_IS_TIER} AND NOT ${OV_IS_NOT_SECRET} THEN 1 ELSE 0 END) AS bad ` +
  `FROM tier_overrides WHERE ${ITEM_W}`;
const LEDGER_META_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, 'metadata_tier');
const LEDGER_CONT_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, 'content_tier');
const LEDGER_TMETA_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, 'target_metadata_tier');
const LEDGER_TCONT_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, 'target_content_tier');
const LEDGER_SDOM_EXPR = sqlLevelCaseExpr(V1_TRUST_DOMAIN_MAP, 'stored_trust_domain');
const LEDGER_STRUST_EXPR = sqlLevelCaseExpr(V1_TRUST_TIER_MAP, 'stored_trust_tier');
const REASONS_ARR =
  "CASE WHEN json_valid(reasons_json) = 1 AND json_type(reasons_json) = 'array' THEN json(reasons_json) " +
  "WHEN json_valid(reasons_json) = 1 AND json_type(reasons_json) = 'object' AND json_type(reasons_json, '$.labels') = 'array' THEN json_extract(reasons_json, '$.labels') " +
  'ELSE NULL END';
const REASONS_BAD = `(reasons_json IS NOT NULL AND reasons_json != '' AND (${REASONS_ARR}) IS NULL)`;
const LEDGER_PENDING =
  `(metadata_pending = 1 OR content_pending = 1 OR ${REASONS_BAD} ` +
  `OR INSTR(COALESCE(${REASONS_ARR}, ''), '"content:owner_override_secret_review"') > 0)`;
const LEDGER_OV = "(decided_by = 'override')";
const LEDGER_RULE =
  `(NOT ${LEDGER_OV} AND (decided_by = 'owner_rule' ` +
  `OR INSTR(COALESCE(${REASONS_ARR}, ''), '"metadata:owner_rule:') > 0))`;
const LEDGER_AUTO = `(NOT ${LEDGER_OV} AND NOT ${LEDGER_RULE})`;
const SNIFFER_EXPR = sqlLevelCaseExpr(V1_SNIFFER_VERDICT_MAP, 'tier');
const WIN_SPEC: VerdictSpec = {
  from: 'FROM chunk_window_verdicts',
  col: 'subject_key',
  expr: sqlLevelCaseExpr(V1_WINDOW_VERDICT_MAP, 'tier'),
  hasHash: true,
  allowNull: false,
};

const hasRows = (db: V1ReadOnlyDb, tbl: string, w = '') =>
  tableExists(db, tbl) && Boolean(db.get(`SELECT 1 FROM ${tbl}${w ? ` WHERE ${w}` : ''} LIMIT 1`));
const maxLvl = (a: Level | null, b: number | null | undefined): Level | null =>
  b == null ? a : a === null || b > a ? (b as Level) : a;
const ph = (n: number) => Array(n).fill('?').join(',');
const uniqNonNull = (a: string | null, b: string | null): string[] =>
  a === null ? (b === null ? [] : [b]) : b === null || b === a ? [a] : [a, b];

function* streamDistinctItemKeys(
  db: V1ReadOnlyDb,
  from: string,
  pageSize: number,
): Generator<(KeyRow & { _rowid: number })[], void, void> {
  const limit = Math.max(1, Math.min(pageSize, V1_READ_PAGE_SIZE));
  const grp = `${from} GROUP BY provider, account_scope, provider_item_id`;
  const firstSql = `SELECT MIN(rowid) AS _rowid, provider, account_scope, provider_item_id ${grp} ORDER BY _rowid ASC LIMIT ?`;
  const nextSql = `SELECT MIN(rowid) AS _rowid, provider, account_scope, provider_item_id ${grp} HAVING MIN(rowid) > ? ORDER BY _rowid ASC LIMIT ?`;
  let last: number | null = null;
  for (;;) {
    const rows: (KeyRow & { _rowid: number })[] =
      last === null
        ? db.all<KeyRow & { _rowid: number }>(firstSql, limit)
        : db.all<KeyRow & { _rowid: number }>(nextSql, last, limit);
    if (rows.length === 0) break;
    last = rows[rows.length - 1]!._rowid;
    yield rows;
    if (rows.length < limit) break;
  }
}

export const v1SubjectKey = (p: string, a: string, c: string, id: string): string =>
  createHash('sha256')
    .update(JSON.stringify([p, a, c, id]))
    .digest('hex');

const ldgPair = (cond: string, ex: { claimSql: string; knownSql: string }, a: string) =>
  `MAX(CASE WHEN ${cond} THEN ${ex.claimSql} END) AS ${a}, ` +
  `MAX(CASE WHEN ${cond} AND NOT ${LEDGER_PENDING} AND ${ex.knownSql} = 1 THEN ${ex.claimSql} END) AS ${a}k`;

function buildLedgerAggSql(db: V1ReadOnlyDb): string {
  const hasCol = (c: string) => columnExists(db, 'tier_items', c);
  const optClaim = (c: string, expr: { claimSql: string }, alias: string) =>
    hasCol(c)
      ? `MAX(CASE WHEN ${c} IS NOT NULL THEN ${expr.claimSql} END) AS ${alias}`
      : `NULL AS ${alias}`;
  return [
    'SELECT COUNT(*) AS cnt',
    ldgPair(LEDGER_AUTO, LEDGER_META_EXPR, 'am'),
    ldgPair(LEDGER_AUTO, LEDGER_CONT_EXPR, 'ac'),
    ldgPair(LEDGER_OV, LEDGER_META_EXPR, 'om'),
    ldgPair(LEDGER_OV, LEDGER_CONT_EXPR, 'oc'),
    ldgPair(LEDGER_RULE, LEDGER_META_EXPR, 'rm'),
    ldgPair(LEDGER_RULE, LEDGER_CONT_EXPR, 'rc'),
    optClaim('target_metadata_tier', LEDGER_TMETA_EXPR, 'tm'),
    optClaim('target_content_tier', LEDGER_TCONT_EXPR, 'tc'),
    optClaim('stored_trust_domain', LEDGER_SDOM_EXPR, 'sd'),
    optClaim('stored_trust_tier', LEDGER_STRUST_EXPR, 'st'),
    `MAX(CASE WHEN ${LEDGER_PENDING} THEN 1 ELSE 0 END) AS pend`,
    'MAX(CASE WHEN routed = 1 THEN 1 ELSE 0 END) AS rtd',
    `${hasCol('content_read') ? 'MAX(CASE WHEN content_read = 0 THEN 1 ELSE 0 END)' : '0'} AS unr`,
    `MIN(conversation_key) AS ck1, MAX(conversation_key) AS ck2 FROM tier_items WHERE ${ITEM_W}`,
  ].join(', ');
}

function openStoreHandle(
  domain: V1TrustDomainName,
  dbPath: string,
  ctx: V1ReadContext,
  canCarry: boolean,
) {
  const db = openV1ReadOnly(dbPath, ctx);
  const hasItems = hasRows(db, 'items');
  const embedMeta = new Map<string, EmbedMeta>();
  if (hasItems && canCarry && tableExists(db, 'embedding_models')) {
    const optEm = (c: string) => (columnExists(db, 'embedding_models', c) ? c : `NULL AS ${c}`);
    const cols = `model_id, ${optEm('provider')}, ${optEm('dimension')}, ${optEm('embedding_backend')}, ${optEm('embedding_epoch')}`;
    const pages = streamRowidPages<{
      model_id: string;
      provider: string | null;
      dimension: number | null;
      embedding_backend: string | null;
      embedding_epoch: string | null;
    }>(db, 'FROM embedding_models', cols);
    for (const p of pages)
      for (const em of p)
        embedMeta.set(em.model_id, {
          provider: em.provider,
          dimension: em.dimension,
          backend: em.embedding_backend,
          epoch: em.embedding_epoch,
        });
  }
  const opt = (c: string, a = c) =>
    columnExists(db, 'items', c) ? `items.${c} AS ${a}` : `NULL AS ${a}`;
  const conv =
    hasItems && columnExists(db, 'items', 'normalized_conversation')
      ? 'items.normalized_conversation'
      : "COALESCE(items.provider_conversation_id, '')";
  const itemCols = hasItems
    ? `items.item_pk, ${opt('family')}, items.provider, items.account_scope, ${conv} AS conv, items.provider_item_id, items.title, items.locator_uri, ` +
      `items.mime_type, items.authored_at, items.fetched_at, items.indexed_at, ${opt('content_hash')}, items.trust_tier, items.tombstoned, ${opt('sync_run_id')}, ` +
      `${opt('sender_id')}, ${opt('sender_label')}, ${opt('sender_is_owner')}, ` +
      `${opt('source_scope_folder_keys_json', 'folder_keys_json')}, ${opt('classification_labels_json', 'labels_json')}, ` +
      `${opt('bytes_available')}, ${opt('size_bytes')}, ${opt('source_version')}`
    : '';
  const hasChunks = hasItems && tableExists(db, 'chunks');
  const hasMediaCols =
    hasChunks &&
    columnExists(db, 'chunks', 'media_path') &&
    columnExists(db, 'chunks', 'media_sha256');
  const hasInHash = hasChunks && columnExists(db, 'chunks', 'embedding_input_hash');
  const chunkCols = hasChunks
    ? `chunk_pk, item_pk, chunk_index, bounded_text, content_hash, ${hasInHash ? 'embedding_input_hash' : 'NULL AS embedding_input_hash'}, ${hasMediaCols ? 'media_path, media_sha256' : 'NULL AS media_path, NULL AS media_sha256'}`
    : '';
  const repSql = hasItems
    ? `SELECT ${itemCols} FROM items WHERE ${ITEM_W} ORDER BY items.rowid ASC LIMIT 1`
    : '';
  const repChunkSql =
    hasItems && hasChunks
      ? `SELECT ${itemCols} FROM items LEFT JOIN chunks ON chunks.item_pk = items.item_pk WHERE ${ITEM_W_QUAL} ORDER BY (CASE WHEN chunks.chunk_pk IS NOT NULL THEN 0 ELSE 1 END) ASC, items.rowid ASC LIMIT 1`
      : repSql;
  return {
    domain,
    db,
    hasItems,
    hasSyncRuns: hasItems && tableExists(db, 'sync_runs'),
    hasChunks,
    hasMedia: hasChunks && hasRows(db, 'media_judgments'),
    hasEmb: hasChunks && canCarry && hasRows(db, 'chunk_embeddings'),
    repSql,
    repChunkSql,
    chunkCols,
    embedMeta,
  };
}

type EmbHit = {
  vec: Uint8Array;
  model: string;
  provider: string | null;
  backend: string | null;
  dim: number | null;
  epoch: string | null;
  storedNumbers: number;
};

/** Loads chunks, current stored vector facts (strict embedding_input_hash match), and media for ONE item. */
function loadChunksForOneItem(s: OpenStore, itemPk: number): RawChunk[] {
  if (!s.hasChunks) return [];
  const chunks: RawChunk[] = [];
  const pages = streamRowidPages<ChunkRow, number>(
    s.db,
    'FROM chunks',
    s.chunkCols,
    'item_pk = ?',
    [itemPk],
    V1_READ_PAGE_SIZE,
    'chunk_index',
  );
  for (const page of pages) {
    const embMap = new Map<number, EmbHit>();
    if (s.hasEmb) {
      const chunkByPk = new Map<number, ChunkRow>();
      for (const c of page) chunkByPk.set(c.chunk_pk, c);
      const pks = page.map((c) => c.chunk_pk);
      const cols = 'chunk_pk, item_pk, model_id, content_hash, embedding';
      forEachInRow<EmbRow, number>(s.db, 'FROM chunk_embeddings', 'chunk_pk', cols, pks, (ce) => {
        const c = chunkByPk.get(ce.chunk_pk);
        if (
          !c ||
          ce.item_pk !== c.item_pk ||
          c.embedding_input_hash === null ||
          ce.content_hash !== c.embedding_input_hash ||
          !ce.embedding
        )
          return;
        const meta = s.embedMeta.get(ce.model_id);
        const { buffer, byteOffset, byteLength } = ce.embedding;
        const vec = new Uint8Array(buffer, byteOffset, byteLength);
        const storedNumbers =
          byteLength % Float32Array.BYTES_PER_ELEMENT === 0
            ? byteLength / Float32Array.BYTES_PER_ELEMENT
            : 0;
        embMap.set(ce.chunk_pk, {
          vec,
          model: ce.model_id,
          provider: meta?.provider ?? null,
          backend: meta?.backend ?? null,
          dim: meta?.dimension ?? null,
          epoch: meta?.epoch ?? null,
          storedNumbers,
        });
      });
    }
    const mediaMap = new Map<string, string[]>();
    if (s.hasMedia) {
      const shas = [...new Set(page.map((c) => c.media_sha256).filter(Boolean))] as string[];
      const cols = 'media_sha256, verdict';
      if (shas.length) {
        forEachInRow<{ media_sha256: string; verdict: string }>(
          s.db,
          'FROM media_judgments',
          'media_sha256',
          cols,
          shas,
          (m) => {
            const xs = mediaMap.get(m.media_sha256);
            if (xs) xs.push(m.verdict);
            else mediaMap.set(m.media_sha256, [m.verdict]);
          },
        );
      }
    }
    for (const c of page) {
      const ok = embMap.get(c.chunk_pk) ?? null;
      chunks.push({
        chunk_index: c.chunk_index,
        bounded_text: c.bounded_text,
        content_hash: c.content_hash,
        media_path: c.media_path,
        media_sha256: c.media_sha256,
        media_verdicts: c.media_sha256 ? (mediaMap.get(c.media_sha256) ?? []) : [],
        embedding: ok?.vec ?? null,
        embedding_model: ok?.model ?? null,
        embedding_provider: ok?.provider ?? null,
        embedding_backend: ok?.backend ?? null,
        embedding_dim: ok?.dim ?? null,
        embedding_epoch: ok?.epoch ?? null,
        embedding_current: ok !== null,
        embedding_stored_numbers: ok?.storedNumbers ?? 0,
      });
    }
  }
  return chunks;
}

function existsKeyRow(db: V1ReadOnlyDb, from: string, r: KeyRow): boolean {
  return Boolean(
    db.get(
      `SELECT 1 ${from} WHERE ${ITEM_W} LIMIT 1`,
      r.provider,
      r.account_scope,
      r.provider_item_id,
    ),
  );
}

/** Single-row SQL aggregate for either sniffer_verdicts or chunk_window_verdicts. */
function queryVerdictOneRow(
  db: V1ReadOnlyDb,
  sp: VerdictSpec,
  subjs: readonly string[],
  pSubj: string | null,
  hashes: readonly string[],
): WindowFact {
  const { from, col, expr, hasHash, allowNull } = sp;
  const agg = (w: string, ...p: unknown[]) =>
    db.get<{ cnt: number; mc: number | null; kn: number | null }>(
      `SELECT COUNT(*) AS cnt, MAX(${expr.claimSql}) AS mc, MIN(${expr.knownSql}) AS kn ${from} WHERE ${w}`,
      ...p,
    );
  if (hashes.length <= V1_READ_PAGE_SIZE) {
    let isCur = '0';
    const cp: unknown[] = [];
    if (pSubj !== null) {
      if (!hasHash) [isCur, cp[0]] = [`${col} = ?`, pSubj];
      else if (hashes.length > 0) {
        isCur = `(${col} = ? AND (${allowNull ? 'content_hash IS NULL OR ' : ''}content_hash IN (${ph(hashes.length)})))`;
        cp.push(pSubj, ...hashes);
      } else if (allowNull) [isCur, cp[0]] = [`(${col} = ? AND content_hash IS NULL)`, pSubj];
    }
    const sql =
      `SELECT MAX(CASE WHEN ${isCur} THEN ${expr.claimSql} END) AS cm, ` +
      `MIN(CASE WHEN ${isCur} THEN ${expr.knownSql} END) AS ck, ` +
      `MAX(CASE WHEN NOT (${isCur}) THEN ${expr.claimSql} END) AS om ${from} WHERE ${col} IN (${ph(subjs.length)})`;
    const r = db.get<{ cm: number | null; ck: number | null; om: number | null }>(
      sql,
      ...cp,
      ...cp,
      ...cp,
      ...subjs,
    );
    return { curMax: maxLvl(null, r?.cm), curKnown: r?.ck === 1, oldMax: maxLvl(null, r?.om) };
  }
  const all = agg(`${col} IN (${ph(subjs.length)})`, ...subjs);
  if (!all?.cnt) return { curMax: null, curKnown: false, oldMax: null };
  let [curMax, curKnown, curCnt] = [null as Level | null, true, 0];
  const fold = (r: ReturnType<typeof agg>) => {
    if (!r?.cnt) return;
    curCnt += r.cnt;
    curMax = maxLvl(curMax, r.mc);
    if (r.kn !== 1) curKnown = false;
  };
  if (pSubj !== null) {
    if (allowNull) fold(agg(`${col} = ? AND content_hash IS NULL`, pSubj));
    for (let i = 0; i < hashes.length; i += V1_READ_PAGE_SIZE) {
      const s = hashes.slice(i, i + V1_READ_PAGE_SIZE);
      fold(agg(`${col} = ? AND content_hash IN (${ph(s.length)})`, pSubj, ...s));
    }
  }
  return {
    curMax,
    curKnown: curCnt > 0 && curKnown,
    oldMax: curCnt < all.cnt ? maxLvl(null, all.mc) : null,
  };
}

export function openV1TierSetSession(
  set: V1TierSet,
  ctx: V1ReadContext,
  canCarry: boolean,
): V1TierSetSession {
  const allDbs: V1ReadOnlyDb[] = [];
  const openDb = (p: string) => {
    const db = openV1ReadOnly(p, ctx);
    allDbs.push(db);
    return db;
  };
  const stores: OpenStore[] = [];
  let ledgers: {
    db: V1ReadOnlyDb;
    ledgerSql: string | null;
    copies: boolean;
    ov: boolean;
    intents: boolean;
  }[] = [];
  let sniffers: { db: V1ReadOnlyDb; sniff: VerdictSpec | null; win: VerdictSpec | null }[] = [];
  let secrets: { db: V1ReadOnlyDb; has: boolean }[] = [];

  try {
    for (const d of DOMAINS) {
      if (!set.stores[d]) continue;
      const h = openStoreHandle(d, set.stores[d]!, ctx, canCarry);
      allDbs.push(h.db);
      stores.push(h);
    }
    ledgers = set.ledgerPaths.map((p) => {
      const db = openDb(p);
      return {
        db,
        ledgerSql: hasRows(db, 'tier_items') ? buildLedgerAggSql(db) : null,
        copies: hasRows(db, 'tier_copies'),
        ov: hasRows(db, 'tier_overrides'),
        intents: hasRows(db, 'tier_write_intents'),
      };
    });
    sniffers = set.snifferPaths.map((p) => {
      const db = openDb(p);
      const hasS =
        tableExists(db, 'sniffer_verdicts') &&
        columnExists(db, 'sniffer_verdicts', 'model_subject') &&
        hasRows(db, 'sniffer_verdicts', 'model_subject IS NOT NULL');
      const sniff: VerdictSpec | null = hasS
        ? {
            from: 'FROM sniffer_verdicts',
            col: 'model_subject',
            expr: SNIFFER_EXPR,
            hasHash: columnExists(db, 'sniffer_verdicts', 'content_hash'),
            allowNull: true,
          }
        : null;
      return { db, sniff, win: hasRows(db, 'chunk_window_verdicts') ? WIN_SPEC : null };
    });
    secrets = set.secretLocationsPaths.map((p) => {
      const db = openDb(p);
      return { db, has: hasRows(db, 'secret_locations') };
    });
  } catch (err) {
    for (const db of allDbs) db.close();
    throw err;
  }

  const hasWindowVerdict = (subj: string, hash: string, idx: number) =>
    sniffers.some((h) => h.win && Boolean(h.db.get(WIN_SQL, subj, hash, idx)));
  const queryVerdicts = (
    subjs: readonly string[],
    pSubj: string | null,
    hashes: readonly string[],
  ) => {
    const snifferFacts: SnifferFact[] = [];
    const windowFacts: WindowFact[] = [];
    if (!subjs.length) return { snifferFacts, windowFacts };
    for (const h of sniffers) {
      if (h.sniff) {
        const f = queryVerdictOneRow(h.db, h.sniff, subjs, pSubj, hashes);
        if (f.curMax !== null || f.oldMax !== null)
          snifferFacts.push({ curMax: f.curMax, oldMax: f.oldMax });
      }
      if (h.win) {
        const f = queryVerdictOneRow(h.db, h.win, subjs, pSubj, hashes);
        if (f.curMax !== null || f.oldMax !== null) windowFacts.push(f);
      }
    }
    return { snifferFacts, windowFacts };
  };

  type SecAgg = { cnt: number; ck: string | null; loc: string | null; det: string | null };
  type SqlRow = Record<string, number | string | null>;
  const asLvl = (v: unknown): Level | null => (typeof v === 'number' ? (v as Level) : null);
  const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);

  const loadOneItem = (key: KeyRow, originIdx: number): V1LoadedItem => {
    const kp = [key.provider, key.account_scope, key.provider_item_id] as const;
    const ledgerFacts: LedgerFact[] = [];
    const tierCopyFacts: TierCopyFact[] = [];
    const overrideFacts: OverrideFact[] = [];
    const secRows: SecretLocRow[] = [];
    const curDoms = new Set<V1TrustDomainName>();
    let [hasSecret, hasDeletion] = [false, false];
    for (const h of ledgers) {
      if (h.ledgerSql) {
        const r = h.db.get<SqlRow>(h.ledgerSql, ...kp);
        if (r && Number(r.cnt) > 0) {
          ledgerFacts.push({
            autoMetaClaim: asLvl(r.am),
            autoMetaOkClaim: asLvl(r.amk),
            autoContClaim: asLvl(r.ac),
            autoContOkClaim: asLvl(r.ack),
            ovMetaClaim: asLvl(r.om),
            ovMetaOkClaim: asLvl(r.omk),
            ovContClaim: asLvl(r.oc),
            ovContOkClaim: asLvl(r.ock),
            ruleMetaClaim: asLvl(r.rm),
            ruleMetaOkClaim: asLvl(r.rmk),
            ruleContClaim: asLvl(r.rc),
            ruleContOkClaim: asLvl(r.rck),
            targetMetaClaim: asLvl(r.tm),
            targetContClaim: asLvl(r.tc),
            storedDomainClaim: asLvl(r.sd),
            storedTrustClaim: asLvl(r.st),
            anyPending: r.pend === 1,
            anyRouted: r.rtd === 1,
            anyUnread: r.unr === 1,
            convKeys: uniqNonNull(asStr(r.ck1), asStr(r.ck2)),
          });
        }
      }
      if (h.copies) {
        const c = h.db.get<SqlRow>(COPY_AGG_SQL, ...kp);
        if (c && Number(c.cnt) > 0) {
          tierCopyFacts.push({
            curBodyClaim: asLvl(c.cb),
            oldBodyClaim: asLvl(c.ob),
            curMetaClaim: asLvl(c.cm),
            oldMetaClaim: asLvl(c.om),
            convKeys: uniqNonNull(asStr(c.ck1), asStr(c.ck2)),
          });
          if (c.dp === 1) curDoms.add('public_safe');
          if (c.di === 1) curDoms.add('internal');
          if (c.ds === 1) curDoms.add('secure_local');
        }
      }
      if (h.ov) {
        const o = h.db.get<SqlRow>(OV_AGG_SQL, ...kp);
        if (o && Number(o.cnt) > 0) {
          overrideFacts.push({
            maxClaim: asLvl(o.mc),
            maxKnownClaim: asLvl(o.mkc),
            hasUnreadable: o.bad === 1,
          });
        }
      }
      if (h.intents) {
        const f = h.db.get<{ s: number; d: number }>(INTENT_SQL, ...kp);
        if (f?.s === 1) hasSecret = true;
        if (f?.d === 1) hasDeletion = true;
      }
    }
    for (const h of secrets) {
      if (!h.has) continue;
      const f = h.db.get<SecAgg>(SECRET_SQL, ...kp);
      if (f && Number(f.cnt) > 0)
        secRows.push({
          ...key,
          conversation_key: f.ck ?? '',
          locator: f.loc ?? null,
          detected_at: f.det ?? '',
        });
    }
    const anyRouted = ledgerFacts.some((l) => l.anyRouted);
    const allCopies: StoreCopy[] = [];
    for (let si = originIdx; si < activeStores.length; si += 1) {
      const s = activeStores[si]!;
      const agg = s.db.get<{ cnt: number; mt: number | null; tb: number | null }>(
        ITEM_AGG_SQL,
        ...kp,
      );
      if (!agg || Number(agg.cnt) === 0) continue;
      const row = s.db.get<RawRow>(Number(agg.cnt) > 1 ? s.repChunkSql : s.repSql, ...kp);
      if (!row) continue;
      const conn =
        row.sync_run_id && s.hasSyncRuns
          ? (s.db.get<{ connector_id: string }>(CONN_SQL, row.sync_run_id)?.connector_id ?? null)
          : null;
      const stale = row.tombstoned !== 1 && anyRouted && curDoms.size > 0 && !curDoms.has(s.domain);
      const chunks = loadChunksForOneItem(s, row.item_pk);
      allCopies.push({
        domain: s.domain,
        row,
        maxTrustClaim: asLvl(agg.mt) ?? LEVEL_SECURE,
        anyTombstoned: agg.tb === 1,
        chunks,
        connectorId: conn,
        active: !stale,
      });
    }
    return {
      allCopies,
      ledgerFacts,
      tierCopyFacts,
      overrideFacts,
      intentFact: { hasSecret, hasDeletion },
      secRows,
      queryVerdicts,
      hasWindowVerdict,
    };
  };

  const activeStores = stores.filter((s) => s.hasItems);
  const scanSources = [
    ...activeStores.map((s) => ({ db: s.db, from: 'FROM items' })),
    ...secrets.filter((s) => s.has).map((s) => ({ db: s.db, from: 'FROM secret_locations' })),
  ];

  return {
    *streamItems(pageSize) {
      const limit = Math.max(1, Math.min(pageSize, V1_READ_PAGE_SIZE));
      for (let i = 0; i < scanSources.length; i += 1) {
        const src = scanSources[i]!;
        for (const rows of streamDistinctItemKeys(src.db, src.from, limit)) {
          for (const r of rows) {
            if (scanSources.slice(0, i).some((prev) => existsKeyRow(prev.db, prev.from, r)))
              continue;
            yield loadOneItem(r, i);
          }
        }
      }
    },
    close: () => {
      for (const db of allDbs) db.close();
    },
  };
}
