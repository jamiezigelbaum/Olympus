import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { sha256Hex, subjectKey } from '../../../proving-ground/archive/formats.ts';
import { V1_DOMAINS, V1_TIERS, V1_TRUST } from '../../../proving-ground/archive/v1-names.ts';
import { writeV1Root } from '../../../proving-ground/archive/v1-writer.ts';
import { fail } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';

export const SOURCE = 'local.files';
export const ACCOUNT = 'archive-account';
export const OTHER_ACCOUNT = 'second-account';
export const TIMESTAMP = '2026-12-08T12:00:00Z';
export const CONVERSATION = 'archive-conversation';
export const BODY = 'A synthetic workshop note.';
export const EXCERPT_CHARS = 1_200; // number-ok: v1 archive excerpt width
export const MODEL = 'fixture-vector-format';

type FixtureSubject = {
  id: string;
  account?: string;
  provider?: string;
  conversation?: string;
};

export function keyed({
  id,
  account = ACCOUNT,
  provider = 'local_files',
  conversation = CONVERSATION,
}: FixtureSubject) {
  return {
    provider,
    account_scope: account,
    conversation_key: conversation,
    provider_item_id: id,
  };
}

export function storeStem(root: string, domain = String(V1_DOMAINS.internal), source = SOURCE) {
  return join(root, 'sources', source, '1', 'stores', domain);
}

export function locator(id: string) {
  return `/archive/${id}.txt`;
}

export function storeRows(
  subject: FixtureSubject,
  body: string,
  pk = 1,
  trust = V1_TRUST[V1_DOMAINS.internal],
  mime = 'text/plain',
) {
  const { conversation_key, ...keys } = keyed(subject);
  const run = `run-${keys.account_scope}-${pk}`;
  return {
    sync_runs: [
      {
        sync_run_id: run,
        corpus_id: run,
        connector_id: SOURCE,
        status: 'completed',
        started_at: TIMESTAMP,
      },
    ],
    items: [
      {
        ...keys,
        item_pk: pk,
        family: 'file',
        local_item_id: `file-${pk}`,
        provider_conversation_id: conversation_key,
        title: `Title of ${subject.id}`,
        locator_uri: locator(subject.id),
        mime_type: mime,
        authored_at: TIMESTAMP,
        fetched_at: TIMESTAMP,
        indexed_at: TIMESTAMP,
        trust_tier: trust,
        sync_run_id: run,
        source_scope_folder_keys_json: '["archive-folder"]',
        classification_labels_json: '["archive-label"]',
        sender_id: 'archive-sender',
      },
    ],
    chunks: body
      ? [
          {
            chunk_pk: pk,
            item_pk: pk,
            chunk_index: 0,
            bounded_text: body,
            content_hash: sha256Hex(body),
            indexed_at: TIMESTAMP,
            embedding_input_hash: sha256Hex(body),
          },
        ]
      : [],
  };
}

export function ledgerRow(subject: FixtureSubject) {
  return {
    ...keyed(subject),
    family: 'file',
    metadata_tier: V1_TIERS.low,
    content_tier: V1_TIERS.low,
    decided_by: 'judge',
    reasons_json: '[]',
    engine_version: 'fixture',
    map_revision: 'fixture',
    decided_at: TIMESTAMP,
  };
}

export function subjectHash(subject: FixtureSubject) {
  const keys = keyed(subject);
  return subjectKey(
    keys.provider,
    keys.account_scope,
    keys.conversation_key,
    keys.provider_item_id,
  );
}

export function windowRow(subject: FixtureSubject, body: string, tier: string, version: string) {
  return {
    subject_key: subjectHash(subject),
    content_hash: sha256Hex(body),
    tier,
    model_id: MODEL,
    prompt_version: version,
    material_hash: sha256Hex(body),
    window_index: 0,
  };
}

export function locationRow(subject: FixtureSubject, releasable: 0 | 1) {
  return {
    ...keyed(subject),
    names_releasable: releasable,
    locator: locator(subject.id),
    title: `Location of ${subject.id}`,
    detected_at: TIMESTAMP,
    finding_kinds_json: '[]',
  };
}

export function makePaths(dir: string) {
  const v2DataDir = writeV1Root(join(dir, 'v2-data'));
  const root = writeV1Root(join(dir, 'v1'));
  const workDir = join(dir, 'reader-work');
  mkdirSync(workDir, { mode: 0o700 });
  return { root, workDir, v2DataDir };
}

export const doorDeps = ({ root, workDir, v2DataDir }: ReturnType<typeof makePaths>) => ({
  limits: { ...DEFAULT_LIMITS, PUSH_BATCH_MAX_ITEMS: 1 },
  v1Roots: [root],
  ownerConfigDir: null,
  homeDir: null,
  whatsappStateDir: null,
  workDir,
  v2DataDir,
});

export function readFixture(
  paths: ReturnType<typeof makePaths>,
  options: NonNullable<Parameters<ReturnType<typeof createV1Reader>['readDataRoot']>[1]> = {},
) {
  const reader = createV1Reader(doorDeps(paths));
  return reader.readDataRoot(paths.root, options);
}

export function yieldedItem(
  snapshot: ReturnType<typeof readFixture>,
  id: string,
  account = ACCOUNT,
) {
  for (const envelope of snapshot.batches()) {
    if (envelope.account_external_id !== account) continue;
    const item = envelope.batch.items.find(({ external_id }) => external_id === id);
    const settlement = envelope.settlements.find(({ external_id }) => external_id === id);
    if (item && settlement) return { item, settlement, envelope };
  }
  return fail(`No item ${id} in account ${account}`);
}

export function refusal(run: () => unknown): string {
  try {
    run();
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
