import assert from 'node:assert/strict';
import { copyFileSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { afterEach, beforeEach, expect, makeTempDir, test } from '../../testkit.ts';
import { join } from 'node:path';
import { sha256Hex, subjectKey } from './formats.ts';
import { V1_DOMAINS, V1_SNIFFER_TIERS, V1_TIERS, V1_TRUST } from './v1-names.ts';
import {
  readV1FixtureRows,
  writeV1Extraction,
  writeV1Ledger,
  writeV1NamedFile,
  writeV1OwnerConfig,
  writeV1People,
  writeV1Root,
  writeV1SecretLocations,
  writeV1Sniffer,
  writeV1Store,
  writeV1WalSnapshot,
  writeV1XReconcile,
} from './v1-writer.ts';

let temp: Awaited<ReturnType<typeof makeTempDir>>;
let root: string;
beforeEach(async () => {
  temp = await makeTempDir('olympus-v1-writer-');
  root = writeV1Root(join(temp.dir, 'archive'));
});
afterEach(() => temp.cleanup());

function assertRows(actual: readonly unknown[], expected: readonly unknown[]): void {
  expect(actual).toHaveLength(expected.length);
  assert.partialDeepStrictEqual(actual, expected);
}

const ts = '2026-12-08T12:00:00Z';
const key = {
  provider: 'local_files',
  account_scope: 'account-a',
  conversation_key: 'folder-a',
  provider_item_id: 'same-id',
};
const run = {
  sync_run_id: 'run-a',
  corpus_id: 'corpus-a',
  connector_id: 'files',
  status: 'completed',
  started_at: ts,
};
const item = {
  provider: key.provider,
  account_scope: key.account_scope,
  provider_item_id: key.provider_item_id,
  provider_conversation_id: key.conversation_key,
  local_item_id: 'file-a',
  family: 'file',
  mime_type: 'text/plain',
  fetched_at: ts,
  indexed_at: ts,
  sync_run_id: run.sync_run_id,
  trust_tier: V1_TRUST[V1_DOMAINS.internal],
};
const storePath = (root: string, suffix: string, domain: string = V1_DOMAINS.internal) =>
  join(root, 'sources', 'local.files', '1', 'stores', `${domain}${suffix}.sqlite`);

test('writes full stores with account collisions, distinct copy text, vectors and media judgments', () => {
  const text = 'a  transcript with OCR';
  const contentHash = sha256Hex(text);
  const bytes = new Uint8Array(new Float32Array([0.5, 0.5]).buffer);
  const chunk = {
    chunk_pk: 1,
    item_pk: 1,
    chunk_index: 0,
    bounded_text: text,
    content_hash: contentHash,
    indexed_at: ts,
    media_sha256: 'photo-a',
  };
  const path = writeV1Store(storePath(root, ''), {
    sync_runs: [run],
    items: [
      { ...item, item_pk: 1 },
      { ...item, item_pk: 2, account_scope: 'account-b' },
    ],
    chunks: [chunk],
    embedding_models: [
      {
        model_id: 'fixture-embedding',
        provider: 'fixture',
        dimension: 2,
        embedding_backend: 'local',
        embedding_epoch: 'fixture',
        cloud_embedding_eligible: 0,
        created_at: ts,
      },
    ],
    chunk_embeddings: [
      {
        chunk_pk: 1,
        model_id: 'fixture-embedding',
        item_pk: 1,
        content_hash: 'stale-hash',
        embedding: bytes,
        embedded_at: ts,
      },
    ],
    media_judgments: [
      { media_sha256: 'photo-a', verdict: 'sensitive', judge_id: 'fixture-judge', judged_at: ts },
    ],
  });
  const legacy = writeV1Store(join(root, 'whatsapp-live', 'connector-store.db'), {
    sync_runs: [run],
    items: [{ ...item, item_pk: 1 }],
    chunks: [{ ...chunk, bounded_text: 'older copy', content_hash: sha256Hex('older copy') }],
  });
  assertRows(readV1FixtureRows(path, 'items'), [
    {
      account_scope: 'account-a',
      normalized_conversation: 'folder-a',
      provider_item_id: 'same-id',
    },
    {
      account_scope: 'account-b',
      normalized_conversation: 'folder-a',
      provider_item_id: 'same-id',
    },
  ]);
  assertRows(readV1FixtureRows(path, 'chunks'), [chunk]);
  assertRows(readV1FixtureRows(legacy, 'chunks'), [{ bounded_text: 'older copy' }]);
  assertRows(readV1FixtureRows(path, 'chunk_embeddings'), [
    { content_hash: 'stale-hash', embedding: bytes },
  ]);
  assertRows(readV1FixtureRows(path, 'media_judgments'), [{ verdict: 'sensitive' }]);
});

test('writes ledger claims, both copy states, manual choices and write intents independently', () => {
  const row = {
    ...key,
    family: 'file',
    metadata_tier: V1_TIERS.low,
    content_tier: V1_TIERS.mid,
    decided_by: 'owner_rule',
    reasons_json: '[]',
    engine_version: 'fixture',
    map_revision: 'fixture',
    decided_at: ts,
    target_content_tier: V1_TIERS.secret,
    metadata_pending: 1,
  };
  const copy = { ...key, layers: 'both', updated_at: ts };
  const choice = {
    ...key,
    override_json: JSON.stringify({ kind: 'tier', tier: V1_TIERS.low }),
    set_at: ts,
  };
  const intent = { ...key, kind: 'secret', created_at: ts };
  const path = writeV1Ledger(storePath(root, '.tier-ledger'), {
    tier_items: [row],
    tier_copies: [
      { ...copy, corpus_id: 'corpus-a', trust_domain: V1_DOMAINS.internal, copy_state: 'current' },
      {
        ...copy,
        corpus_id: 'corpus-b',
        trust_domain: V1_DOMAINS.secureLocal,
        copy_state: 'superseded',
      },
    ],
    tier_overrides: [choice],
    tier_write_intents: [intent],
  });
  const second = { ...row, account_scope: 'account-b', decided_by: 'override' };
  writeV1Ledger(path, { tier_items: [second] });
  assertRows(readV1FixtureRows(path, 'tier_items'), [row, second]);
  assertRows(readV1FixtureRows(path, 'tier_copies'), [
    { copy_state: 'current' },
    { copy_state: 'superseded' },
  ]);
  assertRows(readV1FixtureRows(path, 'tier_overrides'), [choice]);
  assertRows(readV1FixtureRows(path, 'tier_write_intents'), [intent]);
});

test('writes sniffer claims and conflicting window versions under the v1 subject key', () => {
  const subject = subjectKey(
    key.provider,
    key.account_scope,
    key.conversation_key,
    key.provider_item_id,
  );
  const window = {
    subject_key: subject,
    content_hash: 'body-a',
    material_hash: 'window-a',
    window_index: 0,
  };
  const verdict = {
    material_hash: 'excerpt-a',
    model_id: 'fixture-a',
    prompt_version: 'a',
    map_revision: 'a',
    tier: V1_SNIFFER_TIERS.high,
    category: 'fixture',
    confidence: 1,
    decided_at: ts,
    content_hash: 'body-a',
    model_subject: subject,
  };
  const windows = [
    { ...window, model_id: 'fixture-a', prompt_version: 'a', tier: V1_TIERS.low },
    { ...window, model_id: 'fixture-b', prompt_version: 'b', tier: V1_TIERS.secret },
  ];
  const path = writeV1Sniffer(storePath(root, '.tier-sniffer'), {
    sniffer_verdicts: [verdict],
    chunk_window_verdicts: windows,
  });
  assertRows(readV1FixtureRows(path, 'sniffer_verdicts'), [verdict]);
  assertRows(readV1FixtureRows(path, 'chunk_window_verdicts'), windows);
});

test('writes Secret location marks including names releasable', () => {
  const location = {
    ...key,
    title: 'Synthetic title',
    locator: '/synthetic/file',
    names_releasable: 1,
    finding_kinds_json: '[]',
    detected_at: ts,
  };
  const path = writeV1SecretLocations(storePath(root, '.secret-locations', V1_DOMAINS.publicSafe), {
    secret_locations: [location],
  });
  assertRows(readV1FixtureRows(path, 'secret_locations'), [location]);
});

test('writes archived extraction jobs and artifacts for colliding account item IDs', () => {
  const job = {
    job_id: 'job-a',
    corpus_id: 'corpus-a',
    provider: key.provider,
    account_scope: key.account_scope,
    provider_item_id: key.provider_item_id,
    local_item_id: 'same-local-id',
    approved_scope_key: 'scope-a',
    extractor_kind: 'ocr',
    extractor_version: 'v1',
    policy_decision: 'allow',
    status: 'completed',
    created_at: ts,
    updated_at: ts,
  };
  const failure = {
    ...job,
    job_id: 'job-b',
    corpus_id: 'corpus-b',
    account_scope: 'account-b',
    status: 'failed_terminal',
    last_error_kind: 'corrupt_pdf',
  };
  const artifact = {
    corpus_id: job.corpus_id,
    local_item_id: job.local_item_id,
    job_id: job.job_id,
    extractor_kind: job.extractor_kind,
    extractor_version: job.extractor_version,
    artifact_index: 0,
    artifact_kind: 'page_text',
    chars: 2,
    derived_at: ts,
  };
  const path = writeV1Extraction(join(root, 'file-extraction-jobs.sqlite'), {
    extraction_jobs: [job, failure],
    extraction_artifacts: [artifact],
  });
  assertRows(readV1FixtureRows(path, 'extraction_jobs'), [job, failure]);
  const [readArtifact] = readV1FixtureRows(path, 'extraction_artifacts');
  assert.partialDeepStrictEqual(readArtifact, artifact);
  expect(Object.hasOwn(readArtifact!, 'text_preview')).toBe(false);
  const withPreview = { ...artifact, artifact_index: 1, text_preview: 'Synthetic OCR text.' };
  const anotherPreview = { ...withPreview, artifact_index: 2 };
  writeV1Extraction(path, { extraction_artifacts: [withPreview] });
  writeV1Extraction(path, { extraction_artifacts: [anotherPreview] });
  const previews = readV1FixtureRows(path, 'extraction_artifacts');
  expect(previews.map(({ text_preview }) => text_preview)).toEqual([
    null,
    withPreview.text_preview,
    anotherPreview.text_preview,
  ]);
});

test('writes people corrections with their corpus references', () => {
  const correction = {
    kind: 'rename',
    identity_a: 'sender-a',
    name: 'Zoë',
    created_at: ts,
    corpus_ids_json: '["corpus-a"]',
  };
  const path = writeV1People(join(root, 'people-index.sqlite'), {
    people_corrections: [correction],
  });
  assertRows(readV1FixtureRows(path, 'people_corrections'), [correction]);
});

test('writes X reconcile folders keyed by account and folder ID', () => {
  const rows = [
    { account_id: 'account-a', folder_id: 'same-id', name: 'Wood', ordinal: 0 },
    { account_id: 'account-b', folder_id: 'same-id', name: 'Clay', ordinal: 0 },
  ];
  const path = writeV1XReconcile(
    join(root, 'sources', 'x.bookmarks', '1', 'raw', 'x-reconcile.sqlite'),
    {
      x_reconcile_completed_folders: rows,
    },
  );
  assertRows(readV1FixtureRows(path, 'x_reconcile_completed_folders'), rows);
});

test('writes a WAL snapshot with a row absent from the checkpoint and no shared-memory file', () => {
  const { dbPath, walPath } = writeV1WalSnapshot(
    storePath(root, ''),
    {
      sync_runs: [run],
      items: [item],
    },
    { items: [{ ...item, provider_item_id: 'wal-only' }] },
  );
  expect(existsSync(walPath)).toBe(true);
  expect(existsSync(`${dbPath}-shm`)).toBe(false);
  const checkpoint = join(root, 'checkpoint.sqlite');
  copyFileSync(dbPath, checkpoint);
  assertRows(readV1FixtureRows(checkpoint, 'items'), [{ provider_item_id: 'same-id' }]);
  copyFileSync(walPath, `${checkpoint}-wal`);
  assertRows(readV1FixtureRows(checkpoint, 'items'), [
    { provider_item_id: 'same-id' },
    { provider_item_id: 'wal-only' },
  ]);
});

test('writes owner config with same-match distinct rules, privacy rules, and source settings', () => {
  const cfg = join(root, '.olympus');
  const rule = { match: { chat: 'studio' }, tier: V1_TIERS.mid, strength: 'force' };
  const cases = [
    [
      'tier-rules.json',
      {
        schemaVersion: 1,
        rules: [
          { ...rule, id: 'a' },
          { ...rule, id: 'b' },
        ],
      },
    ],
    ['privacy.json', { schemaVersion: 1, rules: [{ kind: 'chat', key: 'studio' }] }],
    ['chat-floors.json', { floors: [{ chat: 'studio', tier: V1_TIERS.secret }] }],
    ['mail-source-scopes.json', { mail_scope: { always_private_senders: ['@synthetic.example'] } }],
  ] as const;
  for (const [name, doc] of cases) {
    const path = writeV1OwnerConfig(cfg, name, doc);
    expect(path).toBe(join(cfg, name));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(doc);
  }
});

test('writes a real root, a sibling and a caller-selected symlink', () => {
  const primary = writeV1Root(join(root, '.local', 'share', 'openclaw', 'olympus'));
  const sibling = writeV1Root(join(root, '.config', 'olympus'));
  const link = writeV1Root(join(root, 'moved', 'archive'), primary);
  expect(lstatSync(primary).isDirectory()).toBe(true);
  expect(lstatSync(sibling).isDirectory()).toBe(true);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(realpathSync(link)).toBe(realpathSync(primary));
});

test('writes a synthetic file known to the reader by name only', () => {
  const path = join(root, 'connect-relay', 'install-key.pem');
  expect(writeV1NamedFile(path)).toBe(path);
  expect(readFileSync(path, 'utf8')).toBe('synthetic fixture\n');
  expect(() => writeV1NamedFile(path)).toThrow();
});
