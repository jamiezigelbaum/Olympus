// Streaming per-page keyset SQLite loaders for a v1 tier set (strictly read-only, bounded memory).
// Wall 1: collects every row across every store and sidecar with zero filtering on level or state.
// Wall 2: every side table joins through buildV1JoinKey(account, source, providerItemId, copy?).
// Rule 8: every SQLite read and lookup is keyset-paged under V1_READ_PAGE_SIZE; nothing kept across pages.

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
  readonly row: Keyed;
  readonly tierRaw: string | null;
  readonly unreadable: boolean;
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
  title: string | null;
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
  readonly providerItemIds: readonly string[];
  readonly groups: ReadonlyMap<string, StoreCopy[]>;
  readonly ledger: ReadonlyMap<string, LedgerRow[]>;
  readonly tierCopies: ReadonlyMap<string, TierCopyRow[]>;
  readonly overrides: ReadonlyMap<string, OverrideEntry[]>;
  readonly intents: ReadonlyMap<string, string[]>;
  readonly snifferBySubj: ReadonlyMap<string, SnifferVerdictRow[]>;
  readonly windowsByCopy: ReadonlyMap<string, Map<number, string[]>>;
  readonly windowsBySubj: ReadonlyMap<string, WindowVerdictRow[]>;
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

interface OpenStoreHandle {
  readonly domain: V1TrustDomainName;
  readonly db: V1ReadOnlyDb;
  readonly hasItems: boolean;
  readonly hasSyncRuns: boolean;
  readonly hasChunks: boolean;
  readonly hasMedia: boolean;
  readonly hasEmb: boolean;
  readonly itemCols: string;
  readonly chunkCols: string;
  readonly embedMeta: ReadonlyMap<string, number>;
}
interface OpenLedgerHandle {
  readonly db: V1ReadOnlyDb;
  readonly tierItemCols: string | null;
  readonly hasCopies: boolean;
  readonly hasOverrides: boolean;
  readonly hasIntents: boolean;
}
interface OpenSnifferHandle {
  readonly db: V1ReadOnlyDb;
  readonly snifferCols: string | null;
  readonly hasWindows: boolean;
}
interface OpenSecretHandle {
  readonly db: V1ReadOnlyDb;
  readonly hasSecrets: boolean;
}

const DOMAIN_ORDER: readonly V1TrustDomainName[] = ['public_safe', 'internal', 'secure_local'];
const KEY_COLS = 'provider, account_scope, provider_item_id';
const FULL_KEY_COLS = 'provider, account_scope, conversation_key, provider_item_id';

