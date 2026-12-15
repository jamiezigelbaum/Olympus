import { LEVEL_SECURE, type Level } from '@olympus/memory-core';
import {
  V1_LEDGER_TIER_MAP,
  V1_MEDIA_JUDGMENT_MAP,
  V1_TRUST_DOMAIN_MAP,
  V1_TRUST_TIER_MAP,
  sqlLevelCaseExpr,
} from './v1-levels.ts';
import {
  canonicalV1ExternalId,
  isConversationScopedV1Provider,
  type IntentFact,
  type Keyed,
  type LedgerFact,
  type OverrideFact,
  type RawChunk,
  type RawRow,
  type SecretLocRow,
  type SnifferFact,
  type StoreCopy,
  type TierCopyFact,
  type WindowFact,
} from './v1-records.ts';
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
import {
  hasRows,
  hasWindowVerdictInSniffers,
  maxLvl,
  openSnifferHandles,
  queryPagedVerdicts,
  type ConvKeySource,
  type SnifferHandle,
} from './v1-verdicts.ts';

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

export interface V1LoadedItem {
  readonly allCopies: readonly StoreCopy[];
  readonly ledgerFacts: readonly LedgerFact[];
  readonly tierCopyFacts: readonly TierCopyFact[];
  readonly overrideFacts: readonly OverrideFact[];
  readonly intentFact: IntentFact;
  readonly secRows: readonly SecretLocRow[];
  readonly queryVerdicts: (
    primarySubj: string | null,
    curHashes: readonly string[],
  ) => {
    readonly snifferFacts: readonly SnifferFact[];
    readonly windowFacts: readonly WindowFact[];
  };
  readonly hasWindowVerdict: (subj: string, hash: string, idx: number) => boolean;
  readonly lookupParentExternalId: (
    provider: string,
    account: string,
    parentLocalId: string,
  ) => string | null;
}
export interface V1TierSetSession {
  streamItems(pageSize: number): Generator<V1LoadedItem, void, void>;
  close(): void;
}

type KeyRow = Pick<Keyed, 'provider' | 'account_scope' | 'provider_item_id'> & {
  readonly conv: string;
};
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

const DOMAINS: readonly V1TrustDomainName[] = ['public_safe', 'internal', 'secure_local'];
const CONV_INDEX_PAGE = 5_000; // number-ok: covering-index scan page size for composite-PK conversation map
const TRUST_EXPR = sqlLevelCaseExpr(V1_TRUST_TIER_MAP, 'trust_tier');
const ITEM_AGG_PREFIX =
  `SELECT COUNT(*) AS cnt, MAX(${TRUST_EXPR.claimSql}) AS mt, ` +
  'MAX(CASE WHEN tombstoned = 1 THEN 1 ELSE 0 END) AS tb FROM items WHERE ';
const INTENT_PREFIX =
  "SELECT COUNT(*) AS cnt, COALESCE(MAX(CASE WHEN kind = 'secret' THEN 1 ELSE 0 END), 0) AS s, " +
  "COALESCE(MAX(CASE WHEN kind = 'deletion' THEN 1 ELSE 0 END), 0) AS d FROM tier_write_intents WHERE ";
const SECRET_PREFIX =
  'SELECT COUNT(*) AS cnt, MIN(conversation_key) AS ck, MIN(locator) AS loc, MAX(detected_at) AS det FROM secret_locations WHERE ';
const CONN_SQL = 'SELECT connector_id FROM sync_runs WHERE sync_run_id = ? LIMIT 1';
const MEDIA_EXPR = sqlLevelCaseExpr(V1_MEDIA_JUDGMENT_MAP, 'mj.verdict');
const EXTRA_MEDIA_PREFIX =
  `SELECT MAX(CASE WHEN mj.media_sha256 IS NOT NULL THEN ${MEDIA_EXPR.claimSql} END) AS mm, ` +
  'MAX(CASE WHEN mj.media_sha256 IS NULL THEN 1 ELSE 0 END) AS unj ' +
  'FROM items JOIN chunks ON chunks.item_pk = items.item_pk ' +
  'LEFT JOIN media_judgments mj ON mj.media_sha256 = chunks.media_sha256 WHERE ';
