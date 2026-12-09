// Streaming per-page keyset SQLite loaders for a v1 tier set (strictly read-only, bounded memory).
// Wall 1: collects every row across every store and sidecar with zero filtering on level or state.
// Wall 2: every side table joins through buildV1JoinKey(account, source, providerItemId, copy?).
// Rule 8: every SQLite read and lookup is keyset-paged under V1_READ_PAGE_SIZE and scoped to the
// current page's keys and account; decision lookups ask SQL for the fact.

import { createHash } from 'node:crypto';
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

/** Sole join-key builder for every v1 side table (Wall 2). */
export const buildV1JoinKey = (p: V1JoinKeyParts): string =>
  p.copy !== undefined
    ? JSON.stringify([p.account, p.source, p.providerItemId, p.copy])
    : JSON.stringify([p.account, p.source, p.providerItemId]);

export const joinKey = (
  account: string,
  source: string,
  providerItemId: string,
  copy?: string,
): string => buildV1JoinKey({ account, source, providerItemId, copy });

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
export interface OverrideEntry {
  readonly tierRaw: string | null;
  readonly unreadable: boolean;
}
export interface IntentFact {
  readonly secretCount: number;
  readonly hasDeletion: boolean;
}
export interface SnifferVerdictRow {
  readonly model_subject: string;
  readonly tier: string;
  readonly content_hash: string | null;
}
export interface WindowVerdictRow {
  readonly subject_key: string;
  readonly content_hash: string;
  readonly window_index: number;
  readonly tier: string;
}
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
export interface V1ItemPage {
  readonly keys: readonly string[];
  readonly groups: ReadonlyMap<string, StoreCopy[]>;
  readonly ledger: ReadonlyMap<string, LedgerRow[]>;
  readonly tierCopies: ReadonlyMap<string, TierCopyRow[]>;
  readonly overrides: ReadonlyMap<string, OverrideEntry[]>;
  readonly intentFacts: ReadonlyMap<string, IntentFact>;
  readonly snifferBySubj: ReadonlyMap<string, SnifferVerdictRow[]>;
  readonly windowsBySubj: ReadonlyMap<string, WindowVerdictRow[]>;
  readonly hasWindowVerdict: (subj: string, contentHash: string, windowIndex: number) => boolean;
  readonly secrets: ReadonlyMap<string, SecretLocRow[]>;
}
export interface V1TierSetSession {
  streamItemPages(pageSize: number): Generator<V1ItemPage, void, void>;
  close(): void;
}

type KeyRow = { provider: string; account_scope: string; provider_item_id: string };
type EmbRow = {
  chunk_pk: number;
  item_pk: number;
  model_id: string;
  content_hash: string;
  embedding: Uint8Array;
};
type ChunkRow = {
  chunk_pk: number;
  item_pk: number;
  chunk_index: number;
  bounded_text: string;
  content_hash: string;
  embedding_input_hash: string | null;
  media_path: string | null;
  media_sha256: string | null;
};
type OpenStoreHandle = ReturnType<typeof openStoreHandle>;

const DOMAIN_ORDER: readonly V1TrustDomainName[] = ['public_safe', 'internal', 'secure_local'];
const KEY_COLS = 'provider, account_scope, provider_item_id';
const FULL_KEY_COLS = 'provider, account_scope, conversation_key, provider_item_id';

const itemKey = (r: KeyRow): string => joinKey(r.account_scope, r.provider, r.provider_item_id);
const hasRows = (db: V1ReadOnlyDb, table: string, where = ''): boolean =>
  tableExists(db, table) &&
  Boolean(db.get(`SELECT 1 FROM ${table}${where ? ` WHERE ${where}` : ''} LIMIT 1`));

export const v1SubjectKey = (p: string, a: string, c: string, id: string): string =>
  createHash('sha256')
    .update(JSON.stringify([p, a, c, id]))
    .digest('hex');

export function pushMapArr<K, V>(map: Map<K, V[]>, key: K, val: V): void {
  const arr = map.get(key);
  if (arr) arr.push(val);
  else map.set(key, [val]);
}

