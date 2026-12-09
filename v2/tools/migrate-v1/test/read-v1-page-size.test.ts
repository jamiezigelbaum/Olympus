import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type { PageCounterResult } from './reader-page-counter.ts';
import {
  ACCOUNT,
  BODY,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  locationRow,
  makePaths,
  storeRows,
  storeStem,
  subjectHash,
  windowRow,
} from './reader-door-fixtures.ts';

const PAGE_SIZE = 2;
const IDS = Array.from({ length: 3 * PAGE_SIZE + 1 }, (_, index) => index + 1);
const TABLES = [
  'items',
  'sync_runs',
  'chunks',
  'embedding_models',
  'chunk_embeddings',
  'media_judgments',
  'tier_items',
  'tier_copies',
  'tier_overrides',
  'tier_write_intents',
  'sniffer_verdicts',
  'chunk_window_verdicts',
  'secret_locations',
  'extraction_jobs',
  'extraction_artifacts',
  'people_persons',
  'people_identities',
  'people_contact_cards',
  'people_corrections',
  'x_reconcile_completed_folders',
];

function plantPages(root: string) {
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
    tier_write_intents: items.map((item) => ({
      ...keyed(item),
      kind: 'content',
      created_at: TIMESTAMP,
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
        artifact_kind: 'page_text',
        chars: BODY.length,
        text_preview: BODY,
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

function prepareReader(dir: string, pageSize?: number) {
  const from = fileURLToPath(new URL('../src/read/', import.meta.url));
  cpSync(from, dir, { recursive: true });
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(
    realpathSync(fileURLToPath(new URL('../../../packages/', import.meta.url))),
    join(dir, 'node_modules', '@olympus'),
  );
  const sqlFile = join(dir, 'v1-sql.ts');
  const before = readFileSync(sqlFile, 'utf8');
  const open = /const db = (new BunSqlite\(target, \{ readonly: true, create: false \}\));/;
  expect(before).toMatch(open);
  const counter = JSON.stringify(new URL('./reader-page-counter.ts', import.meta.url).href);
  writeFileSync(
    sqlFile,
    `import { countV1Reads } from ${counter};\n${before.replace(open, 'const db = countV1Reads($1);')}`,
  );
  let changedCommonPageSize = false;
  if (pageSize !== undefined) {
    // At the red head only the IN-input slice is named. Once the reader owns a
    // common page size, change that constant instead, without changing output batching.
    const files = readdirSync(dir).filter((file) => file.endsWith('.ts'));
    const declarations = files.map((file) => ({
      file: join(dir, file),
      text: readFileSync(join(dir, file), 'utf8'),
    }));
    const constant = /\bconst V1_READ_PAGE_SIZE = [\d_]+\b/;
    const owner = declarations.find(({ text }) => constant.test(text));
    changedCommonPageSize = owner !== undefined;
    const file = owner?.file ?? join(dir, 'v1-sidecars.ts');
    const declaration = owner ? constant : /\bconst SQL_IN_SLICE = [\d_]+\b/;
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(declaration);
    writeFileSync(
      file,
      text.replace(declaration, (match) => match.replace(/[\d_]+$/, String(pageSize))),
    );
  }
  const entry = join(dir, 'read.ts');
  writeFileSync(
    entry,
    `
    import { createV1Reader } from './index.ts';
    import { runPageProbe } from ${counter};
    runPageProbe(createV1Reader);
  `,
  );
  return { entry, changedCommonPageSize };
}

test('SQL page size: all planted tables preserve the yield, and no SQLite read returns more than one page', () =>
  withTempDir('l8-sql-pages-', (dir) => {
    const paths = makePaths(dir);
    const { models, yieldedItemCount } = plantPages(paths.root);
    const defaultReader = prepareReader(join(dir, 'default-reader'));
    const smallReader = prepareReader(join(dir, 'small-reader'), PAGE_SIZE);
    const read = ({ entry }: ReturnType<typeof prepareReader>): PageCounterResult => {
      const deps = doorDeps(paths);
      deps.limits.PUSH_BATCH_MAX_ITEMS = IDS.length;
      const probe = spawnSync(process.execPath, [entry, JSON.stringify({ deps, models })], {
        encoding: 'utf8',
      });
      if (probe.error || probe.status !== 0) fail(probe.error?.message ?? probe.stderr);
      const result = JSON.parse(probe.stdout) as PageCounterResult;
      expect(result.items).toHaveLength(yieldedItemCount);
      return result;
    };

    const { reads: _defaultReads, ...baseline } = read(defaultReader);
    const { reads: measured, ...small } = read(smallReader);
    expect(small).toEqual(baseline);
    const reads = measured.flatMap(([sql, rows]) => {
      const table = /\bFROM\s+["`\[]?(\w+)/i.exec(sql)?.[1];
      return table && TABLES.includes(table) ? [{ table, rows }] : [];
    });
    expect(
      [...new Set(reads.filter(({ rows }) => rows > 0).map(({ table }) => table))].sort(),
    ).toEqual([...TABLES].sort());
    const oversized = TABLES.flatMap((table) => {
      const max = Math.max(
        0,
        ...reads.filter((read) => read.table === table).map(({ rows }) => rows),
      );
      return max > PAGE_SIZE ? [{ table, max }] : [];
    });
    expect(oversized).toEqual([]);
    expect(smallReader.changedCommonPageSize).toBe(true);
  }));
