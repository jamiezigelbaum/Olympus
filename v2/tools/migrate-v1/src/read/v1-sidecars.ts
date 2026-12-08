// Sidecar and store-copy SQLite loaders for a v1 tier set (strictly read-only).
// Wall 2: every side table joins through buildV1JoinKey(account, source, providerItemId, copy?).
// Wall 1: collects every row across every store and sidecar with zero filtering on level or state.

import type { V1TierSet, V1TrustDomainName } from './v1-sources.ts';
import { columnExists, tableExists, withV1Db } from './v1-sql.ts';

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
  conv: string;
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
export interface WindowVerdictRow {
  readonly subject_key: string;
  readonly content_hash: string;
  readonly window_index: number;
  readonly tier: string;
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
  readonly tierCopies: Map<string, TierCopyRow[]>;
  readonly currentContentCopies: Map<string, Set<V1TrustDomainName>>;
  readonly overrides: Map<string, OverrideEntry[]>;
  readonly intents: Map<string, string[]>;
  readonly snifferBySubj: Map<string, string[]>;
  readonly windowsByCopy: Map<string, Map<number, string[]>>;
  readonly windowsBySubj: Map<string, WindowVerdictRow[]>;
  readonly secrets: Map<string, SecretLocRow[]>;
}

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

const DOMAIN_ORDER: readonly V1TrustDomainName[] = ['public_safe', 'internal', 'secure_local'];
const itemKey = (r: {
  account_scope: string;
  provider: string;
  provider_item_id: string;
}): string => joinKey(r.account_scope, r.provider, r.provider_item_id);

export function pushMapArr<K, V>(map: Map<K, V[]>, key: K, val: V): void {
  const arr = map.get(key);
  if (arr) arr.push(val);
  else map.set(key, [val]);
}