function openStoreHandle(
  domain: V1TrustDomainName,
  dbPath: string,
  ctx: V1ReadContext,
  canCarry: boolean,
  compatibleModels: ReadonlySet<string> | undefined,
) {
  const db = openV1ReadOnly(dbPath, ctx);
  const hasItems = hasRows(db, 'items');
  const hasSyncRuns = hasItems && tableExists(db, 'sync_runs');
  const embedMeta = new Map<string, number>();

  if (hasItems && canCarry && compatibleModels && tableExists(db, 'embedding_models')) {
    for (const page of streamRowidPages<{ model_id: string; dimension: number }>(
      db,
      'FROM embedding_models',
      'model_id, dimension',
      "embedding_backend = 'local'",
    )) {
      for (const em of page) {
        if (compatibleModels.has(em.model_id)) embedMeta.set(em.model_id, em.dimension);
      }
    }
  }

  let itemCols = '';
  if (hasItems) {
    const convExpr = columnExists(db, 'items', 'normalized_conversation')
      ? 'normalized_conversation'
      : "COALESCE(provider_conversation_id, '')";
    const opt = (c: string, alias = c) =>
      columnExists(db, 'items', c) ? `${c} AS ${alias}` : `NULL AS ${alias}`;
    itemCols =
      `item_pk, ${opt('family')}, provider, account_scope, ${convExpr} AS conv, provider_item_id, title, locator_uri, ` +
      `mime_type, authored_at, fetched_at, indexed_at, ${opt('content_hash')}, trust_tier, tombstoned, ${opt('sync_run_id')}, ` +
      `${opt('sender_id')}, ${opt('sender_label')}, ${opt('sender_is_owner')}, ` +
      `${opt('source_scope_folder_keys_json', 'folder_keys_json')}, ` +
      `${opt('classification_labels_json', 'labels_json')}, ${opt('bytes_available')}, ${opt('source_version')}`;
  }

  const hasChunks = hasItems && tableExists(db, 'chunks');
  const chunkCols = hasChunks
    ? `chunk_pk, item_pk, chunk_index, bounded_text, content_hash, ` +
      `${columnExists(db, 'chunks', 'embedding_input_hash') ? 'embedding_input_hash' : 'NULL AS embedding_input_hash'}, ` +
      `${columnExists(db, 'chunks', 'media_path') && columnExists(db, 'chunks', 'media_sha256') ? 'media_path, media_sha256' : 'NULL AS media_path, NULL AS media_sha256'}`
    : '';
  const hasMedia = hasChunks && hasRows(db, 'media_judgments');
  const hasEmb = hasChunks && canCarry && embedMeta.size > 0 && hasRows(db, 'chunk_embeddings');

  return {
    domain,
    db,
    hasItems,
    hasSyncRuns,
    hasChunks,
    hasMedia,
    hasEmb,
    itemCols,
    chunkCols,
    embedMeta,
  };
}

function loadChunksForItemPks(
  store: OpenStoreHandle,
  itemPks: readonly number[],
): Map<number, RawChunk[]> {
  const chunksByItem = new Map<number, RawChunk[]>();
  if (!store.hasChunks || itemPks.length === 0) return chunksByItem;
  const rawChunks: ChunkRow[] = [];
  forEachInRow<ChunkRow, number>(
    store.db,
    'FROM chunks',
    'item_pk',
    store.chunkCols,
    itemPks,
    (c) => rawChunks.push(c),
  );
  if (rawChunks.length === 0) return chunksByItem;
  const embByChunk = new Map<
    number,
    { vec: Uint8Array; model: string; dim: number; hash: string; itemPk: number }
  >();
  if (store.hasEmb) {
    forEachInRow<EmbRow, number>(
      store.db,
      'FROM chunk_embeddings',
      'chunk_pk',
      'chunk_pk, item_pk, model_id, content_hash, embedding',
      rawChunks.map((c) => c.chunk_pk),
      (ce) => {
        const dim = store.embedMeta.get(ce.model_id);
        if (dim !== undefined && ce.embedding?.byteLength === dim * Float32Array.BYTES_PER_ELEMENT)
          embByChunk.set(ce.chunk_pk, {
            vec: new Uint8Array(
              ce.embedding.buffer,
              ce.embedding.byteOffset,
              ce.embedding.byteLength,
            ),
            model: ce.model_id,
            dim,
            hash: ce.content_hash,
            itemPk: ce.item_pk,
          });
      },
    );
  }
  const mediaBySha = new Map<string, string[]>();
  if (store.hasMedia) {
    const shas = [
      ...new Set(rawChunks.map((c) => c.media_sha256).filter((s): s is string => Boolean(s))),
    ];
    forEachInRow<{ media_sha256: string; verdict: string }>(
      store.db,
      'FROM media_judgments',
      'media_sha256',
      'media_sha256, verdict',
      shas,
      (m) => pushMapArr(mediaBySha, m.media_sha256, m.verdict),
    );
  }
  for (const c of rawChunks) {
    const emb = embByChunk.get(c.chunk_pk);
    const ok =
      emb && emb.itemPk === c.item_pk && emb.hash === (c.embedding_input_hash ?? c.content_hash)
        ? emb
        : null;
    pushMapArr(chunksByItem, c.item_pk, {
      chunk_index: c.chunk_index,
      bounded_text: c.bounded_text,
      content_hash: c.content_hash,
      media_path: c.media_path,
      media_sha256: c.media_sha256,
      media_verdicts: c.media_sha256 ? (mediaBySha.get(c.media_sha256) ?? []) : [],
      embedding: ok?.vec ?? null,
      embedding_model: ok?.model ?? null,
      embedding_dim: ok?.dim ?? null,
    });
  }
  for (const list of chunksByItem.values()) list.sort((a, b) => a.chunk_index - b.chunk_index);
  return chunksByItem;
}