const EXTRA_MEDIA_SUFFIX =
  " AND items.item_pk != ? AND chunks.media_sha256 IS NOT NULL AND chunks.media_sha256 != ''";
const COPY_DOM_EXPR = sqlLevelCaseExpr(V1_TRUST_DOMAIN_MAP, 'trust_domain');
const COPY_AGG_PREFIX =
  'SELECT COUNT(*) AS cnt, ' +
  `MAX(CASE WHEN COALESCE(copy_state, '') = 'current' AND COALESCE(layers, '') != 'metadata' THEN ${COPY_DOM_EXPR.claimSql} END) AS cb, ` +
  `MAX(CASE WHEN COALESCE(copy_state, '') != 'current' AND COALESCE(layers, '') != 'metadata' THEN ${COPY_DOM_EXPR.claimSql} END) AS ob, ` +
  `MAX(CASE WHEN COALESCE(copy_state, '') = 'current' AND layers = 'metadata' THEN ${COPY_DOM_EXPR.claimSql} END) AS cm, ` +
  `MAX(CASE WHEN COALESCE(copy_state, '') != 'current' AND layers = 'metadata' THEN ${COPY_DOM_EXPR.claimSql} END) AS om, ` +
  "MAX(CASE WHEN copy_state = 'current' AND layers IN ('content', 'both') AND trust_domain = 'public_safe' THEN 1 ELSE 0 END) AS dp, " +
  "MAX(CASE WHEN copy_state = 'current' AND layers IN ('content', 'both') AND trust_domain = 'internal' THEN 1 ELSE 0 END) AS di, " +
  "MAX(CASE WHEN copy_state = 'current' AND layers IN ('content', 'both') AND trust_domain = 'secure_local' THEN 1 ELSE 0 END) AS ds " +
  'FROM tier_copies WHERE ';
const OV_TIER_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, "json_extract(override_json, '$.tier')");
const OV_OBJ = "(json_valid(override_json) = 1 AND json_type(override_json) = 'object')";
const OV_IS_TIER = `(${OV_OBJ} AND json_extract(override_json, '$.kind') = 'tier' AND json_type(override_json, '$.tier') = 'text')`;
const OV_IS_NOT_SECRET = `(${OV_OBJ} AND json_extract(override_json, '$.kind') = 'not_secret')`;
const OV_AGG_PREFIX =
  'SELECT COUNT(*) AS cnt, ' +
  `MAX(CASE WHEN ${OV_IS_TIER} THEN ${OV_TIER_EXPR.claimSql} END) AS mc, ` +
  `MAX(CASE WHEN ${OV_IS_TIER} AND ${OV_TIER_EXPR.knownSql} = 1 THEN ${OV_TIER_EXPR.claimSql} END) AS mkc, ` +
  `MAX(CASE WHEN NOT ${OV_IS_TIER} AND NOT ${OV_IS_NOT_SECRET} THEN 1 ELSE 0 END) AS bad ` +
  'FROM tier_overrides WHERE ';
const LEDGER_META_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, 'metadata_tier');
const LEDGER_CONT_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, 'content_tier');
const LEDGER_TMETA_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, 'target_metadata_tier');
const LEDGER_TCONT_EXPR = sqlLevelCaseExpr(V1_LEDGER_TIER_MAP, 'target_content_tier');
const LEDGER_SDOM_EXPR = sqlLevelCaseExpr(V1_TRUST_DOMAIN_MAP, 'stored_trust_domain');
const LEDGER_STRUST_EXPR = sqlLevelCaseExpr(V1_TRUST_TIER_MAP, 'stored_trust_tier');
const REASONS_ARR =
  "CASE WHEN reasons_json = '[]' THEN '[]' " +
  "WHEN json_valid(reasons_json) = 1 AND json_type(reasons_json) = 'array' THEN json(reasons_json) " +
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

type ConvIndex = Map<string, string | string[]>;

function itemMapKey(
  provider: string,
  accountScope: string,
  providerItemId: string,
  conv?: string,
): string {
  return isConversationScopedV1Provider(provider)
    ? `${provider}\0${accountScope}\0${conv ?? ''}\0${providerItemId}`
    : `${provider}\0${accountScope}\0${providerItemId}`;
}

