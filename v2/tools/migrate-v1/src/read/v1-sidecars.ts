// Sidecar and store-copy SQLite loaders for a v1 tier set (strictly read-only).
// Collects every record across every store and sidecar without dropping or overwriting duplicates.

import type { V1TierSet, V1TrustDomainName } from './v1-sources.ts';
import { columnExists, tableExists, withV1Db } from './v1-sql.ts';

export interface Keyed {
  provider: string;
  account_scope: string;
  conversation_key?: string;
  conv?: string;
  provider_item_id: string;
}

export interface RawRow {
  item_pk: number;
  provider: string;
  account_scope: string;
  conv: string;
  provider_item_id: string;
  title: string | null;
  locator_uri: string | null;
  mime_type: string | null;
  authored_at: string | null;
  fetched_at: string | null;
  indexed_at: string | null;
  trust_tier: string | null;
  tombstoned: number;
  sync_run_id: string | null;
  sender_id: string | null;
  sender_label: string | null;
  sender_is_owner: number | null;
  folder_keys_json: string | null;
  labels_json: string | null;
}

export interface RawChunk {
  chunk_index: number;
  bounded_text: string;
  content_hash: string;
  media_path: string | null;
  media_sha256: string | null;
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
  metadata_pending: number;
  content_pending: number;
  routed: number;
}

export interface SecretLocRow extends Keyed {
  locator: string | null;
  title: string | null;
  names_releasable: number;
  detected_at: string;
}

export interface StoreCopy {
  readonly domain: V1TrustDomainName;
  readonly row: RawRow;
  readonly chunks: readonly RawChunk[];
  readonly connectorId: string | null;
  readonly active: boolean;
}

export interface V1SidecarData {
  readonly ledger: Map<string, LedgerRow[]>;
  readonly activeCopies: Map<string, Set<V1TrustDomainName>>;
  readonly overrides: Map<string, string[]>;
  readonly intents: Map<string, string[]>;
  readonly unreadable: Set<string>;
  readonly snifferBySubj: Map<string, string[]>;
  readonly windowsByChunk: Map<string, Map<number, string[]>>;
  readonly windowsBySubj: Map<string, string[]>;
  readonly secrets: Map<string, SecretLocRow[]>;
}

const DOMAIN_ORDER: readonly V1TrustDomainName[] = ['public_safe', 'internal', 'secure_local'];

export function itemGroupKey(r: { account_scope: string; provider_item_id: string }): string {
  return `${r.account_scope}\0${r.provider_item_id}`;
}

export function pushMapArr<K, V>(map: Map<K, V[]>, key: K, val: V): void {
  const arr = map.get(key);
  if (arr) arr.push(val);
  else map.set(key, [val]);
}