const itemKey = (r: KeyRow): string => joinKey(r.account_scope, r.provider, r.provider_item_id);
const hasRows = (db: V1ReadOnlyDb, table: string, sql: string): boolean =>
  tableExists(db, table) && Boolean(db.get(sql));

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
): OpenStoreHandle {
  const db = openV1ReadOnly(dbPath, ctx);
  const hasItems = hasRows(db, 'items', 'SELECT 1 FROM items LIMIT 1');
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
  const hasMedia =
    hasChunks && hasRows(db, 'media_judgments', 'SELECT 1 FROM media_judgments LIMIT 1');
  const hasEmb =
    hasChunks &&
    canCarry &&
    embedMeta.size > 0 &&
    hasRows(db, 'chunk_embeddings', 'SELECT 1 FROM chunk_embeddings LIMIT 1');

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
        if (
          dim !== undefined &&
          ce.embedding?.byteLength === dim * Float32Array.BYTES_PER_ELEMENT
        ) {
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
        }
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

function addKeyMatches(
  db: V1ReadOnlyDb,
  fromClause: string,
  ids: readonly string[],
  out: Set<string>,
  beforeRowId?: number,
): void {
  if (ids.length === 0) return;
  forEachInRow<KeyRow>(
    db,
    fromClause,
    'provider_item_id',
    KEY_COLS,
    ids,
    (r) => out.add(itemKey(r)),
    beforeRowId !== undefined ? 'rowid <= ?' : '',
    beforeRowId !== undefined ? [beforeRowId] : [],
  );
}

function filterPageFresh(
  rows: readonly KeyRow[],
  addSkips: (rawIds: readonly string[], skip: Set<string>) => void,
): { readonly keys: string[]; readonly ids: string[] } {
  const pageOrder: string[] = [];
  const seen = new Set<string>();
  const rawIds = new Set<string>();
  for (const r of rows) {
    const k = itemKey(r);
    if (!seen.has(k)) {
      seen.add(k);
      pageOrder.push(k);
      rawIds.add(r.provider_item_id);
    }
  }
  const skip = new Set<string>();
  addSkips([...rawIds], skip);
  const keys = pageOrder.filter((k) => !skip.has(k));
  const ids = new Set<string>();
  for (const r of rows) if (!skip.has(itemKey(r))) ids.add(r.provider_item_id);
  return { keys, ids: [...ids] };
}

export function openV1TierSetSession(
  set: V1TierSet,
  ctx: V1ReadContext,
  canCarry: boolean,
  compatibleModels: ReadonlySet<string> | undefined,
): V1TierSetSession {
  const allDbs: V1ReadOnlyDb[] = [];
  const openStores: OpenStoreHandle[] = [];
  const openLedgers: OpenLedgerHandle[] = [];
  const openSniffers: OpenSnifferHandle[] = [];
  const openSecrets: OpenSecretHandle[] = [];

  try {
    for (const domain of DOMAIN_ORDER) {
      const dbPath = set.stores[domain];
      if (!dbPath) continue;
      const h = openStoreHandle(domain, dbPath, ctx, canCarry, compatibleModels);
      allDbs.push(h.db);
      openStores.push(h);
    }
    for (const p of set.ledgerPaths) {
      const db = openV1ReadOnly(p, ctx);
      allDbs.push(db);
      const hasTi = hasRows(db, 'tier_items', 'SELECT 1 FROM tier_items LIMIT 1');
      const opt = (c: string) => (columnExists(db, 'tier_items', c) ? c : `NULL AS ${c}`);
      const tierItemCols = hasTi
        ? `${FULL_KEY_COLS}, metadata_tier, content_tier, ${opt('target_metadata_tier')}, ${opt('target_content_tier')}, ` +
          `${opt('stored_trust_domain')}, ${opt('stored_trust_tier')}, decided_by, reasons_json, ${opt('content_read')}, metadata_pending, content_pending, routed`
        : null;
      openLedgers.push({
        db,
        tierItemCols,
        hasCopies: hasRows(db, 'tier_copies', 'SELECT 1 FROM tier_copies LIMIT 1'),
        hasOverrides: hasRows(db, 'tier_overrides', 'SELECT 1 FROM tier_overrides LIMIT 1'),
        hasIntents: hasRows(db, 'tier_write_intents', 'SELECT 1 FROM tier_write_intents LIMIT 1'),
      });
    }
    for (const p of set.snifferPaths) {
      const db = openV1ReadOnly(p, ctx);
      allDbs.push(db);
      const hasSniffer =
        tableExists(db, 'sniffer_verdicts') &&
        columnExists(db, 'sniffer_verdicts', 'model_subject') &&
        Boolean(db.get('SELECT 1 FROM sniffer_verdicts WHERE model_subject IS NOT NULL LIMIT 1'));
      const snifferCols = hasSniffer
        ? `model_subject, tier, ${columnExists(db, 'sniffer_verdicts', 'content_hash') ? 'content_hash' : 'NULL AS content_hash'}`
        : null;
      openSniffers.push({
        db,
        snifferCols,
        hasWindows: hasRows(
          db,
          'chunk_window_verdicts',
          'SELECT 1 FROM chunk_window_verdicts LIMIT 1',
        ),
      });
    }
    for (const p of set.secretLocationsPaths) {
      const db = openV1ReadOnly(p, ctx);
      allDbs.push(db);
      openSecrets.push({
        db,
        hasSecrets: hasRows(db, 'secret_locations', 'SELECT 1 FROM secret_locations LIMIT 1'),
      });
    }
  } catch (err) {
    for (const db of allDbs) db.close();
    throw err;
  }

  const buildPage = (pageKeys: readonly string[], uniqueIds: readonly string[]): V1ItemPage => {
    const keySet = new Set(pageKeys);
    const ledger = new Map<string, LedgerRow[]>();
    const tierCopies = new Map<string, TierCopyRow[]>();
    const currentContentCopies = new Map<string, Set<V1TrustDomainName>>();
    const overrides = new Map<string, OverrideEntry[]>();
    const intents = new Map<string, string[]>();
    const secrets = new Map<string, SecretLocRow[]>();
    const groups = new Map<string, StoreCopy[]>();
    const byItem = <T extends KeyRow>(
      db: V1ReadOnlyDb,
      from: string,
      cols: string,
      fn: (r: T, k: string) => void,
    ) =>
      forEachInRow<T>(db, from, 'provider_item_id', cols, uniqueIds, (r) => {
        const k = itemKey(r);
        if (keySet.has(k)) fn(r, k);
      });

    for (const h of openLedgers) {
      if (h.tierItemCols)
        byItem<LedgerRow>(h.db, 'FROM tier_items', h.tierItemCols, (r, k) =>
          pushMapArr(ledger, k, r),
        );
      if (h.hasCopies) {
        byItem<TierCopyRow>(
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
        byItem<Keyed & { override_json: string }>(
          h.db,
          'FROM tier_overrides',
          `${FULL_KEY_COLS}, override_json`,
          (o, k) => {
            try {
              const p = JSON.parse(o.override_json) as { kind?: string; tier?: string };
              if (p.kind === 'tier' && typeof p.tier === 'string') {
                pushMapArr(overrides, k, { row: o, tierRaw: p.tier, unreadable: false });
              } else if (p.kind !== 'not_secret') {
                pushMapArr(overrides, k, { row: o, tierRaw: null, unreadable: true });
              }
            } catch {
              pushMapArr(overrides, k, { row: o, tierRaw: null, unreadable: true });
            }
          },
        );
      }
      if (h.hasIntents) {
        byItem<Keyed & { kind: string }>(
          h.db,
          'FROM tier_write_intents',
          `${FULL_KEY_COLS}, kind`,
          (w, k) => pushMapArr(intents, k, w.kind),
        );
      }
    }

    for (const h of openSecrets) {
      if (h.hasSecrets) {
        byItem<SecretLocRow>(
          h.db,
          'FROM secret_locations',
          `${FULL_KEY_COLS}, locator, title, detected_at`,
          (s, k) => pushMapArr(secrets, k, s),
        );
      }
    }

    for (const store of openStores) {
      if (!store.hasItems) continue;
      const rows: RawRow[] = [];
      byItem<RawRow>(store.db, 'FROM items', store.itemCols, (r) => rows.push(r));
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
    for (const k of pageKeys) {
      for (const c of groups.get(k) ?? [])
        subjSet.add(
          v1SubjectKey(c.row.provider, c.row.account_scope, c.row.conv, c.row.provider_item_id),
        );
      for (const r of [
        ...(ledger.get(k) ?? []),
        ...(tierCopies.get(k) ?? []),
        ...(secrets.get(k) ?? []),
      ])
        subjSet.add(
          v1SubjectKey(r.provider, r.account_scope, r.conversation_key ?? '', r.provider_item_id),
        );
    }
    const subjList = [...subjSet];
    const snifferBySubj = new Map<string, SnifferVerdictRow[]>();
    const windowsByCopy = new Map<string, Map<number, string[]>>();
    const windowsBySubj = new Map<string, WindowVerdictRow[]>();

    if (subjList.length > 0) {
      for (const h of openSniffers) {
        if (h.snifferCols) {
          forEachInRow<SnifferVerdictRow>(
            h.db,
            'FROM sniffer_verdicts',
            'model_subject',
            h.snifferCols,
            subjList,
            (v) => pushMapArr(snifferBySubj, v.model_subject, v),
          );
        }
        if (h.hasWindows) {
          forEachInRow<WindowVerdictRow>(
            h.db,
            'FROM chunk_window_verdicts',
            'subject_key',
            'subject_key, content_hash, window_index, tier',
            subjList,
            (w) => {
              const wk = joinKey('', 'window', w.subject_key, w.content_hash);
              const byWin = windowsByCopy.get(wk) ?? new Map<number, string[]>();
              pushMapArr(byWin, w.window_index, w.tier);
              windowsByCopy.set(wk, byWin);
              pushMapArr(windowsBySubj, w.subject_key, w);
            },
          );
        }
      }
    }

    return {
      keys: pageKeys,
      providerItemIds: uniqueIds,
      groups,
      ledger,
      tierCopies,
      overrides,
      intents,
      snifferBySubj,
      windowsByCopy,
      windowsBySubj,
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
          const fresh = filterPageFresh(rows, (rawIds, skip) => {
            if (prevRowId !== undefined) addKeyMatches(src.db, src.from, rawIds, skip, prevRowId);
            for (let j = 0; j < i; j += 1) {
              addKeyMatches(scanSources[j]!.db, scanSources[j]!.from, rawIds, skip);
            }
          });
          prevRowId = rows[rows.length - 1]!._rowid;
          if (fresh.keys.length > 0) yield buildPage(fresh.keys, fresh.ids);
        }
      }
    },
    close: () => {
      for (const db of allDbs) db.close();
    },
  };
}