/** Asks SQL whether a `(provider, account_scope, provider_item_id)` row already appeared. */
function existsKeyRow(
  db: V1ReadOnlyDb,
  fromClause: string,
  row: KeyRow,
  beforeRowId?: number,
): boolean {
  const sql =
    `SELECT 1 ${fromClause} WHERE provider = ? AND account_scope = ? AND provider_item_id = ?` +
    `${beforeRowId !== undefined ? ' AND rowid <= ?' : ''} LIMIT 1`;
  return Boolean(
    beforeRowId !== undefined
      ? db.get(sql, row.provider, row.account_scope, row.provider_item_id, beforeRowId)
      : db.get(sql, row.provider, row.account_scope, row.provider_item_id),
  );
}

export function openV1TierSetSession(
  set: V1TierSet,
  ctx: V1ReadContext,
  canCarry: boolean,
  compatibleModels: ReadonlySet<string> | undefined,
): V1TierSetSession {
  const allDbs: V1ReadOnlyDb[] = [];
  const openDb = (p: string) => {
    const db = openV1ReadOnly(p, ctx);
    allDbs.push(db);
    return db;
  };
  let openStores: OpenStoreHandle[] = [];
  let openLedgers: {
    db: V1ReadOnlyDb;
    tierItemCols: string | null;
    hasCopies: boolean;
    hasOverrides: boolean;
    hasIntents: boolean;
  }[] = [];
  let openSniffers: { db: V1ReadOnlyDb; snifferCols: string | null; hasWindows: boolean }[] = [];
  let openSecrets: { db: V1ReadOnlyDb; hasSecrets: boolean }[] = [];

  try {
    openStores = DOMAIN_ORDER.flatMap((domain) => {
      const dbPath = set.stores[domain];
      if (!dbPath) return [];
      const h = openStoreHandle(domain, dbPath, ctx, canCarry, compatibleModels);
      allDbs.push(h.db);
      return [h];
    });
    openLedgers = set.ledgerPaths.map((p) => {
      const db = openDb(p);
      const opt = (c: string) => (columnExists(db, 'tier_items', c) ? c : `NULL AS ${c}`);
      const tierItemCols = hasRows(db, 'tier_items')
        ? `${FULL_KEY_COLS}, metadata_tier, content_tier, ${opt('target_metadata_tier')}, ${opt('target_content_tier')}, ` +
          `${opt('stored_trust_domain')}, ${opt('stored_trust_tier')}, decided_by, reasons_json, ${opt('content_read')}, metadata_pending, content_pending, routed`
        : null;
      return {
        db,
        tierItemCols,
        hasCopies: hasRows(db, 'tier_copies'),
        hasOverrides: hasRows(db, 'tier_overrides'),
        hasIntents: hasRows(db, 'tier_write_intents'),
      };
    });
    openSniffers = set.snifferPaths.map((p) => {
      const db = openDb(p);
      const hasSniffer =
        tableExists(db, 'sniffer_verdicts') &&
        columnExists(db, 'sniffer_verdicts', 'model_subject') &&
        hasRows(db, 'sniffer_verdicts', 'model_subject IS NOT NULL');
      const snifferCols = hasSniffer
        ? `model_subject, tier, ${columnExists(db, 'sniffer_verdicts', 'content_hash') ? 'content_hash' : 'NULL AS content_hash'}`
        : null;
      return { db, snifferCols, hasWindows: hasRows(db, 'chunk_window_verdicts') };
    });
    openSecrets = set.secretLocationsPaths.map((p) => {
      const db = openDb(p);
      return { db, hasSecrets: hasRows(db, 'secret_locations') };
    });
  } catch (err) {
    for (const db of allDbs) db.close();
    throw err;
  }

  const hasWindowVerdict = (subj: string, contentHash: string, windowIndex: number): boolean =>
    openSniffers.some(
      (h) =>
        h.hasWindows &&
        Boolean(
          h.db.get(
            'SELECT 1 FROM chunk_window_verdicts WHERE subject_key = ? AND content_hash = ? AND window_index = ? LIMIT 1',
            subj,
            contentHash,
            windowIndex,
          ),
        ),
    );

  const buildPage = (freshRows: readonly KeyRow[]): V1ItemPage => {
    const pageKeys = freshRows.map(itemKey);
    const byAcct = new Map<string, { provider: string; account: string; ids: string[] }>();
    for (const r of freshRows) {
      const ak = `${r.provider}\0${r.account_scope}`;
      const bucket = byAcct.get(ak) ?? {
        provider: r.provider,
        account: r.account_scope,
        ids: [],
      };
      bucket.ids.push(r.provider_item_id);
      byAcct.set(ak, bucket);
    }

    const ledger = new Map<string, LedgerRow[]>();
    const tierCopies = new Map<string, TierCopyRow[]>();
    const currentContentCopies = new Map<string, Set<V1TrustDomainName>>();
    const overrides = new Map<string, OverrideEntry[]>();
    const intentFacts = new Map<string, IntentFact>();
    const secrets = new Map<string, SecretLocRow[]>();
    const groups = new Map<string, StoreCopy[]>();

    // Every sidecar lookup is scoped in SQL to the current page's keys AND account.
    const byAcctItems = <T extends KeyRow>(
      db: V1ReadOnlyDb,
      from: string,
      cols: string,
      fn: (r: T, k: string) => void,
    ) => {
      for (const { provider, account, ids } of byAcct.values()) {
        forEachInRow<T>(
          db,
          from,
          'provider_item_id',
          cols,
          ids,
          (r) => fn(r, itemKey(r)),
          'provider = ? AND account_scope = ?',
          [provider, account],
        );
      }
    };

    const intentSql =
      "SELECT COALESCE(SUM(CASE WHEN kind = 'secret' THEN 1 ELSE 0 END), 0) AS secretCount, " +
      "COALESCE(MAX(CASE WHEN kind = 'deletion' THEN 1 ELSE 0 END), 0) AS hasDeletion " +
      'FROM tier_write_intents WHERE provider = ? AND account_scope = ? AND provider_item_id = ?';

    for (const h of openLedgers) {
      if (h.tierItemCols)
        byAcctItems<LedgerRow>(h.db, 'FROM tier_items', h.tierItemCols, (r, k) =>
          pushMapArr(ledger, k, r),
        );
      if (h.hasCopies) {
        byAcctItems<TierCopyRow>(
          h.db,
          'FROM tier_copies',
          `${FULL_KEY_COLS}, trust_domain, layers, copy_state`,
          (c, k) => {
            pushMapArr(tierCopies, k, c);
            if (c.copy_state === 'current' && (c.layers === 'content' || c.layers === 'both')) {
              const s = currentContentCopies.get(k) ?? new Set<V1TrustDomainName>();
              s.add(c.trust_domain);
              currentContentCopies.set(k, s);
            }
          },
        );
      }
      if (h.hasOverrides) {
        byAcctItems<Keyed & { override_json: string }>(
          h.db,
          'FROM tier_overrides',
          `${FULL_KEY_COLS}, override_json`,
          (o, k) => {
            try {
              const p = JSON.parse(o.override_json) as { kind?: string; tier?: string };
              if (p.kind === 'tier' && typeof p.tier === 'string')
                pushMapArr(overrides, k, { tierRaw: p.tier, unreadable: false });
              else if (p.kind !== 'not_secret')
                pushMapArr(overrides, k, { tierRaw: null, unreadable: true });
            } catch {
              pushMapArr(overrides, k, { tierRaw: null, unreadable: true });
            }
          },
        );
      }
      if (h.hasIntents) {
        for (const r of freshRows) {
          const fact = h.db.get<{ secretCount: number; hasDeletion: number }>(
            intentSql,
            r.provider,
            r.account_scope,
            r.provider_item_id,
          );
          if (!fact) continue;
          const k = itemKey(r);
          const prev = intentFacts.get(k);
          intentFacts.set(k, {
            secretCount: (prev?.secretCount ?? 0) + Number(fact.secretCount),
            hasDeletion: (prev?.hasDeletion ?? false) || Number(fact.hasDeletion) === 1,
          });
        }
      }
    }

    for (const h of openSecrets) {
      if (h.hasSecrets)
        byAcctItems<SecretLocRow>(
          h.db,
          'FROM secret_locations',
          `${FULL_KEY_COLS}, locator, detected_at`,
          (s, k) => pushMapArr(secrets, k, s),
        );
    }

    for (const store of openStores) {
      if (!store.hasItems) continue;
      const rows: RawRow[] = [];
      byAcctItems<RawRow>(store.db, 'FROM items', store.itemCols, (r) => rows.push(r));
      if (rows.length === 0) continue;
      const runConn = new Map<string, string>();
      if (store.hasSyncRuns) {
        const runIds = [
          ...new Set(rows.map((r) => r.sync_run_id).filter((id): id is string => Boolean(id))),
        ];
        forEachInRow<{ sync_run_id: string; connector_id: string }>(
          store.db,
          'FROM sync_runs',
          'sync_run_id',
          'sync_run_id, connector_id',
          runIds,
          (r) => runConn.set(r.sync_run_id, r.connector_id),
        );
      }
      const chunksByItem = loadChunksForItemPks(
        store,
        rows.map((r) => r.item_pk),
      );
      for (const row of rows) {
        const k = itemKey(row);
        const anyRouted = (ledger.get(k) ?? []).some((l) => l.routed === 1);
        const curSet = currentContentCopies.get(k);
        const active = !(
          row.tombstoned !== 1 &&
          anyRouted &&
          Boolean(curSet?.size && !curSet.has(store.domain))
        );
        pushMapArr(groups, k, {
          domain: store.domain,
          row,
          chunks: chunksByItem.get(row.item_pk) ?? [],
          connectorId: row.sync_run_id ? (runConn.get(row.sync_run_id) ?? null) : null,
          active,
        });
      }
    }

    const subjSet = new Set<string>();
    const addSubj = (p: string, a: string, c: string, id: string) =>
      subjSet.add(v1SubjectKey(p, a, c, id));
    for (const k of pageKeys) {
      for (const c of groups.get(k) ?? [])
        addSubj(c.row.provider, c.row.account_scope, c.row.conv, c.row.provider_item_id);
      for (const r of [
        ...(ledger.get(k) ?? []),
        ...(tierCopies.get(k) ?? []),
        ...(secrets.get(k) ?? []),
      ])
        addSubj(r.provider, r.account_scope, r.conversation_key ?? '', r.provider_item_id);
    }
    const subjList = [...subjSet];
    const snifferBySubj = new Map<string, SnifferVerdictRow[]>();
    const windowsBySubj = new Map<string, WindowVerdictRow[]>();
    if (subjList.length > 0) {
      for (const h of openSniffers) {
        if (h.snifferCols)
          forEachInRow<SnifferVerdictRow>(
            h.db,
            'FROM sniffer_verdicts',
            'model_subject',
            h.snifferCols,
            subjList,
            (v) => pushMapArr(snifferBySubj, v.model_subject, v),
          );
        if (h.hasWindows)
          forEachInRow<WindowVerdictRow>(
            h.db,
            'FROM chunk_window_verdicts',
            'subject_key',
            'subject_key, content_hash, window_index, tier',
            subjList,
            (w) => pushMapArr(windowsBySubj, w.subject_key, w),
          );
      }
    }
    return {
      keys: pageKeys,
      groups,
      ledger,
      tierCopies,
      overrides,
      intentFacts,
      snifferBySubj,
      windowsBySubj,
      hasWindowVerdict,
      secrets,
    };
  };

  const scanSources = [
    ...openStores.filter((s) => s.hasItems).map((s) => ({ db: s.db, from: 'FROM items' })),
    ...openSecrets
      .filter((s) => s.hasSecrets)
      .map((s) => ({ db: s.db, from: 'FROM secret_locations' })),
  ];

  return {
    *streamItemPages(pageSize) {
      const limit = Math.max(1, Math.min(pageSize, V1_READ_PAGE_SIZE));
      for (let i = 0; i < scanSources.length; i += 1) {
        const src = scanSources[i]!;
        let prevRowId: number | undefined;
        for (const rows of streamRowidPages<KeyRow>(src.db, src.from, KEY_COLS, '', [], limit)) {
          const seenInPage = new Set<string>();
          const freshRows: KeyRow[] = [];
          for (const r of rows) {
            const k = itemKey(r);
            if (seenInPage.has(k)) continue;
            seenInPage.add(k);
            if (prevRowId !== undefined && existsKeyRow(src.db, src.from, r, prevRowId)) continue;
            if (scanSources.slice(0, i).some((prev) => existsKeyRow(prev.db, prev.from, r)))
              continue;
            freshRows.push(r);
          }
          prevRowId = rows[rows.length - 1]!._rowid;
          if (freshRows.length > 0) yield buildPage(freshRows);
        }
      }
    },
    close: () => {
      for (const db of allDbs) db.close();
    },
  };
}