export function readV1Sidecars(set: V1TierSet): V1SidecarData {
  const ledger = new Map<string, LedgerRow[]>();
  const activeCopies = new Map<string, Set<V1TrustDomainName>>();
  const overrides = new Map<string, string[]>();
  const intents = new Map<string, string[]>();
  const unreadable = new Set<string>();
  const snifferBySubj = new Map<string, string[]>();
  const windowsByChunk = new Map<string, Map<number, string[]>>();
  const windowsBySubj = new Map<string, string[]>();
  const secrets = new Map<string, SecretLocRow[]>();

  for (const ledgerPath of set.ledgerPaths) {
    withV1Db(ledgerPath, (db) => {
      if (tableExists(db, 'tier_items')) {
        const opt = (c: string) => (columnExists(db, 'tier_items', c) ? c : `NULL AS ${c}`);
        const sql =
          `SELECT provider, account_scope, conversation_key, provider_item_id, ` +
          `metadata_tier, content_tier, ${opt('target_metadata_tier')}, ` +
          `${opt('target_content_tier')}, ${opt('stored_trust_domain')}, ` +
          `${opt('stored_trust_tier')}, decided_by, reasons_json, ` +
          `metadata_pending, content_pending, routed FROM tier_items`;
        for (const r of db.all<LedgerRow>(sql)) pushMapArr(ledger, itemGroupKey(r), r);
      }
      if (tableExists(db, 'tier_copies')) {
        const sql =
          'SELECT provider, account_scope, conversation_key, provider_item_id, trust_domain ' +
          "FROM tier_copies WHERE copy_state = 'current' AND layers IN ('content', 'both')";
        for (const c of db.all<Keyed & { trust_domain: V1TrustDomainName }>(sql)) {
          const k = itemGroupKey(c);
          const s = activeCopies.get(k) ?? new Set<V1TrustDomainName>();
          s.add(c.trust_domain);
          activeCopies.set(k, s);
        }
      }
      if (tableExists(db, 'tier_overrides')) {
        const sql =
          'SELECT provider, account_scope, conversation_key, provider_item_id, override_json ' +
          'FROM tier_overrides';
        for (const o of db.all<Keyed & { override_json: string }>(sql)) {
          const k = itemGroupKey(o);
          try {
            const p = JSON.parse(o.override_json) as { kind?: string; tier?: string };
            if (p.kind === 'tier' && typeof p.tier === 'string') pushMapArr(overrides, k, p.tier);
            else if (p.kind !== 'not_secret') unreadable.add(k);
          } catch {
            unreadable.add(k);
          }
        }
      }
      if (tableExists(db, 'tier_write_intents')) {
        const sql =
          'SELECT provider, account_scope, conversation_key, provider_item_id, kind ' +
          'FROM tier_write_intents';
        for (const w of db.all<Keyed & { kind: string }>(sql)) {
          pushMapArr(intents, itemGroupKey(w), w.kind);
        }
      }
    });
  }

  for (const snifferPath of set.snifferPaths) {
    withV1Db(snifferPath, (db) => {
      if (
        tableExists(db, 'sniffer_verdicts') &&
        columnExists(db, 'sniffer_verdicts', 'model_subject')
      ) {
        const sql =
          'SELECT model_subject, tier FROM sniffer_verdicts WHERE model_subject IS NOT NULL';
        for (const v of db.all<{ model_subject: string; tier: string }>(sql)) {
          pushMapArr(snifferBySubj, v.model_subject, v.tier);
        }
      }
      if (tableExists(db, 'chunk_window_verdicts')) {
        const sql =
          'SELECT subject_key, content_hash, window_index, tier FROM chunk_window_verdicts';
        for (const w of db.all<{
          subject_key: string;
          content_hash: string;
          window_index: number;
          tier: string;
        }>(sql)) {
          const wk = `${w.subject_key}\0${w.content_hash}`;
          const byWin = windowsByChunk.get(wk) ?? new Map<number, string[]>();
          pushMapArr(byWin, w.window_index, w.tier);
          windowsByChunk.set(wk, byWin);
          pushMapArr(windowsBySubj, w.subject_key, w.tier);
        }
      }
    });
  }

  for (const secretPath of set.secretLocationsPaths) {
    withV1Db(secretPath, (db) => {
      if (tableExists(db, 'secret_locations')) {
        const sql =
          'SELECT provider, account_scope, conversation_key, provider_item_id, ' +
          'locator, title, names_releasable, detected_at FROM secret_locations';
        for (const s of db.all<SecretLocRow>(sql)) pushMapArr(secrets, itemGroupKey(s), s);
      }
    });
  }

  return {
    ledger,
    activeCopies,
    overrides,
    intents,
    unreadable,
    snifferBySubj,
    windowsByChunk,
    windowsBySubj,
    secrets,
  };
}

