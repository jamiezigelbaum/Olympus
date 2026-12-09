import { readFileSync, readdirSync } from 'node:fs';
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
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  ACCOUNT,
  BODY,
  MODEL,
  OTHER_ACCOUNT,
  TIMESTAMP,
  keyed,
  ledgerRow,
  locationRow,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  subjectHash,
  windowRow,
  yieldedItem,
} from './reader-door-fixtures.ts';
import { collectPeople } from './reader-page-counter.ts';

const first = { id: 'same-provider-id', provider: 'x' };
const second = { ...first, account: OTHER_ACCOUNT };
const OTHER_BODY = 'Content belonging to the other account.';
const SOURCE = 'x.bookmarks';
const SHARED_MEDIA = sha256Hex('media copied to both accounts');

type Fixture = ReturnType<typeof makeFixture>;
function makeFixture(dir: string, table: string) {
  const paths = makePaths(dir);
  const primary = storeStem(paths.root, V1_DOMAINS.internal, SOURCE);
  const other = storeStem(paths.root, V1_DOMAINS.publicSafe, SOURCE);
  const firstRows =
    table === 'extraction_artifacts'
      ? storeRows(first, BODY, 1, undefined, 'application/pdf')
      : storeRows(first, BODY);
  writeV1Store(
    `${primary}.sqlite`,
    table === 'media_judgments'
      ? {
          ...firstRows,
          chunks: firstRows.chunks.map((row) => ({ ...row, media_sha256: SHARED_MEDIA })),
          media_judgments: [
            {
              media_sha256: SHARED_MEDIA,
              verdict: 'ordinary',
              judge_id: MODEL,
              judged_at: TIMESTAMP,
            },
          ],
        }
      : firstRows,
  );
  // Local SQLite IDs also collide when they come from different files.
  const mime = table === 'chunks' ? 'audio/wav' : 'application/pdf';
  writeV1Store(
    `${other}.sqlite`,
    storeRows(second, table === 'extraction_artifacts' ? OTHER_BODY : '', 1, undefined, mime),
  );
  writeV1Ledger(`${primary}.tier-ledger.sqlite`, { tier_items: [ledgerRow(first)] });
  return { paths, primary, other };
}

function addJob({ paths }: Fixture, status: string, subject = second, body = OTHER_BODY) {
  const { conversation_key: _conversation, ...keys } = keyed(subject);
  const jobId = `ocr-${keys.account_scope}`;
  writeV1Extraction(join(paths.root, 'file-extraction-jobs.sqlite'), {
    extraction_jobs: [
      {
        job_id: jobId,
        ...keys,
        corpus_id: jobId,
        local_item_id: subject.id,
        approved_scope_key: 'other-scope',
        extractor_kind: 'ocr',
        extractor_version: 'fixture',
        policy_decision: 'allow',
        status,
        last_error_kind: 'other-error',
        created_at: TIMESTAMP,
        updated_at: TIMESTAMP,
      },
    ],
    extraction_artifacts: [
      {
        corpus_id: jobId,
        local_item_id: subject.id,
        job_id: jobId,
        artifact_index: 0,
        extractor_kind: 'ocr',
        extractor_version: 'fixture',
        artifact_kind: 'ocr_text',
        chars: body.length,
        derived_at: TIMESTAMP,
      },
    ],
  });
}