function getConvsFromIndex(map: ConvIndex, key: string): readonly string[] | null {
  const v = map.get(key);
  if (v === undefined) return null;
  return typeof v === 'string' ? [v] : v;
}

/**
 * Single covering-index scan of (provider, account_scope, <convCol>, provider_item_id)
 * for one v1 table so per-item lookups hit the 4-column composite PK/UNIQUE index in O(log N)
 * instead of scanning every row of the table per item (O(N^2)).
 */
function buildConvIndex(db: V1ReadOnlyDb, table: string, convCol: string): ConvIndex | null {
  if (!columnExists(db, table, convCol)) return null;
  const map: ConvIndex = new Map();
  const cols = `provider AS p, account_scope AS a, ${convCol} AS c, provider_item_id AS id`;
  const ord = `ORDER BY provider, account_scope, ${convCol}, provider_item_id LIMIT ?`;
  const firstSql = `SELECT DISTINCT ${cols} FROM ${table} ${ord}`;
  const nextSql = `SELECT DISTINCT ${cols} FROM ${table} WHERE (provider, account_scope, ${convCol}, provider_item_id) > (?, ?, ?, ?) ${ord}`;
  let last: { p: string; a: string; c: string; id: string } | null = null;
  for (;;) {
    const rows: { p: string; a: string; c: string | null; id: string }[] =
      last === null
        ? db.all<{ p: string; a: string; c: string | null; id: string }>(firstSql, CONV_INDEX_PAGE)
        : db.all<{ p: string; a: string; c: string | null; id: string }>(
            nextSql,
            last.p,
            last.a,
            last.c,
            last.id,
            CONV_INDEX_PAGE,
          );
    if (rows.length === 0) break;
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]!;
      const c = r.c ?? '';
      const key = itemMapKey(r.p, r.a, r.id);
      const prev = map.get(key);
      if (prev === undefined) map.set(key, c);
      else if (typeof prev === 'string') {
        if (prev !== c) map.set(key, [prev, c]);
      } else if (!prev.includes(c)) prev.push(c);
    }
    const tail = rows[rows.length - 1]!;
    last = { p: tail.p, a: tail.a, c: tail.c ?? '', id: tail.id };
    if (rows.length < CONV_INDEX_PAGE) break;
  }
  return map;
}

function buildKeyClause(
  convCol: string | null,
  convs: readonly string[] | null,
  kp: readonly [string, string, string],
  qual = '',
): { readonly sql: string; readonly params: readonly unknown[] } {
  const p = qual ? `${qual}.` : '';
  const convRef =
    convCol && qual
      ? convCol.includes('(')
        ? convCol.replace(/\bprovider_conversation_id\b/g, `${qual}.provider_conversation_id`)
        : `${p}${convCol}`
      : convCol;
  if (!convRef || !convs || convs.length === 0 || convs.length > V1_READ_PAGE_SIZE) {
    return {
      sql: `${p}provider = ? AND ${p}account_scope = ? AND ${p}provider_item_id = ?`,
      params: kp,
    };
  }
  if (convs.length === 1) {
    return {
      sql: `${p}provider = ? AND ${p}account_scope = ? AND ${convRef} = ? AND ${p}provider_item_id = ?`,
      params: [kp[0], kp[1], convs[0]!, kp[2]],
    };
  }
  const phs = Array(convs.length).fill('?').join(',');
  return {
    sql: `${p}provider = ? AND ${p}account_scope = ? AND ${convRef} IN (${phs}) AND ${p}provider_item_id = ?`,
    params: [kp[0], kp[1], ...convs, kp[2]],
  };
}

