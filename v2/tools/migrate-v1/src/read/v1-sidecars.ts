// Streaming one-item-at-a-time SQLite loader for a v1 tier set (strictly read-only, Rule 8).
// Wall 1: collects every level fact across every store and sidecar with zero filtering on level.
// Wall 2: every side table joins through buildV1JoinKey(account, source, providerItemId, copy?).
// Rule 8: page buffer holds item rows' own columns only; per-item chunks, vectors, media and
//         single-row SQL level facts are loaded at the item's turn and let go after batching.

import { createHash } from 'node:crypto';
import type { Level } from '@olympus/memory-core';
import { sqlLevelCaseExpr, V1_SNIFFER_VERDICT_MAP, V1_WINDOW_VERDICT_MAP } from './v1-levels.ts';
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
  embedding_dim: number | null;
}
export interface LedgerRow extends Keyed {
  metadata_tier: string | null;
  content_tier: string | null;
  target_metadata_tier: string | null;
  target_content_tier: string | null;
  stored_trust_domain: string | null;
  stored_trust_tier: string | null;
  decided_by: string;
  reasons_json: string;
  content_read: number | null;
  metadata_pending: number;
  content_pending: number;
  routed: number;
}
export interface TierCopyRow extends Keyed {
  trust_domain: V1TrustDomainName;
  layers: string;
  copy_state: string;
}
export type OverrideEntry = { readonly tierRaw: string | null; readonly unreadable: boolean };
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
  readonly chunks: readonly RawChunk[];
  readonly connectorId: string | null;
  readonly active: boolean;
}
export interface V1LoadedItem {
  readonly allCopies: readonly StoreCopy[];
  readonly ledgerRows: readonly LedgerRow[];
  readonly tierCopyRows: readonly TierCopyRow[];
  readonly overrideEntries: readonly OverrideEntry[];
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
type ChunkRow = Omit<
  RawChunk,
  'media_verdicts' | 'embedding' | 'embedding_model' | 'embedding_dim'
> & {
  chunk_pk: number;
  item_pk: number;
  embedding_input_hash: string | null;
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
const FULL_KEYS = 'provider, account_scope, conversation_key, provider_item_id';
const ITEM_W = 'provider = ? AND account_scope = ? AND provider_item_id = ?';
const INTENT_SQL =
  "SELECT COALESCE(MAX(CASE WHEN kind = 'secret' THEN 1 ELSE 0 END), 0) AS s, " +
  `COALESCE(MAX(CASE WHEN kind = 'deletion' THEN 1 ELSE 0 END), 0) AS d FROM tier_write_intents WHERE ${ITEM_W}`;
const SECRET_SQL = `SELECT COUNT(*) AS cnt, MIN(conversation_key) AS ck, MIN(locator) AS loc, MAX(detected_at) AS det FROM secret_locations WHERE ${ITEM_W}`;
const WIN_SQL =
  'SELECT 1 FROM chunk_window_verdicts WHERE subject_key = ? AND content_hash = ? AND window_index = ? LIMIT 1';
const CONN_SQL = 'SELECT connector_id FROM sync_runs WHERE sync_run_id = ? LIMIT 1';
const COPY_COLS = `${FULL_KEYS}, trust_domain, layers, copy_state`;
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
const hasDupKeys = (db: V1ReadOnlyDb, from: string) =>
  Boolean(
    db.get(
      `SELECT 1 ${from} GROUP BY provider, account_scope, provider_item_id HAVING COUNT(*) > 1 LIMIT 1`,
    ),
  );
const maxLvl = (a: Level | null, b: number | null | undefined): Level | null =>
  b == null ? a : a === null || b > a ? (b as Level) : a;
const ph = (n: number) => Array(n).fill('?').join(',');

function allRows<T>(
  db: V1ReadOnlyDb,
  from: string,
  cols: string,
  w: string,
  p: readonly unknown[],
): T[] {
  const out: T[] = [];
  for (const page of streamRowidPages<T>(db, from, cols, w, p)) out.push(...page);
  return out;
}
export const v1SubjectKey = (p: string, a: string, c: string, id: string): string =>
  createHash('sha256')
    .update(JSON.stringify([p, a, c, id]))
    .digest('hex');

function parseOverride(raw: string): OverrideEntry | null {
  try {
    const p = JSON.parse(raw) as { kind?: string; tier?: string };
    if (p.kind === 'tier' && typeof p.tier === 'string')
      return { tierRaw: p.tier, unreadable: false };
    return p.kind === 'not_secret' ? null : { tierRaw: null, unreadable: true };
  } catch {
    return { tierRaw: null, unreadable: true };
  }
}

function openStoreHandle(
  domain: V1TrustDomainName,
  dbPath: string,
  ctx: V1ReadContext,
  canCarry: boolean,
  compat: ReadonlySet<string> | undefined,
) {
  const db = openV1ReadOnly(dbPath, ctx);
  const hasItems = hasRows(db, 'items');
  const embedMeta = new Map<string, number>();
  if (hasItems && canCarry && compat && tableExists(db, 'embedding_models')) {
    const pages = streamRowidPages<{ model_id: string; dimension: number }>(
      db,
      'FROM embedding_models',
      'model_id, dimension',
      "embedding_backend = 'local'",
    );
    for (const p of pages)
      for (const em of p) if (compat.has(em.model_id)) embedMeta.set(em.model_id, em.dimension);
  }
  const opt = (c: string, a = c) =>
    columnExists(db, 'items', c) ? `${c} AS ${a}` : `NULL AS ${a}`;
  const conv =
    hasItems && columnExists(db, 'items', 'normalized_conversation')
      ? 'normalized_conversation'
      : "COALESCE(provider_conversation_id, '')";
  const itemCols = hasItems
    ? `item_pk, ${opt('family')}, provider, account_scope, ${conv} AS conv, provider_item_id, title, locator_uri, ` +
      `mime_type, authored_at, fetched_at, indexed_at, ${opt('content_hash')}, trust_tier, tombstoned, ${opt('sync_run_id')}, ` +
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
  return {
    domain,
    db,
    hasItems,
    hasSyncRuns: hasItems && tableExists(db, 'sync_runs'),
    hasChunks,
    hasMedia: hasChunks && hasRows(db, 'media_judgments'),
    hasEmb: hasChunks && canCarry && embedMeta.size > 0 && hasRows(db, 'chunk_embeddings'),
    itemCols,
    chunkCols,
    embedMeta,
  };
}

type EmbHit = { vec: Uint8Array; model: string; dim: number; hash: string; pk: number };

/** Loads chunks, compatible vectors (strict embedding_input_hash match), and media for ONE item. */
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
      const pks = page.map((c) => c.chunk_pk);
      const cols = 'chunk_pk, item_pk, model_id, content_hash, embedding';
      forEachInRow<EmbRow, number>(s.db, 'FROM chunk_embeddings', 'chunk_pk', cols, pks, (ce) => {
        const dim = s.embedMeta.get(ce.model_id);
        if (dim === undefined || ce.embedding?.byteLength !== dim * Float32Array.BYTES_PER_ELEMENT)
          return;
        const { buffer, byteOffset, byteLength } = ce.embedding;
        const vec = new Uint8Array(buffer, byteOffset, byteLength);
        embMap.set(ce.chunk_pk, {
          vec,
          model: ce.model_id,
          dim,
          hash: ce.content_hash,
          pk: ce.item_pk,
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
      const e = embMap.get(c.chunk_pk);
      // v1 joins strictly on content_hash = embedding_input_hash; null input hash never matches.
      const match =
        e &&
        e.pk === c.item_pk &&
        c.embedding_input_hash !== null &&
        e.hash === c.embedding_input_hash;
      const ok = match ? e : null;
      chunks.push({
        chunk_index: c.chunk_index,
        bounded_text: c.bounded_text,
        content_hash: c.content_hash,
        media_path: c.media_path,
        media_sha256: c.media_sha256,
        media_verdicts: c.media_sha256 ? (mediaMap.get(c.media_sha256) ?? []) : [],
        embedding: ok?.vec ?? null,
        embedding_model: ok?.model ?? null,
        embedding_dim: ok?.dim ?? null,
      });
    }
  }
  return chunks;
}

function existsKeyRow(db: V1ReadOnlyDb, from: string, r: KeyRow, maxRow?: number): boolean {
  if (maxRow !== undefined && maxRow < 1) return false;
  const sql = `SELECT 1 ${from} WHERE ${ITEM_W}${maxRow !== undefined ? ' AND rowid <= ?' : ''} LIMIT 1`;
  const args =
    maxRow !== undefined
      ? [r.provider, r.account_scope, r.provider_item_id, maxRow]
      : [r.provider, r.account_scope, r.provider_item_id];
  return Boolean(db.get(sql, ...args));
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
  compat: ReadonlySet<string> | undefined,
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
    cols: string | null;
    copies: boolean;
    ov: boolean;
    intents: boolean;
  }[] = [];
  let sniffers: { db: V1ReadOnlyDb; sniff: VerdictSpec | null; win: VerdictSpec | null }[] = [];
  let secrets: { db: V1ReadOnlyDb; has: boolean }[] = [];

  try {
    for (const d of DOMAINS) {
      if (!set.stores[d]) continue;
      const h = openStoreHandle(d, set.stores[d]!, ctx, canCarry, compat);
      allDbs.push(h.db);
      stores.push(h);
    }
    ledgers = set.ledgerPaths.map((p) => {
      const db = openDb(p);
      const opt = (c: string) => (columnExists(db, 'tier_items', c) ? c : `NULL AS ${c}`);
      const cols = hasRows(db, 'tier_items')
        ? `${FULL_KEYS}, metadata_tier, content_tier, ${opt('target_metadata_tier')}, ${opt('target_content_tier')}, ` +
          `${opt('stored_trust_domain')}, ${opt('stored_trust_tier')}, decided_by, reasons_json, ${opt('content_read')}, metadata_pending, content_pending, routed`
        : null;
      return {
        db,
        cols,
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
  const loadOneItem = (
    key: KeyRow,
    originIdx: number,
    originRow: (RawRow & { _rowid: number }) | null,
    originDups: boolean,
  ): V1LoadedItem => {
    const kp = [key.provider, key.account_scope, key.provider_item_id] as const;
    const ledgerRows: LedgerRow[] = [];
    const tierCopyRows: TierCopyRow[] = [];
    const overrideEntries: OverrideEntry[] = [];
    const secRows: SecretLocRow[] = [];
    const curDoms = new Set<V1TrustDomainName>();
    let [hasSecret, hasDeletion] = [false, false];
    for (const h of ledgers) {
      if (h.cols)
        ledgerRows.push(...allRows<LedgerRow>(h.db, 'FROM tier_items', h.cols, ITEM_W, kp));
      if (h.copies) {
        for (const c of allRows<TierCopyRow>(h.db, 'FROM tier_copies', COPY_COLS, ITEM_W, kp)) {
          tierCopyRows.push(c);
          if (c.copy_state === 'current' && (c.layers === 'content' || c.layers === 'both'))
            curDoms.add(c.trust_domain);
        }
      }
      if (h.ov) {
        for (const o of allRows<{ override_json: string }>(
          h.db,
          'FROM tier_overrides',
          'override_json',
          ITEM_W,
          kp,
        )) {
          const parsed = parseOverride(o.override_json);
          if (parsed) overrideEntries.push(parsed);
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
    const anyRouted = ledgerRows.some((l) => l.routed === 1);
    const allCopies: StoreCopy[] = [];
    for (let si = originIdx; si < activeStores.length; si += 1) {
      const s = activeStores[si]!;
      const rows =
        si !== originIdx || originRow === null
          ? allRows<RawRow>(s.db, 'FROM items', s.itemCols, ITEM_W, kp)
          : originDups
            ? [
                originRow,
                ...allRows<RawRow>(s.db, 'FROM items', s.itemCols, `${ITEM_W} AND rowid > ?`, [
                  ...kp,
                  originRow._rowid,
                ]),
              ]
            : [originRow];
      for (const row of rows) {
        const conn =
          row.sync_run_id && s.hasSyncRuns
            ? (s.db.get<{ connector_id: string }>(CONN_SQL, row.sync_run_id)?.connector_id ?? null)
            : null;
        const stale =
          row.tombstoned !== 1 && anyRouted && curDoms.size > 0 && !curDoms.has(s.domain);
        const chunks = loadChunksForOneItem(s, row.item_pk);
        allCopies.push({ domain: s.domain, row, chunks, connectorId: conn, active: !stale });
      }
    }
    return {
      allCopies,
      ledgerRows,
      tierCopyRows,
      overrideEntries,
      intentFact: { hasSecret, hasDeletion },
      secRows,
      queryVerdicts,
      hasWindowVerdict,
    };
  };

  const activeStores = stores.filter((s) => s.hasItems);
  const mkSrc = (store: OpenStore | null, db: V1ReadOnlyDb, from: string, cols: string) => ({
    store,
    db,
    from,
    cols,
    dups: hasDupKeys(db, from),
  });
  const secCols = 'provider, account_scope, provider_item_id';
  const scanSources = [
    ...activeStores.map((s) => mkSrc(s, s.db, 'FROM items', s.itemCols)),
    ...secrets.filter((s) => s.has).map((s) => mkSrc(null, s.db, 'FROM secret_locations', secCols)),
  ];

  return {
    *streamItems(pageSize) {
      const limit = Math.max(1, Math.min(pageSize, V1_READ_PAGE_SIZE));
      for (let i = 0; i < scanSources.length; i += 1) {
        const src = scanSources[i]!;
        for (const rows of streamRowidPages<KeyRow>(src.db, src.from, src.cols, '', [], limit)) {
          for (const r of rows) {
            if (src.dups && existsKeyRow(src.db, src.from, r, r._rowid - 1)) continue;
            if (scanSources.slice(0, i).some((prev) => existsKeyRow(prev.db, prev.from, r)))
              continue;
            const row = src.store ? (r as RawRow & { _rowid: number }) : null;
            yield loadOneItem(r, i, row, src.dups);
          }
        }
      }
    },
    close: () => {
      for (const db of allDbs) db.close();
    },
  };
}