const cases = {
  sync_runs: ({ other }: Fixture) => {
    writeV1Store(`${other}.sqlite`, {
      sync_runs: [
        {
          sync_run_id: `run-${ACCOUNT}-1`,
          corpus_id: 'other-corpus',
          connector_id: 'x_bookmarks_archive',
          status: 'completed',
          started_at: TIMESTAMP,
        },
      ],
    });
  },
  chunks: ({ other }: Fixture) => {
    writeV1Store(`${other}.sqlite`, { chunks: storeRows(second, OTHER_BODY).chunks });
  },
  tier_items: ({ primary }: Fixture) => {
    writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
      tier_items: [{ ...ledgerRow(second), content_tier: V1_TIERS.secret }],
    });
  },
  tier_copies: ({ primary }: Fixture) => {
    writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
      tier_copies: [
        {
          ...keyed(second),
          corpus_id: 'other-corpus',
          trust_domain: V1_DOMAINS.secureLocal,
          layers: 'both',
          copy_state: 'current',
          updated_at: TIMESTAMP,
        },
      ],
    });
  },
  tier_overrides: ({ primary }: Fixture) => {
    writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
      tier_overrides: [
        {
          ...keyed(second),
          override_json: JSON.stringify({ kind: 'tier', tier: V1_TIERS.secret }),
          set_at: TIMESTAMP,
        },
      ],
    });
  },
  // v1-archive: src/workers/classification/tier-ledger.ts:6828.
  tier_write_intents: ({ primary }: Fixture) => {
    writeV1Ledger(`${primary}.tier-ledger.sqlite`, {
      // v1-archive: src/workers/classification/tier-ledger.ts:6828.
      tier_write_intents: [{ ...keyed(second), kind: 'secret', written_at: TIMESTAMP }],
    });
  },
  sniffer_verdicts: ({ primary }: Fixture) => {
    writeV1Sniffer(`${primary}.tier-sniffer.sqlite`, {
      sniffer_verdicts: [
        {
          material_hash: 'other-material',
          model_id: MODEL,
          prompt_version: 'fixture',
          map_revision: 'fixture',
          tier: V1_SNIFFER_TIERS.high,
          category: 'fixture',
          confidence: 1,
          decided_at: TIMESTAMP,
          model_subject: subjectHash(second),
        },
      ],
    });
  },
  chunk_window_verdicts: ({ primary }: Fixture) => {
    writeV1Sniffer(`${primary}.tier-sniffer.sqlite`, {
      chunk_window_verdicts: [windowRow(second, BODY, V1_TIERS.secret, 'first')],
    });
  },
  secret_locations: ({ primary }: Fixture) => {
    writeV1SecretLocations(`${primary}.secret-locations.sqlite`, {
      secret_locations: [locationRow(second, 1)],
    });
  },
  media_judgments: ({ other }: Fixture) => {
    writeV1Store(`${other}.sqlite`, {
      chunks: storeRows(second, OTHER_BODY).chunks.map((row) => ({
        ...row,
        media_sha256: SHARED_MEDIA,
      })),
      media_judgments: [
        { media_sha256: SHARED_MEDIA, verdict: 'sensitive', judge_id: MODEL, judged_at: TIMESTAMP },
      ],
    });
  },
  extraction_jobs: (fixture: Fixture) => addJob(fixture, 'failed_terminal'),
  extraction_artifacts: (fixture: Fixture) => addJob(fixture, 'completed'),
  embedding_models: ({ other }: Pick<Fixture, 'other'>) => {
    writeV1Store(`${other}.sqlite`, {
      embedding_models: [
        {
          model_id: MODEL,
          provider: 'fixture',
          dimension: 2,
          embedding_backend: 'local',
          embedding_epoch: 'fixture',
          cloud_embedding_eligible: 0,
          created_at: TIMESTAMP,
        },
      ],
    });
  },
  chunk_embeddings: ({ other }: Fixture) => {
    cases.embedding_models({ other });
    const vector = new Float32Array([1, 0]);
    writeV1Store(`${other}.sqlite`, {
      chunks: storeRows(second, BODY).chunks,
      chunk_embeddings: [
        {
          chunk_pk: 1,
          item_pk: 1,
          model_id: MODEL,
          content_hash: sha256Hex(BODY),
          embedding: encodeFloat32Vector(vector),
          embedded_at: TIMESTAMP,
        },
      ],
    });
  },
  people_persons: ({ paths }: Fixture) => {
    writeV1People(join(paths.root, 'people-index.sqlite'), {
      people_persons: [
        {
          person_id: 'other-person',
          display_name: 'Other Person',
          is_owner: 0,
          name_shareable: 0,
          item_count: 1,
          linked_by_json: '[]',
        },
      ],
    });
  },
  people_identities: ({ paths }: Fixture) => {
    writeV1People(join(paths.root, 'people-index.sqlite'), {
      people_identities: [
        {
          identity_key: `${OTHER_ACCOUNT}:archive-sender`,
          provider: second.provider,
          sender_id: 'archive-sender',
          sender_label: 'Other Sender',
          person_id: 'other-person',
          keys_json: '[]',
          names_json: '[]',
          is_owner: 0,
          item_count: 1,
          corpus_ids_json: '["other-corpus"]',
        },
      ],
    });
  },
  people_contact_cards: ({ paths }: Fixture) => {
    writeV1People(join(paths.root, 'people-index.sqlite'), {
      people_contact_cards: [
        {
          card_id: `${OTHER_ACCOUNT}:archive-sender`,
          name: 'Other Contact',
          keys_json: '[]',
          updated_at: TIMESTAMP,
        },
      ],
    });
  },
  people_corrections: ({ paths }: Fixture) => {
    writeV1People(join(paths.root, 'people-index.sqlite'), {
      people_corrections: [
        {
          kind: 'rename',
          identity_a: `${OTHER_ACCOUNT}:archive-sender`,
          name: 'Other Correction',
          corpus_ids_json: '["other-corpus"]',
          created_at: TIMESTAMP,
        },
      ],
    });
  },
  x_reconcile_completed_folders: ({ paths }: Fixture) => {
    writeV1XReconcile(join(paths.root, 'sources', SOURCE, '1', 'raw', 'x-reconcile.sqlite'), {
      x_reconcile_completed_folders: [
        {
          account_id: OTHER_ACCOUNT,
          folder_id: 'archive-folder',
          name: 'Other Folder',
          ordinal: 0,
        },
      ],
    });
  },
};