function* streamRowidItemKeys(
  db: V1ReadOnlyDb,
  from: string,
  convExpr: string,
  limit: number,
  whereSql = '',
): Generator<(KeyRow & { _rowid: number })[], void, void> {
  const cols = `rowid AS _rowid, provider, account_scope, COALESCE(${convExpr}, '') AS conv, provider_item_id`;
  const firstSql = `SELECT ${cols} ${from}${whereSql ? ` WHERE ${whereSql}` : ''} ORDER BY rowid ASC LIMIT ?`;
  const nextSql = `SELECT ${cols} ${from} WHERE ${whereSql ? `${whereSql} AND ` : ''}rowid > ? ORDER BY rowid ASC LIMIT ?`;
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

const LEDGER_PAIRS = [
  [LEDGER_AUTO, LEDGER_META_EXPR, 'am', 'autoMetaClaim', 'autoMetaOkClaim'],
  [LEDGER_AUTO, LEDGER_CONT_EXPR, 'ac', 'autoContClaim', 'autoContOkClaim'],
  [LEDGER_OV, LEDGER_META_EXPR, 'om', 'ovMetaClaim', 'ovMetaOkClaim'],
  [LEDGER_OV, LEDGER_CONT_EXPR, 'oc', 'ovContClaim', 'ovContOkClaim'],
  [LEDGER_RULE, LEDGER_META_EXPR, 'rm', 'ruleMetaClaim', 'ruleMetaOkClaim'],
  [LEDGER_RULE, LEDGER_CONT_EXPR, 'rc', 'ruleContClaim', 'ruleContOkClaim'],
] as const;
const LEDGER_OPTS = [
  ['target_metadata_tier', LEDGER_TMETA_EXPR, 'tm', 'targetMetaClaim'],
  ['target_content_tier', LEDGER_TCONT_EXPR, 'tc', 'targetContClaim'],
  ['stored_trust_domain', LEDGER_SDOM_EXPR, 'sd', 'storedDomainClaim'],
  ['stored_trust_tier', LEDGER_STRUST_EXPR, 'st', 'storedTrustClaim'],
] as const;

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
    ...LEDGER_PAIRS.map(([cond, expr, alias]) => ldgPair(cond, expr, alias)),
    ...LEDGER_OPTS.map(([col, expr, alias]) => optClaim(col, expr, alias)),
    `MAX(CASE WHEN ${LEDGER_PENDING} THEN 1 ELSE 0 END) AS pend`,
    'MAX(CASE WHEN routed = 1 THEN 1 ELSE 0 END) AS rtd',
    `${hasCol('content_read') ? 'MAX(CASE WHEN content_read = 0 THEN 1 ELSE 0 END)' : '0'} AS unr FROM tier_items WHERE `,
  ].join(', ');
}