export function readV1Sidecars(set: V1TierSet): V1SidecarData {
  const ledger = new Map<string, LedgerRow[]>();
  const tierCopies = new Map<string, TierCopyRow[]>();
  const currentContentCopies = new Map<string, Set<V1TrustDomainName>>();
  const overrides = new Map<string, OverrideEntry[]>();
  const intents = new Map<string, string[]>();
  const snifferBySubj = new Map<string, string[]>();
  const windowsByCopy = new Map<string, Map<number, string[]>>();
  const windowsBySubj = new Map<string, WindowVerdictRow[]>();
  const secrets = new Map<string, SecretLocRow[]>();

  for (const p of set.ledgerPaths) {
    withV1Db(p, (db) => {
      if (tableExists(db, 'tier_items')) {
        const opt = (c: string) => (columnExists(db, 'tier_items', c) ? c : `NULL AS ${c}`);
        const sql =
          `SELECT provider, account_scope, conversation_key, provider_item_id, metadata_tier, content_tier, ` +
          `${opt('target_metadata_tier')}, ${opt('target_content_tier')}, ${opt('stored_trust_domain')}, ` +
          `${opt('stored_trust_tier')}, decided_by, reasons_json, metadata_pending, content_pending, routed FROM tier_items`;
        for (const r of db.all<LedgerRow>(sql)) pushMapArr(ledger, itemKey(r), r);
      }
      if (tableExists(db, 'tier_copies')) {
        const sql =
          'SELECT provider, account_scope, conversation_key, provider_item_id, trust_domain, layers, copy_state FROM tier_copies';
        for (const c of db.all<TierCopyRow>(sql)) {
          const k = itemKey(c);
          pushMapArr(tierCopies, k, c);
          if (c.copy_state === 'current' && (c.layers === 'content' || c.layers === 'both')) {
            const s = currentContentCopies.get(k) ?? new Set<V1TrustDomainName>();
            s.add(c.trust_domain);
            currentContentCopies.set(k, s);
          }
        }
      }
      if (tableExists(db, 'tier_overrides')) {
        const sql =
          'SELECT provider, account_scope, conversation_key, provider_item_id, override_json FROM tier_overrides';
        for (const o of db.all<Keyed & { override_json: string }>(sql)) {
          const k = itemKey(o);
          try {
            const parsed = JSON.parse(o.override_json) as { kind?: string; tier?: string };
            if (parsed.kind === 'tier' && typeof parsed.tier === 'string') {
              pushMapArr(overrides, k, { row: o, tierRaw: parsed.tier, unreadable: false });
            } else if (parsed.kind !== 'not_secret') {
              pushMapArr(overrides, k, { row: o, tierRaw: null, unreadable: true });
            }
          } catch {
            pushMapArr(overrides, k, { row: o, tierRaw: null, unreadable: true });
          }
        }
      }
      if (tableExists(db, 'tier_write_intents')) {
        for (const w of db.all<Keyed & { kind: string }>(
          'SELECT provider, account_scope, conversation_key, provider_item_id, kind FROM tier_write_intents',
        ))
          pushMapArr(intents, itemKey(w), w.kind);
      }
    });
  }

  for (const p of set.snifferPaths) {
    withV1Db(p, (db) => {
      if (
        tableExists(db, 'sniffer_verdicts') &&
        columnExists(db, 'sniffer_verdicts', 'model_subject')
      ) {
        for (const v of db.all<{ model_subject: string; tier: string }>(
          'SELECT model_subject, tier FROM sniffer_verdicts WHERE model_subject IS NOT NULL',
        ))
          pushMapArr(snifferBySubj, v.model_subject, v.tier);
      }
      if (tableExists(db, 'chunk_window_verdicts')) {
        for (const w of db.all<WindowVerdictRow>(
          'SELECT subject_key, content_hash, window_index, tier FROM chunk_window_verdicts',
        )) {
          const wk = joinKey('', 'window', w.subject_key, w.content_hash);
          const byWin = windowsByCopy.get(wk) ?? new Map<number, string[]>();
          pushMapArr(byWin, w.window_index, w.tier);
          windowsByCopy.set(wk, byWin);
          pushMapArr(windowsBySubj, w.subject_key, w);
        }
      }
    });
  }

  for (const p of set.secretLocationsPaths) {
    withV1Db(p, (db) => {
      if (!tableExists(db, 'secret_locations')) return;
      const sql =
        'SELECT provider, account_scope, conversation_key, provider_item_id, locator, title, names_releasable, detected_at FROM secret_locations';
      for (const s of db.all<SecretLocRow>(sql)) pushMapArr(secrets, itemKey(s), s);
    });
  }

  return {
    ledger,
    tierCopies,
    currentContentCopies,
    overrides,
    intents,
    snifferBySubj,
    windowsByCopy,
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
        for (const em of db.all<{ model_id: string; dimension: number }>(
          "SELECT model_id, dimension FROM embedding_models WHERE embedding_backend = 'local'",
        ))
          if (compatibleModels.has(em.model_id)) embedMeta.set(em.model_id, em.dimension);
      }
      if (canCarry && embedMeta.size > 0 && tableExists(db, 'chunk_embeddings')) {
        for (const ce of db.all<EmbRow>(
          'SELECT chunk_pk, item_pk, model_id, content_hash, embedding FROM chunk_embeddings',
        )) {
          const dim = embedMeta.get(ce.model_id);
          if (
            dim !== undefined &&
            ce.embedding &&
            ce.embedding.byteLength === dim * Float32Array.BYTES_PER_ELEMENT
          ) {
            const vec = new Uint8Array(
              ce.embedding.buffer,
              ce.embedding.byteOffset,
              ce.embedding.byteLength,
            );
            embByChunk.set(ce.chunk_pk, {
              vec,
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
        const hashCol = columnExists(db, 'chunks', 'embedding_input_hash')
          ? 'embedding_input_hash'
          : 'NULL AS embedding_input_hash';
        const sql = `SELECT chunk_pk, item_pk, chunk_index, bounded_text, content_hash, ${hashCol}, ${mediaCols} FROM chunks ORDER BY item_pk, chunk_index ASC`;
        for (const c of db.all<ChunkRow>(sql)) {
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
        `SELECT item_pk, provider, account_scope, ${convExpr} AS conv, provider_item_id, title, locator_uri, ` +
        `mime_type, authored_at, fetched_at, indexed_at, trust_tier, tombstoned, ${opt('sync_run_id')}, ` +
        `${opt('sender_id')}, ${opt('sender_label')}, ${opt('sender_is_owner')}, ` +
        `${opt('source_scope_folder_keys_json', 'folder_keys_json')}, ${opt('classification_labels_json', 'labels_json')} FROM items ORDER BY item_pk ASC`;
      for (const row of db.all<RawRow>(sql)) {
        const k = itemKey(row);
        const anyRouted = (sc.ledger.get(k) ?? []).some((l) => l.routed === 1);
        const curSet = sc.currentContentCopies.get(k);
        const active = !(
          row.tombstoned !== 1 &&
          anyRouted &&
          Boolean(curSet?.size && !curSet.has(domain))
        );
        const connectorId = row.sync_run_id ? (runConn.get(row.sync_run_id) ?? null) : null;
        pushMapArr(groups, k, {
          domain,
          row,
          chunks: chunksByItem.get(row.item_pk) ?? [],
          connectorId,
          active,
        });
      }
    });
  }
  return { groups, mediaVerdicts };
}
