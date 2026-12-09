import { join } from 'node:path';

import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import { encodeFloat32Vector } from '../../../proving-ground/archive/util.ts';
import {
  V1_DOMAINS,
  V1_SNIFFER_TIERS,
  V1_TIERS,
} from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Extraction,
  writeV1Ledger,
  writeV1People,
  writeV1SecretLocations,
  writeV1Sniffer,
  writeV1Store,
  writeV1XReconcile,
} from '../../../proving-ground/archive/v1-writer.ts';
import {
  ACCOUNT,
  BODY,
  TIMESTAMP,
  keyed,
  ledgerRow,
  locationRow,
  storeRows,
  storeStem,
  subjectHash,
  windowRow,
} from './reader-door-fixtures.ts';

export const PAGE_SIZE = 2;
export const IDS = Array.from({ length: 3 * PAGE_SIZE + 1 }, (_, index) => index + 1);
export function plantPages(root: string) {
  const source = 'x.bookmarks';
  const stem = storeStem(root, V1_DOMAINS.internal, source);
  const items = IDS.map((n) => ({ id: 'shared-item', provider: 'x', account: `${ACCOUNT}-${n}` }));
  const secrets = IDS.map((n) => ({
    id: 'shared-secret-location',
    provider: 'x',
    account: `${ACCOUNT}-${n}`,
  }));
  const stores = items.map((item, index) => storeRows(item, index === 0 ? '' : BODY, index + 1));
  // Fan-out on a single lookup key is larger than a page even with a one-key IN list.
  const chunks = IDS.flatMap((n) =>
    IDS.map((m) => {
      const text = `${BODY} ${n}/${m}`;
      return {
        chunk_pk: n * IDS.length + m,
        item_pk: n,
        chunk_index: m - 1,
        bounded_text: text,
        content_hash: sha256Hex(text),
        indexed_at: TIMESTAMP,
        media_sha256: `media-${n}-${m}`,
      };
    }),
  ).filter((chunk) => chunk.item_pk !== 1);
  const models = IDS.map((n) => `synthetic-model-${n}`);
  const vector = encodeFloat32Vector(new Float32Array([1, 0]));
  writeV1Store(`${stem}.sqlite`, {
    sync_runs: stores.flatMap((rows) => rows.sync_runs),
    items: stores.flatMap((rows, index) =>
      rows.items.map((row) => ({
        ...row,
        source_scope_folder_keys_json: JSON.stringify([`folder-${index + 1}`]),
      })),
    ),
    chunks,
    embedding_models: models.map((model_id) => ({
      model_id,
      provider: 'fixture',
      dimension: 2,
      embedding_backend: 'local',
      embedding_epoch: 'fixture',
      cloud_embedding_eligible: 0,
      created_at: TIMESTAMP,
    })),
    chunk_embeddings: chunks.flatMap(({ chunk_pk, item_pk, content_hash }) =>
      models.map((model_id) => ({
        chunk_pk,
        item_pk,
        content_hash,
        model_id,
        embedding: vector,
        embedded_at: TIMESTAMP,
      })),
    ),
    media_judgments: chunks.map(({ media_sha256 }) => ({
      media_sha256,
      verdict: 'ordinary',
      judge_id: 'fixture',
      judged_at: TIMESTAMP,
    })),
  });
  writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
    tier_items: items.map(ledgerRow),
    tier_copies: items.flatMap((item) =>
      IDS.map((n) => ({
        ...keyed(item),
        corpus_id: `copy-${n}`,
        trust_domain: V1_DOMAINS.internal,
        layers: 'both',
        copy_state: n === 1 ? 'current' : 'superseded',
        updated_at: TIMESTAMP,
      })),
    ),
    tier_overrides: items.map((item) => ({
      ...keyed(item),
      override_json: JSON.stringify({ kind: 'tier', tier: V1_TIERS.low }),
      set_at: TIMESTAMP,
    })),
    // v1-archive: src/workers/classification/tier-ledger.ts:6828.
    tier_write_intents: items.map((item) => ({
      ...keyed(item),
      kind: 'content',
      written_at: TIMESTAMP,
    })),
  });
  writeV1Sniffer(`${stem}.tier-sniffer.sqlite`, {
    sniffer_verdicts: items.flatMap((item) =>
      IDS.map((n) => ({
        material_hash: `${item.account}-${n}`,
        model_id: models[0]!,
        prompt_version: 'fixture',
        map_revision: 'fixture',
        tier: V1_SNIFFER_TIERS.low,
        category: 'fixture',
        confidence: 1,
        decided_at: TIMESTAMP,
        model_subject: subjectHash(item),
      })),
    ),
    chunk_window_verdicts: chunks.map((chunk) =>
      windowRow(items[chunk.item_pk - 1]!, chunk.bounded_text, V1_TIERS.low, 'fixture'),
    ),
  });
  writeV1SecretLocations(`${stem}.secret-locations.sqlite`, {
    secret_locations: secrets.map((item) => locationRow(item, 0)),
  });
  const jobs = items.flatMap((item) =>
    IDS.map((n) => {
      const { conversation_key: _unused, ...keys } = keyed(item);
      const id = `${item.account}/job-${n}`;
      return {
        ...keys,
        job_id: id,
        corpus_id: id,
        local_item_id: item.id,
        approved_scope_key: 'scope',
        extractor_kind: 'ocr',
        extractor_version: 'fixture',
        policy_decision: 'allow',
        status: 'completed',
        created_at: TIMESTAMP,
        updated_at: TIMESTAMP,
      };
    }),
  );
  writeV1Extraction(join(root, 'file-extraction-jobs.sqlite'), {
    extraction_jobs: jobs,
    extraction_artifacts: jobs.flatMap(({ job_id, corpus_id, local_item_id }) =>
      IDS.map((n) => ({
        job_id,
        corpus_id,
        local_item_id,
        artifact_index: n,
        extractor_kind: 'ocr',
        extractor_version: 'fixture',
        // v1-archive: src/workers/file-extraction/types.ts:274-280.
        artifact_kind: 'page',
        chars: BODY.length,
        derived_at: TIMESTAMP,
      })),
    ),
  });
  writeV1People(join(root, 'people-index.sqlite'), {
    people_persons: IDS.map((n) => ({
      person_id: `person-${n}`,
      display_name: `Person ${n}`,
      is_owner: 0,
      name_shareable: 0,
      item_count: 1,
      linked_by_json: '[]',
    })),
    people_identities: IDS.map((n) => ({
      identity_key: `identity-${n}`,
      person_id: `person-${n}`,
      provider: 'x',
      keys_json: '[]',
      names_json: '[]',
      is_owner: 0,
      item_count: 1,
    })),
    people_contact_cards: IDS.map((n) => ({
      card_id: `card-${n}`,
      keys_json: '[]',
      updated_at: TIMESTAMP,
    })),
    people_corrections: IDS.map((n) => ({
      correction_id: n,
      kind: 'rename',
      identity_a: `identity-${n}`,
      name: `Renamed ${n}`,
      created_at: TIMESTAMP,
    })),
  });
  writeV1XReconcile(join(root, 'sources', source, '1', 'raw', 'x-reconcile.sqlite'), {
    x_reconcile_completed_folders: IDS.map((n) => ({
      account_id: items[(n - 1) % items.length]!.account,
      folder_id: `folder-${n}`,
      name: `Folder ${n}`,
      ordinal: n,
    })),
  });
  return { models: models.slice(0, 1), yieldedItemCount: items.length + secrets.length };
}