test('Wall 2: every reader table has a collision fixture', () => {
  const dir = new URL('../src/read/', import.meta.url);
  const tables = readdirSync(dir)
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) => {
      const source = readFileSync(new URL(file, dir), 'utf8');
      return Array.from(source.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/g), (match) => match[1]!).filter(
        (table) => table !== 'sqlite_master' && table !== 'pragma_table_info',
      );
    });
  // The baseline already puts colliding primary items into separate stores.
  expect([...new Set(tables)].sort()).toEqual(['items', ...Object.keys(cases)].sort());
});

for (const [table, plant] of Object.entries(cases)) {
  test(`Wall 2: a second account in ${table} leaves the first account's batch byte-identical`, () =>
    withTempDir('l8-join-collision-', (dir) => {
      const fixture = makeFixture(dir, table);
      const read = () =>
        readFixture(fixture.paths, {
          carryVectors: true,
          compatibleEmbeddingModels: new Set([MODEL]),
        });
      const before = yieldedItem(read(), first.id).envelope;
      plant(fixture);
      const snapshot = read();
      const after = yieldedItem(snapshot, first.id).envelope;
      expect(JSON.stringify(after)).toBe(JSON.stringify(before));
      if (table === 'extraction_artifacts') {
        expect(Boolean(Reflect.get(yieldedItem(snapshot, first.id).settlement, 'ocr'))).toBe(false);
        expect(Reflect.get(yieldedItem(snapshot, second.id, OTHER_ACCOUNT).settlement, 'ocr')).toBe(
          true,
        );
      }
      if (table === 'chunks') {
        expect(yieldedItem(snapshot, second.id, OTHER_ACCOUNT).item.body_text).toBe(OTHER_BODY);
      }
      if (table === 'people_corrections') {
        expect(collectPeople(snapshot).corrections.map(({ identityA }) => identityA)).toEqual([
          `${OTHER_ACCOUNT}:archive-sender`,
        ]);
      }
    }));
}

test('Wall 2: adding OCR for another account preserves the first account OCR flag', () =>
  withTempDir('l8-ocr-collision-', (dir) => {
    const fixture = makeFixture(dir, 'extraction_artifacts');
    addJob(fixture, 'completed', { ...first, account: ACCOUNT }, BODY);
    const before = yieldedItem(readFixture(fixture.paths), first.id).envelope;
    expect(before.batch.items[0]?.body_text).toBe(BODY);
    cases.extraction_artifacts(fixture);
    const after = readFixture(fixture.paths);
    expect(Reflect.get(yieldedItem(after, second.id, OTHER_ACCOUNT).settlement, 'ocr')).toBe(true);
    expect(Reflect.get(yieldedItem(after, first.id).settlement, 'ocr')).toBe(true);
    expect(JSON.stringify(yieldedItem(after, first.id).envelope)).toBe(JSON.stringify(before));
  }));