export function readV1StoreCopies(
  set: V1TierSet,
  sc: V1SidecarData,
  canCarry: boolean,
  compatibleModels: ReadonlySet<string> | undefined,
): { readonly groups: Map<string, StoreCopy[]>; readonly mediaVerdicts: Map<string, string[]> } {
  const mediaVerdicts = new Map<string, string[]>();
  const groups = new Map<string, StoreCopy[]>();

  for (const domain of DOMAIN_ORDER) {
    const dbPath = set.stores[domain];
    if (!dbPath) continue;
    withV1Db(dbPath, (db) => {
      if (!tableExists(db, 'items')) return;
      const runConn = new Map<string, string>();
      const embedMeta = new Map<string, number>();
      const embByChunk = new Map<
        number,
        { vec: Uint8Array; model: string; dim: number; hash: string; itemPk: number }
      >();
      const chunksByItem = new Map<number, RawChunk[]>();

      if (tableExists(db, 'sync_runs')) {
        for (const r of db.all<{ sync_run_id: string; connector_id: string }>(
          'SELECT sync_run_id, connector_id FROM sync_runs',
        )) {
          runConn.set(r.sync_run_id, r.connector_id);
        }
      }
      if (tableExists(db, 'media_judgments')) {
        for (const m of db.all<{ media_sha256: string; verdict: string }>(
          'SELECT media_sha256, verdict FROM media_judgments',
        )) {
          pushMapArr(mediaVerdicts, m.media_sha256, m.verdict);
        }
      }
      if (canCarry && compatibleModels && tableExists(db, 'embedding_models')) {
        const sql =
          "SELECT model_id, dimension FROM embedding_models WHERE embedding_backend = 'local'";
        for (const em of db.all<{ model_id: string; dimension: number }>(sql)) {
          if (compatibleModels.has(em.model_id)) embedMeta.set(em.model_id, em.dimension);
        }
      }
      if (canCarry && embedMeta.size > 0 && tableExists(db, 'chunk_embeddings')) {
        const sql =
          'SELECT chunk_pk, item_pk, model_id, content_hash, embedding FROM chunk_embeddings';
        for (const ce of db.all<{
          chunk_pk: number;
          item_pk: number;
          model_id: string;
          content_hash: string;
          embedding: Uint8Array;
        }>(sql)) {
          const dim = embedMeta.get(ce.model_id);
          if (
            dim !== undefined &&
            ce.embedding &&
            ce.embedding.byteLength === dim * Float32Array.BYTES_PER_ELEMENT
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
        }
      }
      if (tableExists(db, 'chunks')) {
        const mediaCols =
          columnExists(db, 'chunks', 'media_path') && columnExists(db, 'chunks', 'media_sha256')
            ? 'media_path, media_sha256'
            : 'NULL AS media_path, NULL AS media_sha256';
        const inputHashCol = columnExists(db, 'chunks', 'embedding_input_hash')
          ? 'embedding_input_hash'
          : 'NULL AS embedding_input_hash';
        const sql =
          `SELECT chunk_pk, item_pk, chunk_index, bounded_text, content_hash, ` +
          `${inputHashCol}, ${mediaCols} FROM chunks ORDER BY item_pk, chunk_index ASC`;
        for (const c of db.all<{
          chunk_pk: number;
          item_pk: number;
          chunk_index: number;
          bounded_text: string;
          content_hash: string;
          embedding_input_hash: string | null;
          media_path: string | null;
          media_sha256: string | null;
        }>(sql)) {
          const emb = embByChunk.get(c.chunk_pk);
          const ok =
            emb &&
            emb.itemPk === c.item_pk &&
            emb.hash === (c.embedding_input_hash ?? c.content_hash)
              ? emb
              : null;
          pushMapArr(chunksByItem, c.item_pk, {
            chunk_index: c.chunk_index,
            bounded_text: c.bounded_text,
            content_hash: c.content_hash,
            media_path: c.media_path,
            media_sha256: c.media_sha256,
            embedding: ok?.vec ?? null,
            embedding_model: ok?.model ?? null,
            embedding_dim: ok?.dim ?? null,
          });
        }
      }

      const convExpr = columnExists(db, 'items', 'normalized_conversation')
        ? 'normalized_conversation'
        : "COALESCE(provider_conversation_id, '')";
      const opt = (c: string, alias = c) =>
        columnExists(db, 'items', c) ? `${c} AS ${alias}` : `NULL AS ${alias}`;
      const sql =
        `SELECT item_pk, provider, account_scope, ${convExpr} AS conv, provider_item_id, ` +
        `title, locator_uri, mime_type, authored_at, fetched_at, indexed_at, trust_tier, ` +
        `tombstoned, ${opt('sync_run_id')}, ${opt('sender_id')}, ${opt('sender_label')}, ` +
        `${opt('sender_is_owner')}, ` +
        `${opt('source_scope_folder_keys_json', 'folder_keys_json')}, ` +
        `${opt('classification_labels_json', 'labels_json')} FROM items ORDER BY item_pk ASC`;

      for (const row of db.all<RawRow>(sql)) {
        const k = itemGroupKey(row);
        const anyRouted = (sc.ledger.get(k) ?? []).some((l) => l.routed === 1);
        const curSet = sc.activeCopies.get(k);
        const isSuperseded =
          row.tombstoned !== 1 && anyRouted && Boolean(curSet?.size && !curSet.has(domain));
        pushMapArr(groups, k, {
          domain,
          row,
          chunks: chunksByItem.get(row.item_pk) ?? [],
          connectorId: row.sync_run_id ? (runConn.get(row.sync_run_id) ?? null) : null,
          active: !isSuperseded,
        });
      }
    });
  }

  return { groups, mediaVerdicts };
}