function openStoreHandle(
  domain: V1TrustDomainName,
  dbPath: string,
  ctx: V1ReadContext,
  canCarry: boolean,
  skipConvIndex = false,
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
  const hasNormConv = hasItems && columnExists(db, 'items', 'normalized_conversation');
  const convCol = hasNormConv
    ? 'normalized_conversation'
    : "COALESCE(provider_conversation_id, '')";
  const conv = hasNormConv
    ? 'items.normalized_conversation'
    : "COALESCE(items.provider_conversation_id, '')";
  const convIndex =
    hasNormConv && !skipConvIndex ? buildConvIndex(db, 'items', 'normalized_conversation') : null;
  const itemCols = hasItems
    ? `items.item_pk, ${opt('family')}, items.provider, items.account_scope, ${conv} AS conv, items.provider_item_id, items.title, items.locator_uri, ` +
      `items.mime_type, items.authored_at, items.fetched_at, items.indexed_at, ${opt('content_hash')}, items.trust_tier, items.tombstoned, ${opt('sync_run_id')}, ` +
      `${opt('sender_id')}, ${opt('sender_label')}, ${opt('sender_is_owner')}, ` +
      `${opt('source_scope_folder_keys_json', 'folder_keys_json')}, ${opt('classification_labels_json', 'labels_json')}, ` +
      `${opt('bytes_available')}, ${opt('size_bytes')}, ${opt('source_version')}, ${opt('parent_local_item_id')}, ${opt('deferred_locator')}`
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
  const repPrefix = hasItems ? `SELECT ${itemCols} FROM items WHERE ` : '';
  const repSuffix = ' ORDER BY items.rowid ASC LIMIT 1';
  const repChunkPrefix =
    hasItems && hasChunks
      ? `SELECT ${itemCols} FROM items LEFT JOIN chunks ON chunks.item_pk = items.item_pk WHERE `
      : repPrefix;
  const repChunkSuffix =
    hasItems && hasChunks
      ? ' ORDER BY (CASE WHEN chunks.chunk_pk IS NOT NULL THEN 0 ELSE 1 END) ASC, items.rowid ASC LIMIT 1'
      : repSuffix;
  return {
    domain,
    db,
    convCol,
    convIndexCol: hasNormConv ? 'normalized_conversation' : null,
    convIndex,
    hasItems,
    hasChildren:
      hasItems &&
      columnExists(db, 'items', 'parent_local_item_id') &&
      hasRows(db, 'items', 'parent_local_item_id IS NOT NULL'),
    hasSyncRuns: hasItems && tableExists(db, 'sync_runs'),
    hasChunks,
    hasMedia: hasChunks && hasRows(db, 'media_judgments'),
    hasMediaTable:
      hasMediaCols &&
      hasRows(db, 'chunks', "media_sha256 IS NOT NULL AND media_sha256 != ''") &&
      tableExists(db, 'media_judgments'),
    hasEmb: hasChunks && canCarry && hasRows(db, 'chunk_embeddings'),
    repPrefix,
    repSuffix,
    repChunkPrefix,
    repChunkSuffix,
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
  const convScopedSet = isConversationScopedV1Provider(set.spec.v1Provider);
  const stores: OpenStore[] = [];
  let ledgers: {
    db: V1ReadOnlyDb;
    ledgerSqlPrefix: string | null;
    ledgerHasConv: boolean;
    ledgerIdx: ConvIndex | null;
    copies: boolean;
    copiesHasConv: boolean;
    copiesIdx: ConvIndex | null;
    ov: boolean;
    ovHasConv: boolean;
    ovIdx: ConvIndex | null;
    intents: boolean;
    intentsHasConv: boolean;
    intentsIdx: ConvIndex | null;
  }[] = [];
  let sniffers: SnifferHandle[] = [];
  let secrets: { db: V1ReadOnlyDb; has: boolean; hasConv: boolean; idx: ConvIndex | null }[] = [];

  try {
    for (const d of DOMAINS) {
      if (!set.stores[d]) continue;
      const h = openStoreHandle(d, set.stores[d]!, ctx, canCarry, convScopedSet);
      allDbs.push(h.db);
      stores.push(h);
    }
    ledgers = set.ledgerPaths.map((p) => {
      const db = openDb(p);
      const hasTi = hasRows(db, 'tier_items');
      const hasTc = hasRows(db, 'tier_copies');
      const hasOv = hasRows(db, 'tier_overrides');
      const hasIn = hasRows(db, 'tier_write_intents');
      const ledgerHasConv = hasTi && columnExists(db, 'tier_items', 'conversation_key');
      const copiesHasConv = hasTc && columnExists(db, 'tier_copies', 'conversation_key');
      const ovHasConv = hasOv && columnExists(db, 'tier_overrides', 'conversation_key');
      const intentsHasConv = hasIn && columnExists(db, 'tier_write_intents', 'conversation_key');
      return {
        db,
        ledgerSqlPrefix: hasTi ? buildLedgerAggSql(db) : null,
        ledgerHasConv,
        ledgerIdx:
          hasTi && !convScopedSet ? buildConvIndex(db, 'tier_items', 'conversation_key') : null,
        copies: hasTc,
        copiesHasConv,
        copiesIdx:
          hasTc && !convScopedSet ? buildConvIndex(db, 'tier_copies', 'conversation_key') : null,
        ov: hasOv,
        ovHasConv,
        ovIdx:
          hasOv && !convScopedSet ? buildConvIndex(db, 'tier_overrides', 'conversation_key') : null,
        intents: hasIn,
        intentsHasConv,
        intentsIdx:
          hasIn && !convScopedSet
            ? buildConvIndex(db, 'tier_write_intents', 'conversation_key')
            : null,
      };
    });
    sniffers = openSnifferHandles(set.snifferPaths, openDb);
    secrets = set.secretLocationsPaths.map((p) => {
      const db = openDb(p);
      const has = hasRows(db, 'secret_locations');
      const hasConv = has && columnExists(db, 'secret_locations', 'conversation_key');
      return {
        db,
        has,
        hasConv,
        idx:
          has && !convScopedSet ? buildConvIndex(db, 'secret_locations', 'conversation_key') : null,
      };
    });
  } catch (err) {
    for (const db of allDbs) db.close();
    throw err;
  }

  const hasWindowVerdict = (subj: string, hash: string, idx: number) =>
    hasWindowVerdictInSniffers(sniffers, subj, hash, idx);
  const lookupParentExternalId = (provider: string, account: string, parentLocalId: string) => {
    for (const s of activeStores) {
      const hit = s.db.get<{ provider_item_id: string; conv: string | null }>(
        `SELECT provider_item_id, ${s.convCol} AS conv FROM items WHERE local_item_id = ? AND +provider = ? AND +account_scope = ? LIMIT 1`,
        parentLocalId,
        provider,
        account,
      );
      if (hit?.provider_item_id) {
        return canonicalV1ExternalId(provider, hit.conv ?? '', hit.provider_item_id);
      }
    }
    return null;
  };
  const hasActiveSniffers = sniffers.some((h) => h.sniff !== null || h.win !== null);

  type SecAgg = { cnt: number; ck: string | null; loc: string | null; det: string | null };
  type SqlRow = Record<string, number | string | null>;
  const asLvl = (v: unknown): Level | null => (typeof v === 'number' ? (v as Level) : null);

  const loadOneItem = (key: KeyRow, originIdx: number): V1LoadedItem => {
    const convScoped = isConversationScopedV1Provider(key.provider);
    const kp = [key.provider, key.account_scope, key.provider_item_id] as const;
    const mk = itemMapKey(key.provider, key.account_scope, key.provider_item_id, key.conv);
    const ledgerFacts: LedgerFact[] = [];
    const tierCopyFacts: TierCopyFact[] = [];
    const overrideFacts: OverrideFact[] = [];
    const secRows: SecretLocRow[] = [];
    const convSources: ConvKeySource[] = [];
    const precomputedConvs = hasActiveSniffers
      ? new Set<string>(convScoped ? [key.conv] : [])
      : null;
    const addConv = (db: V1ReadOnlyDb, from: string, col = 'conversation_key') => {
      if (hasActiveSniffers && !convScoped) convSources.push({ db, from, col });
    };
    const recordConvs = (convs: readonly string[]) => {
      if (precomputedConvs && !convScoped) for (const c of convs) precomputedConvs.add(c);
    };
    const resolveSidecarConvs = (
      idx: ConvIndex | null,
      hasConvCol: boolean,
    ): {
      readonly skip: boolean;
      readonly col: string | null;
      readonly convs: readonly string[] | null;
    } => {
      if (convScoped) {
        return {
          skip: false,
          col: hasConvCol ? 'conversation_key' : null,
          convs: hasConvCol ? [key.conv] : null,
        };
      }
      const convs = idx ? getConvsFromIndex(idx, mk) : null;
      return {
        skip: Boolean(idx && convs === null),
        col: idx ? 'conversation_key' : null,
        convs,
      };
    };
    const curDoms = new Set<V1TrustDomainName>();
    let [hasSecret, hasDeletion] = [false, false];
    for (const h of ledgers) {
      if (h.ledgerSqlPrefix) {
        const sc = resolveSidecarConvs(h.ledgerIdx, h.ledgerHasConv);
        if (!sc.skip) {
          const cl = buildKeyClause(sc.col, sc.convs, kp);
          const r = h.db.get<SqlRow>(`${h.ledgerSqlPrefix}${cl.sql}`, ...cl.params);
          if (r && Number(r.cnt) > 0) {
            if (sc.convs) recordConvs(sc.convs);
            else addConv(h.db, 'FROM tier_items');
            const fact: Record<string, Level | boolean | null> = {
              anyPending: r.pend === 1,
              anyRouted: r.rtd === 1,
              anyUnread: r.unr === 1,
            };
            for (const [, , a, k, ok] of LEDGER_PAIRS)
              [fact[k], fact[ok]] = [asLvl(r[a]), asLvl(r[`${a}k`])];
            for (const [, , a, k] of LEDGER_OPTS) fact[k] = asLvl(r[a]);
            ledgerFacts.push(fact as unknown as LedgerFact);
          }
        }
      }
      if (h.copies) {
        const sc = resolveSidecarConvs(h.copiesIdx, h.copiesHasConv);
        if (!sc.skip) {
          const cl = buildKeyClause(sc.col, sc.convs, kp);
          const c = h.db.get<SqlRow>(`${COPY_AGG_PREFIX}${cl.sql}`, ...cl.params);
          if (c && Number(c.cnt) > 0) {
            if (sc.convs) recordConvs(sc.convs);
            else addConv(h.db, 'FROM tier_copies');
            tierCopyFacts.push({
              curBodyClaim: asLvl(c.cb),
              oldBodyClaim: asLvl(c.ob),
              curMetaClaim: asLvl(c.cm),
              oldMetaClaim: asLvl(c.om),
            });
            if (c.dp === 1) curDoms.add('public_safe');
            if (c.di === 1) curDoms.add('internal');
            if (c.ds === 1) curDoms.add('secure_local');
          }
        }
      }
      if (h.ov) {
        const sc = resolveSidecarConvs(h.ovIdx, h.ovHasConv);
        if (!sc.skip) {
          const cl = buildKeyClause(sc.col, sc.convs, kp);
          const o = h.db.get<SqlRow>(`${OV_AGG_PREFIX}${cl.sql}`, ...cl.params);
          if (o && Number(o.cnt) > 0) {
            if (sc.convs) recordConvs(sc.convs);
            else addConv(h.db, 'FROM tier_overrides');
            overrideFacts.push({
              maxClaim: asLvl(o.mc),
              maxKnownClaim: asLvl(o.mkc),
              hasUnreadable: o.bad === 1,
            });
          }
        }
      }
      if (h.intents) {
        const sc = resolveSidecarConvs(h.intentsIdx, h.intentsHasConv);
        if (!sc.skip) {
          const cl = buildKeyClause(sc.col, sc.convs, kp);
          const f = h.db.get<{ cnt: number; s: number; d: number }>(
            `${INTENT_PREFIX}${cl.sql}`,
            ...cl.params,
          );
          if (f && Number(f.cnt) > 0) {
            if (sc.convs) recordConvs(sc.convs);
            else addConv(h.db, 'FROM tier_write_intents');
          }
          if (f?.s === 1) hasSecret = true;
          if (f?.d === 1) hasDeletion = true;
        }
      }
    }
    for (const h of secrets) {
      if (!h.has) continue;
      const sc = resolveSidecarConvs(h.idx, h.hasConv);
      if (sc.skip) continue;
      const cl = buildKeyClause(sc.col, sc.convs, kp);
      const f = h.db.get<SecAgg>(`${SECRET_PREFIX}${cl.sql}`, ...cl.params);
      if (f && Number(f.cnt) > 0) {
        if (sc.convs) recordConvs(sc.convs);
        else addConv(h.db, 'FROM secret_locations');
        secRows.push({
          ...key,
          conversation_key: f.ck ?? key.conv,
          locator: f.loc ?? null,
          detected_at: f.det ?? '',
        });
      }
    }
    const anyRouted = ledgerFacts.some((l) => l.anyRouted);
    const allCopies: StoreCopy[] = [];
    for (let si = originIdx; si < activeStores.length; si += 1) {
      const s = activeStores[si]!;
      let convs: readonly string[] | null;
      let storeConvCol: string | null;
      if (convScoped) {
        convs = [key.conv];
        storeConvCol = s.convIndexCol ?? s.convCol;
      } else {
        convs = s.convIndex ? getConvsFromIndex(s.convIndex, mk) : null;
        if (s.convIndex && convs === null) continue;
        storeConvCol = s.convIndexCol;
      }
      const clUnqual = buildKeyClause(storeConvCol, convs, kp);
      const agg = s.db.get<{ cnt: number; mt: number | null; tb: number | null }>(
        `${ITEM_AGG_PREFIX}${clUnqual.sql}`,
        ...clUnqual.params,
      );
      if (!agg || Number(agg.cnt) === 0) continue;
      const multi = Number(agg.cnt) > 1;
      if (multi) {
        if (convs) recordConvs(convs);
        else addConv(s.db, 'FROM items', s.convCol);
      }
      const clQual = buildKeyClause(storeConvCol, convs, kp, 'items');
      const row = s.db.get<RawRow>(
        multi
          ? `${s.repChunkPrefix}${clQual.sql}${s.repChunkSuffix}`
          : `${s.repPrefix}${clUnqual.sql}${s.repSuffix}`,
        ...(multi ? clQual.params : clUnqual.params),
      );
      if (!row) continue;
      const conn =
        row.sync_run_id && s.hasSyncRuns
          ? (s.db.get<{ connector_id: string }>(CONN_SQL, row.sync_run_id)?.connector_id ?? null)
          : null;
      const stale = anyRouted && curDoms.size > 0 && !curDoms.has(s.domain);
      const chunks = loadChunksForOneItem(s, row.item_pk);
      const em =
        multi && s.hasMediaTable
          ? s.db.get<{ mm: number | null; unj: number | null }>(
              `${EXTRA_MEDIA_PREFIX}${clQual.sql}${EXTRA_MEDIA_SUFFIX}`,
              ...clQual.params,
              row.item_pk,
            )
          : null;
      allCopies.push({
        domain: s.domain,
        row,
        maxTrustClaim: asLvl(agg.mt) ?? LEVEL_SECURE,
        anyTombstoned: agg.tb === 1,
        chunks,
        extraMediaClaim: maxLvl(asLvl(em?.mm), em?.unj === 1 ? LEVEL_SECURE : null),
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
      queryVerdicts: (pSubj, hashes) =>
        queryPagedVerdicts(
          sniffers,
          kp,
          allCopies,
          convSources,
          pSubj,
          hashes,
          precomputedConvs ?? undefined,
        ),
      hasWindowVerdict,
      lookupParentExternalId,
    };
  };

  const activeStores = stores.filter((s) => s.hasItems);
  const scanSources = [
    ...activeStores.map((s) => ({
      db: s.db,
      from: 'FROM items',
      convExpr: s.convCol,
      hasChildren: s.hasChildren,
    })),
    ...secrets
      .filter((s) => s.has)
      .map((s) => ({
        db: s.db,
        from: 'FROM secret_locations',
        convExpr: s.hasConv ? 'conversation_key' : "''",
        hasChildren: false,
      })),
  ];
  const anyChildren = activeStores.some((s) => s.hasChildren);

  return {
    *streamItems(pageSize) {
      const limit = Math.max(1, Math.min(pageSize, V1_READ_PAGE_SIZE));
      const seenKeys = new Set<string>();
      // Pass 1: yield all top-level items (parents) across every store & secret_locations
      // before any child/attachment so cross-store and cross-batch parents exist first.
      for (let i = 0; i < scanSources.length; i += 1) {
        const src = scanSources[i]!;
        const where = anyChildren && src.hasChildren ? 'parent_local_item_id IS NULL' : '';
        for (const rows of streamRowidItemKeys(src.db, src.from, src.convExpr, limit, where)) {
          for (const r of rows) {
            const k = itemMapKey(r.provider, r.account_scope, r.provider_item_id, r.conv);
            if (seenKeys.has(k)) continue;
            seenKeys.add(k);
            yield loadOneItem(r, i);
          }
        }
      }
      if (!anyChildren) return;
      // Pass 2: yield child/attachment items after all parents have been emitted.
      for (let i = 0; i < activeStores.length; i += 1) {
        const s = activeStores[i]!;
        if (!s.hasChildren) continue;
        for (const rows of streamRowidItemKeys(
          s.db,
          'FROM items',
          s.convCol,
          limit,
          'parent_local_item_id IS NOT NULL',
        )) {
          for (const r of rows) {
            const k = itemMapKey(r.provider, r.account_scope, r.provider_item_id, r.conv);
            if (seenKeys.has(k)) continue;
            seenKeys.add(k);
            yield loadOneItem(r, 0);
          }
        }
      }
    },
    close: () => {
      for (const db of allDbs) db.close();
    },
  };
}
