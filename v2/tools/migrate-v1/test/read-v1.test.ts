import { fixtureAudio, writeReaderArchive } from './archive-with-audio.ts';
// Integration proof of L8 migrator reader on LH's made-up v1 data root (V1_FIXTURE.md),
// all 5 lead must-holds, audit regressions, names-only files, and work-folder checks.
// Builds every synthetic v1 file through v2/proving-ground/archive/v1-writer.ts (zero SQL here).

import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Level,
  type Limits,
} from '@olympus/memory-core';
import { V1_FORMAT, sha256Hex, subjectKey } from '../../../proving-ground/archive/formats.ts';
import { SeededRng, encodeFloat32Vector } from '../../../proving-ground/archive/util.ts';
import {
  V1_DOMAINS,
  V1_TIERS,
  V1_TRUST,
  V1_WA_SOURCE,
} from '../../../proving-ground/archive/v1-names.ts';
import v1Schemas from '../../../proving-ground/archive/v1-schemas.json' with { type: 'json' };
import {
  readV1FixtureRows,
  writeV1Extraction,
  writeV1Ledger,
  writeV1NamedFile,
  writeV1SecretLocations,
  writeV1Sniffer,
  writeV1Store,
  writeV1WalSnapshot,
} from '../../../proving-ground/archive/v1-writer.ts';
import { buildCanaries } from '../../../proving-ground/archive/world.ts';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  createV1Reader,
  type MigratedFolder,
  type MigratedItem,
  type MigratedItemSettlement,
  type ReadV1Options,
} from '../src/read/index.ts';
import { V1_EXCERPT_MAX_CHARS } from '../src/read/v1-levels.ts';
import { V1_SOURCE_TABLE } from '../src/read/v1-sources.ts';
import {
  openV1ReadOnly,
  prepareV1WorkDir,
  readV1QueryOnlyFlag,
  readV1TextFile,
  type V1ReadContext,
} from '../src/read/v1-sql.ts';
import { collectPeople } from './reader-page-counter.ts';
import { fileScopeApproval, plantSettingsCopy } from './settings-writer-fixtures.ts';

const FIXTURE_EMBED_MODEL = V1_FORMAT.defaultEmbedModel;
const TS = '2026-12-08T12:00:00Z';

function hashTree(rootDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile())
        out.set(
          relative(rootDir, full),
          createHash('sha256').update(readFileSync(full)).digest('hex'),
        );
    }
  };
  walk(rootDir);
  return out;
}

function chmodTree(rootDir: string, dirMode: number, fileMode: number): void {
  const topDown = (dirMode & 0o200) !== 0;
  const walk = (dir: string): void => {
    if (topDown) chmodSync(dir, dirMode);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) chmodSync(full, fileMode);
    }
    if (!topDown) chmodSync(dir, dirMode);
  };
  walk(rootDir);
}

const isUnder = (candidate: string, parent: string): boolean => {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
};

function makeWorkDir(base: string, name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function readViaDoor(
  root: string,
  workDir: string,
  options: ReadV1Options & { readonly v2DataDir?: string } = {},
  limits: Limits = DEFAULT_LIMITS,
) {
  const { v2DataDir, ...readOpts } = options;
  const reader = createV1Reader({
    limits,
    v1Roots: [root],
    workDir,
    v2DataDir: v2DataDir ?? join(dirname(workDir), 'default-v2-data'),
    ownerConfigDir: null,
  });
  return reader.readDataRoot(root, readOpts);
}

function makeRawCtx(root: string, workDir: string): V1ReadContext {
  const roots = Object.freeze([realpathSync(root)]);
  const { places } = prepareV1WorkDir(workDir, roots, join(dirname(workDir), 'default-v2-data'));
  return {
    places,
    stagedStores: [],
    stagedSeen: new Set(),
  };
}

function storeItemAndChunk(params: {
  pk: number;
  provider: string;
  account: string;
  conv: string;
  id: string;
  title: string;
  locator: string;
  body: string;
  trust: string;
  mime?: string;
  folderKeys?: string[];
  labels?: string[];
  mediaSha?: string | null;
  bytesAvailable?: number | null;
  runId?: string;
}) {
  const runId = params.runId ?? `run-${params.account}-${params.pk}`;
  const hash = sha256Hex(params.body);
  return {
    sync_runs: [
      {
        sync_run_id: runId,
        corpus_id: runId,
        connector_id: params.provider,
        status: 'completed',
        started_at: TS,
      },
    ],
    items: [
      {
        item_pk: params.pk,
        provider: params.provider,
        family: 'file',
        account_scope: params.account,
        provider_conversation_id: params.conv,
        provider_item_id: params.id,
        local_item_id: `${params.provider}:${params.id}`,
        title: params.title,
        locator_uri: params.locator,
        mime_type: params.mime ?? 'text/plain',
        authored_at: TS,
        fetched_at: TS,
        indexed_at: TS,
        trust_tier: params.trust,
        sync_run_id: runId,
        source_scope_folder_keys_json: JSON.stringify(params.folderKeys ?? ['f-secret']),
        classification_labels_json: JSON.stringify(params.labels ?? ['lbl-secret']),
        ...(params.bytesAvailable !== undefined ? { bytes_available: params.bytesAvailable } : {}),
      },
    ],
    chunks:
      params.body.length > 0 || params.mediaSha
        ? [
            {
              chunk_pk: params.pk,
              item_pk: params.pk,
              chunk_index: 0,
              bounded_text: params.body,
              content_hash: hash,
              embedding_input_hash: hash,
              indexed_at: TS,
              media_sha256: params.mediaSha ?? null,
            },
          ]
        : [],
    hash,
  };
}

function createAuditEdgeCaseRoot(rootDir: string): void {
  writeV1Extraction(join(rootDir, 'file-extraction-jobs.sqlite'), {
    extraction_jobs: [
      {
        job_id: 'j-fail',
        corpus_id: 'c1',
        provider: 'local_files',
        account_scope: 'acct-1',
        approved_scope_key: 'k',
        provider_item_id: 'v1-ext-fail',
        local_item_id: 'l1',
        extractor_kind: 'pdf',
        extractor_version: '1',
        policy_decision: 'allow',
        status: 'failed_terminal',
        last_error_kind: 'corrupt_pdf',
        created_at: TS,
        updated_at: TS,
      },
      {
        job_id: 'j-ok',
        corpus_id: 'c1',
        provider: 'local_files',
        account_scope: 'acct-1',
        approved_scope_key: 'k',
        provider_item_id: 'v1-ext-ok',
        local_item_id: 'l2',
        extractor_kind: 'ocr',
        extractor_version: '1',
        policy_decision: 'allow',
        status: 'completed',
        last_error_kind: null,
        created_at: TS,
        updated_at: TS,
      },
    ],
    extraction_artifacts: [
      {
        corpus_id: 'c1',
        local_item_id: 'l2',
        artifact_index: 0,
        job_id: 'j-ok',
        extractor_kind: 'ocr',
        extractor_version: '1',
        artifact_kind: 'page_text',
        chars: 42,
        derived_at: TS,
      },
    ],
  });

  const lfStores = join(rootDir, 'sources', 'local.files', '1', 'stores');
  const intPath = join(lfStores, `${V1_DOMAINS.internal}.sqlite`);
  const secPath = join(lfStores, `${V1_DOMAINS.secureLocal}.sqlite`);
  const ldgPath = join(lfStores, `${V1_DOMAINS.secureLocal}.tier-ledger.sqlite`);
  const snfPath = join(lfStores, `${V1_DOMAINS.secureLocal}.tier-sniffer.sqlite`);
  const slcPath = join(lfStores, `${V1_DOMAINS.secureLocal}.secret-locations.sqlite`);

  const vec2 = encodeFloat32Vector(new Float32Array([0.5, 0.5]));
  writeV1Store(intPath, {
    embedding_models: [
      {
        model_id: 'compat-embed',
        provider: 'fixture',
        dimension: 2,
        embedding_backend: 'local',
        embedding_epoch: '1',
        cloud_embedding_eligible: 0,
        created_at: TS,
      },
      {
        model_id: 'incompat-embed',
        provider: 'fixture',
        dimension: 2,
        embedding_backend: 'local',
        embedding_epoch: '1',
        cloud_embedding_eligible: 0,
        created_at: TS,
      },
    ],
  });

  const addLedger = (
    id: string,
    conv: string,
    meta: string,
    content: string,
    domain: string,
    trust: string,
    extraCopyDomain?: string,
  ) => {
    writeV1Ledger(ldgPath, {
      tier_items: [
        {
          provider: 'local_files',
          account_scope: 'acct-1',
          conversation_key: conv,
          provider_item_id: id,
          family: 'file',
          metadata_tier: meta,
          content_tier: content,
          stored_trust_domain: domain,
          stored_trust_tier: trust,
          decided_by: 'sniffer',
          reasons_json: '[]',
          engine_version: 'fixture',
          map_revision: 'fixture',
          decided_at: TS,
        },
      ],
      tier_copies: [
        {
          provider: 'local_files',
          account_scope: 'acct-1',
          conversation_key: conv,
          provider_item_id: id,
          corpus_id: `${domain}-c`,
          trust_domain: domain,
          layers: 'both',
          copy_state: 'current',
          updated_at: TS,
        },
        ...(extraCopyDomain
          ? [
              {
                provider: 'local_files',
                account_scope: 'acct-1',
                conversation_key: conv,
                provider_item_id: id,
                corpus_id: `${extraCopyDomain}-c`,
                trust_domain: extraCopyDomain,
                layers: 'both',
                copy_state: 'current',
                updated_at: TS,
              },
            ]
          : []),
      ],
    });
  };

  // (a) Secret location + older lowest-level ledger row + names_releasable = 0
  const secInt = storeItemAndChunk({
    pk: 1,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'conv-sec-hidden',
    id: 'sec-interrupted',
    title: 'TOP SECRET VAULT TITLE',
    locator: '/vault/keys.txt',
    body: 'sk-live-interrupted-body',
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  writeV1Store(intPath, {
    sync_runs: secInt.sync_runs,
    items: secInt.items,
    chunks: secInt.chunks,
  });
  addLedger(
    'sec-interrupted',
    'conv-sec-hidden',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );
  writeV1SecretLocations(slcPath, {
    secret_locations: [
      {
        provider: 'local_files',
        account_scope: 'acct-1',
        conversation_key: 'conv-sec-hidden',
        provider_item_id: 'sec-interrupted',
        locator: '/vault/keys.txt',
        title: 'TOP SECRET VAULT TITLE',
        names_releasable: 0,
        finding_kinds_json: '[]',
        detected_at: TS,
      },
    ],
  });

  // (b) Secret item with names_releasable = 1 (2.0 has no such state; crosses as minimal 4-key shape)
  const secRel = storeItemAndChunk({
    pk: 2,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'conv-sec-ok',
    id: 'sec-releasable',
    title: 'Releasable Vault Title',
    locator: '/vault/releasable.txt',
    body: 'secret-body-must-drop',
    trust: V1_TRUST[V1_DOMAINS.secureLocal],
  });
  writeV1Store(secPath, {
    sync_runs: secRel.sync_runs,
    items: secRel.items,
    chunks: secRel.chunks,
  });
  addLedger(
    'sec-releasable',
    'conv-sec-ok',
    V1_TIERS.secret,
    V1_TIERS.secret,
    V1_DOMAINS.secureLocal,
    V1_TRUST[V1_DOMAINS.secureLocal],
  );
  writeV1SecretLocations(slcPath, {
    secret_locations: [
      {
        provider: 'local_files',
        account_scope: 'acct-1',
        conversation_key: 'conv-sec-ok',
        provider_item_id: 'sec-releasable',
        locator: '/vault/releasable.txt',
        title: 'Releasable Vault Title',
        names_releasable: 1,
        finding_kinds_json: '[]',
        detected_at: TS,
      },
    ],
  });

  // (c) Multi-verdict same window
  const winSec = storeItemAndChunk({
    pk: 3,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-win',
    id: 'multi-win-secure',
    title: 'Win Secure',
    locator: '/w/1',
    body: 'Multi-verdict window check body',
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  writeV1Store(intPath, {
    sync_runs: winSec.sync_runs,
    items: winSec.items,
    chunks: winSec.chunks,
  });
  addLedger(
    'multi-win-secure',
    'c-win',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );
  const wSubj = subjectKey('local_files', 'acct-1', 'c-win', 'multi-win-secure');
  writeV1Sniffer(snfPath, {
    chunk_window_verdicts: [
      {
        subject_key: wSubj,
        content_hash: winSec.hash,
        model_id: 'model-a',
        prompt_version: 'p1',
        material_hash: 'm1',
        window_index: 0,
        tier: V1_TIERS.mid,
      },
      {
        subject_key: wSubj,
        content_hash: winSec.hash,
        model_id: 'model-b',
        prompt_version: 'p2',
        material_hash: 'm2',
        window_index: 0,
        tier: V1_TIERS.low,
      },
    ],
  });

  const winSecret = storeItemAndChunk({
    pk: 4,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-win',
    id: 'multi-win-secret',
    title: 'Win Secret',
    locator: '/w/2',
    body: 'Multi-verdict secret window',
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  writeV1Store(intPath, {
    sync_runs: winSecret.sync_runs,
    items: winSecret.items,
    chunks: winSecret.chunks,
  });
  addLedger(
    'multi-win-secret',
    'c-win',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );
  const wSecSubj = subjectKey('local_files', 'acct-1', 'c-win', 'multi-win-secret');
  writeV1Sniffer(snfPath, {
    chunk_window_verdicts: [
      {
        subject_key: wSecSubj,
        content_hash: winSecret.hash,
        model_id: 'model-a',
        prompt_version: 'p1',
        material_hash: 'm1',
        window_index: 0,
        tier: V1_TIERS.secret,
      },
      {
        subject_key: wSecSubj,
        content_hash: winSecret.hash,
        model_id: 'model-b',
        prompt_version: 'p2',
        material_hash: 'm2',
        window_index: 0,
        tier: V1_TIERS.low,
      },
    ],
  });

  // (d) Raw whitespace body (`a` + 1200 spaces + `b`) -> 10 pending
  const wsBody = `a${' '.repeat(V1_EXCERPT_MAX_CHARS)}b`;
  const ws = storeItemAndChunk({
    pk: 5,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-ws',
    id: 'ws-long-body',
    title: 'Whitespace Long',
    locator: '/ws/1',
    body: wsBody,
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  writeV1Store(intPath, { sync_runs: ws.sync_runs, items: ws.items, chunks: ws.chunks });
  addLedger(
    'ws-long-body',
    'c-ws',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );

  // (e) Dual-store with distinct bodies -> secure_local body wins
  const dualInt = storeItemAndChunk({
    pk: 6,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-dual',
    id: 'dual-diff-body',
    title: 'Dual Diff',
    locator: '/d/1',
    body: 'STALE_INTERNAL_BODY',
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  const dualSec = storeItemAndChunk({
    pk: 6,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-dual',
    id: 'dual-diff-body',
    title: 'Dual Diff',
    locator: '/d/1',
    body: 'AUTHORITATIVE_SECURE_BODY',
    trust: V1_TRUST[V1_DOMAINS.secureLocal],
  });
  writeV1Store(intPath, {
    sync_runs: dualInt.sync_runs,
    items: dualInt.items,
    chunks: dualInt.chunks,
  });
  writeV1Store(secPath, {
    sync_runs: dualSec.sync_runs,
    items: dualSec.items,
    chunks: dualSec.chunks,
  });
  addLedger(
    'dual-diff-body',
    'c-dual',
    V1_TIERS.mid,
    V1_TIERS.mid,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
    V1_DOMAINS.secureLocal,
  );

  // (f) Vector compatibility: good model+hash, wrong hash, incompatible model
  const vGood = storeItemAndChunk({
    pk: 7,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-vec',
    id: 'vec-good',
    title: 'Vec Good',
    locator: '/v/1',
    body: 'good vec text',
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  writeV1Store(intPath, {
    sync_runs: vGood.sync_runs,
    items: vGood.items,
    chunks: vGood.chunks,
    chunk_embeddings: [
      {
        chunk_pk: 7,
        model_id: 'compat-embed',
        item_pk: 7,
        content_hash: vGood.hash,
        embedding: vec2,
        embedded_at: TS,
      },
    ],
  });
  addLedger(
    'vec-good',
    'c-vec',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );

  const vBad = storeItemAndChunk({
    pk: 8,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-vec',
    id: 'vec-bad-hash',
    title: 'Vec Bad Hash',
    locator: '/v/2',
    body: 'stale vec text',
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  writeV1Store(intPath, {
    sync_runs: vBad.sync_runs,
    items: vBad.items,
    chunks: vBad.chunks,
    chunk_embeddings: [
      {
        chunk_pk: 8,
        model_id: 'compat-embed',
        item_pk: 8,
        content_hash: 'wrong-hash-000',
        embedding: vec2,
        embedded_at: TS,
      },
    ],
  });
  addLedger(
    'vec-bad-hash',
    'c-vec',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );

  const vIncompat = storeItemAndChunk({
    pk: 9,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-vec',
    id: 'vec-incompat',
    title: 'Vec Incompat',
    locator: '/v/3',
    body: 'incompat model text',
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  writeV1Store(intPath, {
    sync_runs: vIncompat.sync_runs,
    items: vIncompat.items,
    chunks: vIncompat.chunks,
    chunk_embeddings: [
      {
        chunk_pk: 9,
        model_id: 'incompat-embed',
        item_pk: 9,
        content_hash: vIncompat.hash,
        embedding: vec2,
        embedded_at: TS,
      },
    ],
  });
  addLedger(
    'vec-incompat',
    'c-vec',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );

  // (g) Archived extraction failure item (`last_error_kind = 'corrupt_pdf'`)
  const extFailItem = storeItemAndChunk({
    pk: 10,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-ext',
    id: 'v1-ext-fail',
    title: 'Bad PDF',
    locator: '/ext/bad.pdf',
    body: '',
    trust: V1_TRUST[V1_DOMAINS.internal],
  });
  writeV1Store(intPath, {
    sync_runs: extFailItem.sync_runs,
    items: extFailItem.items,
    chunks: extFailItem.chunks,
  });
  addLedger(
    'v1-ext-fail',
    'c-ext',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );

  // (h) Photo with media_sha256 but NO media_judgments row -> 10 pending
  const unjudged = storeItemAndChunk({
    pk: 11,
    provider: 'local_files',
    account: 'acct-1',
    conv: 'c-img',
    id: 'photo-missing-judgment',
    title: 'Unjudged Photo',
    locator: '/img/1.jpg',
    body: 'img text',
    trust: V1_TRUST[V1_DOMAINS.internal],
    mediaSha: 'deadbeef'.repeat(8),
  });
  writeV1Store(intPath, {
    sync_runs: unjudged.sync_runs,
    items: unjudged.items,
    chunks: unjudged.chunks,
  });
  addLedger(
    'photo-missing-judgment',
    'c-img',
    V1_TIERS.low,
    V1_TIERS.low,
    V1_DOMAINS.internal,
    V1_TRUST[V1_DOMAINS.internal],
  );

  // 2. Shared archive.imports store with TWO different account_scope values
  const arcStores = join(rootDir, 'sources', 'archive.imports', '1', 'stores');
  const arcInt = join(arcStores, `email.${V1_DOMAINS.internal}.sqlite`);
  const arcLdg = join(arcStores, `email.${V1_DOMAINS.internal}.tier-ledger.sqlite`);
  for (const [pk, scope, id] of [
    [1, 'archive:imp-alpha', 'arc-alpha-1'],
    [2, 'archive:imp-beta', 'arc-beta-1'],
  ] as const) {
    const rec = storeItemAndChunk({
      pk,
      provider: 'archive',
      account: scope,
      conv: 'c-arc',
      id,
      title: 'Archive Msg',
      locator: '/arc',
      body: `Body for ${scope}`,
      trust: V1_TRUST[V1_DOMAINS.internal],
      mime: 'message/rfc822',
    });
    writeV1Store(arcInt, { sync_runs: rec.sync_runs, items: rec.items, chunks: rec.chunks });
    writeV1Ledger(arcLdg, {
      tier_items: [
        {
          provider: 'archive',
          account_scope: scope,
          conversation_key: 'c-arc',
          provider_item_id: id,
          family: 'email',
          metadata_tier: V1_TIERS.low,
          content_tier: V1_TIERS.low,
          stored_trust_domain: V1_DOMAINS.internal,
          stored_trust_tier: V1_TRUST[V1_DOMAINS.internal],
          decided_by: 'sniffer',
          reasons_json: '[]',
          engine_version: 'fixture',
          map_revision: 'fixture',
          decided_at: TS,
        },
      ],
      tier_copies: [
        {
          provider: 'archive',
          account_scope: scope,
          conversation_key: 'c-arc',
          provider_item_id: id,
          corpus_id: 'arc-c',
          trust_domain: V1_DOMAINS.internal,
          layers: 'both',
          copy_state: 'current',
          updated_at: TS,
        },
      ],
    });
  }

  // 3. Legacy archive store + legacy WhatsApp store
  const legArc = storeItemAndChunk({
    pk: 1,
    provider: 'archive',
    account: 'archive:legacy-1',
    conv: 'c-leg',
    id: 'leg-arc-1',
    title: 'Legacy Archive',
    locator: '/leg/1',
    body: 'legacy archive body',
    trust: V1_TRUST[V1_DOMAINS.secureLocal],
  });
  writeV1Store(join(rootDir, 'archive-chat-connector-store.sqlite'), {
    sync_runs: legArc.sync_runs,
    items: legArc.items,
    chunks: legArc.chunks,
  });
  writeV1Ledger(join(rootDir, 'archive-chat-connector-store.tier-ledger.sqlite'), {
    tier_items: [
      {
        provider: 'archive',
        account_scope: 'archive:legacy-1',
        conversation_key: 'c-leg',
        provider_item_id: 'leg-arc-1',
        family: 'chat',
        metadata_tier: V1_TIERS.mid,
        content_tier: V1_TIERS.mid,
        stored_trust_domain: V1_DOMAINS.secureLocal,
        stored_trust_tier: V1_TRUST[V1_DOMAINS.secureLocal],
        decided_by: 'sniffer',
        reasons_json: '[]',
        engine_version: 'fixture',
        map_revision: 'fixture',
        decided_at: TS,
      },
    ],
  });

  const waDir = join(rootDir, 'whatsapp-live');
  const legWa = storeItemAndChunk({
    pk: 1,
    provider: 'whatsapp',
    account: 'acct-wa',
    conv: 'c-wa',
    id: 'leg-wa-1',
    title: 'Legacy WA',
    locator: '/wa/1',
    body: 'legacy whatsapp body',
    trust: V1_TRUST[V1_DOMAINS.secureLocal],
  });
  writeV1Store(join(waDir, 'connector-store.db'), {
    sync_runs: legWa.sync_runs,
    items: legWa.items,
    chunks: legWa.chunks,
  });
  writeV1Ledger(join(waDir, 'connector-store.db.tier-ledger.sqlite'), {
    tier_items: [
      {
        provider: 'whatsapp',
        account_scope: 'acct-wa',
        conversation_key: 'c-wa',
        provider_item_id: 'leg-wa-1',
        family: 'chat',
        metadata_tier: V1_TIERS.mid,
        content_tier: V1_TIERS.mid,
        stored_trust_domain: V1_DOMAINS.secureLocal,
        stored_trust_tier: V1_TRUST[V1_DOMAINS.secureLocal],
        decided_by: 'sniffer',
        reasons_json: '[]',
        engine_version: 'fixture',
        map_revision: 'fixture',
        decided_at: TS,
      },
    ],
  });
}

function plantMacLayoutWithSecretTraps(fakeHome: string): {
  readonly v1DataDir: string;
  readonly forbiddenFiles: readonly string[];
} {
  const v1DataDir = join(fakeHome, '.local', 'share', 'openclaw', 'olympus');
  const olympusCfg = join(fakeHome, '.olympus');
  const xdgCfg = join(fakeHome, '.config', 'olympus');
  const legacyWaDir = join(fakeHome, '.local', 'share', 'olympus', 'whatsapp-live');
  mkdirSync(v1DataDir, { recursive: true });
  plantSettingsCopy(olympusCfg, 'tier-rules.json', {
    rules: [
      {
        id: 'mac-home-rule',
        source: 'gmail',
        match: { sender: '@mac-home.example' },
        tier: V1_TIERS.mid,
        strength: 'force',
      },
    ],
  });
  const forbiddenFiles = [
    join(xdgCfg, 'secrets.enc'),
    join(xdgCfg, 'secrets.key'),
    join(xdgCfg, 'worker.env'),
    join(xdgCfg, 'dashboard-session.secret'),
    join(xdgCfg, 'handles.json'),
    join(xdgCfg, 'messaging-capture.telegram.json'),
    join(xdgCfg, 'messaging-capture.whatsapp.json'),
    join(olympusCfg, 'backup-key.json'),
    join(olympusCfg, 'zkapi-consult-state.json'),
    join(olympusCfg, 'pending-oauth', 'req-1.json'),
    join(v1DataDir, 'credential-broker-state.json'),
    join(v1DataDir, 'remote-connections.sqlite'),
    join(v1DataDir, 'connect-relay', 'install-key.pem'),
    join(v1DataDir, 'connect-relay', 'relay-secret'),
    join(v1DataDir, 'sources', 'telegram.messages', '1', 'session', 'telegram.session'),
    join(v1DataDir, 'sources', 'telegram.messages', '1', 'session', 'telegram.pairing.session'),
    join(v1DataDir, 'sources', V1_WA_SOURCE, '1', 'raw', 'whatsapp', 'session.db'),
    join(v1DataDir, 'sources', V1_WA_SOURCE, '1', 'raw', 'whatsapp', 'qr.txt'),
    join(v1DataDir, 'sources', V1_WA_SOURCE, '1', 'raw', 'whatsapp', 'qr.png'),
    join(legacyWaDir, 'session.db'),
  ];
  for (const f of forbiddenFiles)
    writeV1NamedFile(f, '{"secret_key_name":"MUST_NEVER_BE_OPENED"}\n');
  return { v1DataDir, forbiddenFiles };
}

function readIndependentRawParity(
  tierSets: readonly {
    readonly spec: { readonly v1SourceId: string };
    readonly ledgerPaths: readonly string[];
    readonly secretLocationsPaths: readonly string[];
  }[],
): Map<string, { readonly rawMinLevel: Level; readonly hasSecretLoc: boolean }> {
  const out = new Map<string, { rawMinLevel: Level; hasSecretLoc: boolean }>();
  const rank = (raw: string): Level =>
    raw === V1_TIERS.secret ? LEVEL_SECRET : raw === V1_TIERS.mid ? LEVEL_SECURE : LEVEL_PRIVATE;
  for (const set of tierSets) {
    for (const ledgerPath of set.ledgerPaths) {
      for (const r of readV1FixtureRows(ledgerPath, 'tier_items')) {
        const lvl = Math.max(rank(String(r.metadata_tier)), rank(String(r.content_tier))) as Level;
        const k = `${set.spec.v1SourceId}::${String(r.provider_item_id)}`;
        const prev = out.get(k);
        out.set(k, {
          rawMinLevel: (prev ? Math.max(prev.rawMinLevel, lvl) : lvl) as Level,
          hasSecretLoc: prev?.hasSecretLoc ?? false,
        });
      }
    }
    for (const secPath of set.secretLocationsPaths) {
      for (const r of readV1FixtureRows(secPath, 'secret_locations')) {
        const k = `${set.spec.v1SourceId}::${String(r.provider_item_id)}`;
        out.set(k, { rawMinLevel: LEVEL_SECRET, hasSecretLoc: true });
      }
    }
  }
  return out;
}

interface CollectedItem {
  v1SourceId: string;
  source: string;
  part: string;
  accountExternalId: string;
  item: MigratedItem;
  settlement: MigratedItemSettlement;
}

async function makeArchive(dir: string) {
  const rng = new SeededRng(42);
  const canaries = buildCanaries(rng);
  const v1Root = join(dir, 'v1-data');
  await writeReaderArchive(dir, { v1Root, rng, scale: 'small', canaries }, fixtureAudio);
  const sharedWorkDir = makeWorkDir(dir, 'shared-work');
  const defaultV2Dir = join(dir, 'default-v2-data');
  mkdirSync(defaultV2Dir, { recursive: true });
  return { dir, v1Root, sharedWorkDir, defaultV2Dir, canaries };
}

function archiveTest(
  name: string,
  run: (archive: Awaited<ReturnType<typeof makeArchive>>) => void,
) {
  test(name, () => withTempDir('olympus-l8-fixture-', async (dir) => run(await makeArchive(dir))));
}

describe('migrate-v1 reader: LH made-up fixture, audit fixes, names-only, and lead must-holds', () => {
  archiveTest(
    'MUST-HOLD 1: every v1 file is opened read-only (chmod 0555/0444 full tree + WAL snapshot + PRAGMA query_only)',
    (fixture) => {
      const { dir, v1Root, sharedWorkDir } = fixture;
      const roRoot = join(dir, 'mh1-ro-full');
      cpSync(v1Root, roRoot, { recursive: true });
      chmodTree(roRoot, 0o555, 0o444);
      try {
        const snap = readViaDoor(roRoot, sharedWorkDir, {
          carryVectors: true,
          compatibleEmbeddingModels: new Set([FIXTURE_EMBED_MODEL]),
        });
        expect(snap.ownerRules.filter((r) => r.ruleInput.target_kind !== 'item')).toHaveLength(4);
        expect(snap.ownerRules.filter((r) => r.ruleInput.target_kind === 'item')).toHaveLength(10);
        expect(collectPeople(snap).persons).toHaveLength(8);
        const count = [...snap.batches()].reduce((sum, b) => sum + b.batch.items.length, 0);
        expect(count).toBe(1875);
      } finally {
        chmodTree(roRoot, 0o755, 0o644);
      }

      const sampleDbPath = join(v1Root, 'sources', 'x.bookmarks', '1', 'stores', 'internal.sqlite');
      const roDb = openV1ReadOnly(sampleDbPath, makeRawCtx(v1Root, sharedWorkDir));
      try {
        expect(readV1QueryOnlyFlag(roDb)).toBe(1);
      } finally {
        roDb.close();
      }

      const walRoot = join(dir, 'mh1-wal-root');
      const walDbPath = join(walRoot, 'sources', 'x.bookmarks', '1', 'stores', 'internal.sqlite');
      const r1 = storeItemAndChunk({
        pk: 1,
        provider: 'x',
        account: 'acct-1',
        conv: 'c1',
        id: 'wal-row-1',
        title: 'Checkpointed',
        locator: '/x/1',
        body: 'row 1',
        trust: V1_TRUST[V1_DOMAINS.internal],
      });
      const r2 = storeItemAndChunk({
        pk: 2,
        provider: 'x',
        account: 'acct-1',
        conv: 'c1',
        id: 'wal-row-2',
        title: 'Uncheckpointed',
        locator: '/x/2',
        body: 'row 2',
        trust: V1_TRUST[V1_DOMAINS.internal],
      });
      const { dbPath, walPath } = writeV1WalSnapshot(
        walDbPath,
        { sync_runs: r1.sync_runs, items: r1.items, chunks: r1.chunks },
        { sync_runs: r2.sync_runs, items: r2.items, chunks: r2.chunks },
      );
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
      expect(statSync(walPath).size).toBeGreaterThan(0);

      const walHandle = openV1ReadOnly(dbPath, makeRawCtx(walRoot, sharedWorkDir));
      try {
        expect(readV1QueryOnlyFlag(walHandle)).toBe(1);
      } finally {
        walHandle.close();
      }
      expect(existsSync(`${dbPath}-shm`)).toBe(false);

      const writableWalIds = [...readViaDoor(walRoot, sharedWorkDir).batches()]
        .flatMap((b) => b.batch.items.map((i) => i.external_id))
        .sort();
      expect(writableWalIds).toEqual(['wal-row-1', 'wal-row-2']);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);

      chmodTree(walRoot, 0o555, 0o444);
      try {
        const roWalIds = [...readViaDoor(walRoot, sharedWorkDir).batches()]
          .flatMap((b) => b.batch.items.map((i) => i.external_id))
          .sort();
        expect(roWalIds).toEqual(['wal-row-1', 'wal-row-2']);
      } finally {
        chmodTree(walRoot, 0o755, 0o644);
      }
    },
  );

  archiveTest(
    'MUST-HOLD 2: a write through the reader fails (non-WAL and WAL handles)',
    (fixture) => {
      const { dir, v1Root, sharedWorkDir } = fixture;
      const testDir = join(dir, 'mh2-write-refusal');
      mkdirSync(testDir, { recursive: true });
      const regularCopy = join(testDir, 'internal.sqlite');
      cpSync(join(v1Root, 'sources', 'x.bookmarks', '1', 'stores', 'internal.sqlite'), regularCopy);
      const beforeRegular = createHash('sha256').update(readFileSync(regularCopy)).digest('hex');

      const dbRegular = openV1ReadOnly(regularCopy, makeRawCtx(testDir, sharedWorkDir));
      try {
        expect(readV1QueryOnlyFlag(dbRegular)).toBe(1);
        expect(() =>
          dbRegular.all(v1Schemas.sql.insSync, 'probe-run', 'probe-conn', TS, TS),
        ).toThrow();
      } finally {
        dbRegular.close();
      }
      expect(createHash('sha256').update(readFileSync(regularCopy)).digest('hex')).toBe(
        beforeRegular,
      );

      const walDir = join(testDir, 'wal');
      const r1 = storeItemAndChunk({
        pk: 1,
        provider: 'x',
        account: 'acct-1',
        conv: 'c1',
        id: 'w1',
        title: 'T1',
        locator: '/x/1',
        body: 'b1',
        trust: V1_TRUST[V1_DOMAINS.internal],
      });
      const r2 = storeItemAndChunk({
        pk: 2,
        provider: 'x',
        account: 'acct-1',
        conv: 'c1',
        id: 'w2',
        title: 'T2',
        locator: '/x/2',
        body: 'b2',
        trust: V1_TRUST[V1_DOMAINS.internal],
      });
      const { dbPath: walDbPath } = writeV1WalSnapshot(
        join(walDir, 'internal.sqlite'),
        { sync_runs: r1.sync_runs, items: r1.items, chunks: r1.chunks },
        { sync_runs: r2.sync_runs, items: r2.items, chunks: r2.chunks },
      );
      const beforeWal = hashTree(walDir);
      const dbWal = openV1ReadOnly(walDbPath, makeRawCtx(walDir, sharedWorkDir));
      try {
        expect(readV1QueryOnlyFlag(dbWal)).toBe(1);
        expect(() => dbWal.all(v1Schemas.sql.insSync, 'probe-run', 'probe-conn', TS, TS)).toThrow();
      } finally {
        dbWal.close();
      }
      expect([...hashTree(walDir).entries()]).toEqual([...beforeWal.entries()]);
    },
  );

  archiveTest(
    'MUST-HOLD 3: every v1 file SHA-256 is unchanged after a full read of the made-up root (and WAL root)',
    (fixture) => {
      const { dir, v1Root, sharedWorkDir } = fixture;
      const before = hashTree(v1Root);
      const snap = readViaDoor(v1Root, sharedWorkDir, {
        carryVectors: true,
        compatibleEmbeddingModels: new Set([FIXTURE_EMBED_MODEL]),
      });
      const total = [...snap.batches()].reduce((sum, b) => sum + b.batch.items.length, 0);
      expect(total).toBe(1875);
      const after = hashTree(v1Root);
      expect([...after.entries()]).toEqual([...before.entries()]);

      const walDir = join(dir, 'mh3-wal-sha');
      const r1 = storeItemAndChunk({
        pk: 1,
        provider: 'x',
        account: 'acct-1',
        conv: 'c1',
        id: 'w1',
        title: 'T1',
        locator: '/x/1',
        body: 'b1',
        trust: V1_TRUST[V1_DOMAINS.internal],
      });
      const r2 = storeItemAndChunk({
        pk: 2,
        provider: 'x',
        account: 'acct-1',
        conv: 'c1',
        id: 'w2',
        title: 'T2',
        locator: '/x/2',
        body: 'b2',
        trust: V1_TRUST[V1_DOMAINS.internal],
      });
      writeV1WalSnapshot(
        join(walDir, 'sources', 'x.bookmarks', '1', 'stores', 'internal.sqlite'),
        { sync_runs: r1.sync_runs, items: r1.items, chunks: r1.chunks },
        { sync_runs: r2.sync_runs, items: r2.items, chunks: r2.chunks },
      );
      const walBefore = hashTree(walDir);
      const walItems = [...readViaDoor(walDir, sharedWorkDir).batches()].flatMap(
        (b) => b.batch.items,
      );
      expect(walItems).toHaveLength(2);
      expect([...hashTree(walDir).entries()]).toEqual([...walBefore.entries()]);
    },
  );

  archiveTest(
    'MUST-HOLD 4: reader never opens or touches any path under a sibling 2.0 data root',
    (fixture) => {
      const { dir, v1Root, sharedWorkDir } = fixture;
      const sandbox = join(dir, 'mh4-sibling');
      const v1Copy = join(sandbox, 'v1-data');
      const v2Sibling = join(sandbox, 'v2-data');
      cpSync(v1Root, v1Copy, { recursive: true });
      mkdirSync(join(v2Sibling, 'olympus-config'), { recursive: true });
      writeFileSync(join(v2Sibling, 'olympus.sqlite'), 'v2-store-bytes');
      plantSettingsCopy(v2Sibling, 'tier-rules.json', {
        rules: [
          { id: 'v2-trap', tier: V1_TIERS.mid, strength: 'prior', match: { source: 'gmail' } },
        ],
      });
      plantSettingsCopy(join(v2Sibling, 'olympus-config'), 'tier-rules.json', { rules: [] });
      const v2Before = hashTree(v2Sibling);

      chmodTree(v2Sibling, 0o000, 0o000);
      const openedPaths: string[] = [];
      try {
        const snap = readViaDoor(v1Copy, sharedWorkDir, {
          v2DataDir: v2Sibling,
          carryVectors: true,
          compatibleEmbeddingModels: new Set([FIXTURE_EMBED_MODEL]),
          onReadPath: (p) => openedPaths.push(p),
        });
        const count = [...snap.batches()].reduce((sum, b) => sum + b.batch.items.length, 0);
        expect(count).toBe(1875);
        expect(openedPaths.length).toBeGreaterThan(0);
        expect(openedPaths.filter((p) => isUnder(p, v2Sibling))).toEqual([]);
        expect(snap.ownerRules.some((r) => r.id === 'v2-trap')).toBe(false);
      } finally {
        chmodTree(v2Sibling, 0o755, 0o644);
      }
      expect([...hashTree(v2Sibling).entries()]).toEqual([...v2Before.entries()]);
    },
  );

  archiveTest(
    'MUST-HOLD 5: reader never opens secrets.enc or any sign-in/session file listed in V1_DATA_LAYOUT.md',
    (fixture) => {
      const { dir, v1Root, sharedWorkDir } = fixture;
      const fakeHome = join(dir, 'mh5-fake-home');
      const { v1DataDir, forbiddenFiles } = plantMacLayoutWithSecretTraps(fakeHome);
      cpSync(join(v1Root, 'sources', 'gmail.email'), join(v1DataDir, 'sources', 'gmail.email'), {
        recursive: true,
      });

      for (const f of forbiddenFiles) chmodSync(f, 0o000);
      const openedPaths: string[] = [];
      try {
        const snap = readViaDoor(v1DataDir, sharedWorkDir, {
          onReadPath: (p) => openedPaths.push(p),
        });
        expect(
          snap.ownerRules.filter((r) => r.ruleInput.target_kind !== 'item').map((r) => r.id),
        ).toEqual(['mac-home-rule']);
        expect(snap.ownerRules.some((r) => r.ruleInput.target_kind === 'item')).toBe(true);
        const items = [...snap.batches()].flatMap((b) => b.batch.items);
        expect(items).toHaveLength(246);

        const forbiddenSet = new Set(forbiddenFiles.map((f) => resolve(f)));
        expect(openedPaths.filter((p) => forbiddenSet.has(resolve(p)))).toEqual([]);
        const rawCtx = makeRawCtx(fakeHome, sharedWorkDir);
        for (const f of forbiddenFiles) {
          expect(() => openV1ReadOnly(f, rawCtx)).toThrow(/v1_forbidden_secret_path/);
          expect(() => readV1TextFile(f, rawCtx)).toThrow(/v1_forbidden_secret_path/);
        }
      } finally {
        for (const f of forbiddenFiles) chmodSync(f, 0o644);
      }
    },
  );

  archiveTest(
    'matches exact V1_FIXTURE.md per-source-by-level counts, independent raw parity, planted cases, and vector rules',
    (fixture) => {
      const { v1Root, sharedWorkDir, canaries } = fixture;
      const snap = readViaDoor(v1Root, sharedWorkDir, { carryVectors: false });
      expect(snap.ownerRules.filter((r) => r.ruleInput.target_kind !== 'item')).toHaveLength(4);
      expect(snap.ownerRules.filter((r) => r.ruleInput.target_kind === 'item')).toHaveLength(10);
      const ruleById = new Map(snap.ownerRules.map((r) => [r.id, r]));
      expect(ruleById.get('rule-published-folder')?.ruleInput.tier).toBe(LEVEL_PRIVATE);
      expect(ruleById.get('rule-newsletter-domain')?.ruleInput.tier).toBe(LEVEL_PRIVATE);
      expect(ruleById.get('rule-health-chat')?.ruleInput.tier).toBe(LEVEL_SECURE);
      expect(ruleById.get('privacy-telegram-chat-0')?.ruleInput.tier).toBe(LEVEL_SECURE);

      const people = collectPeople(snap);
      expect(people.persons).toHaveLength(8);
      expect(people.identities).toHaveLength(21);
      expect(people.contactCards).toHaveLength(7);
      expect(people.corrections).toHaveLength(3);
      expect(people.corrections.map((c) => c.kind).sort()).toEqual(['merge', 'not_same', 'rename']);

      const all: CollectedItem[] = [];
      const bySourceAndId = new Map<string, CollectedItem>();
      const perSourceLevels = new Map<
        string,
        { total: number; l0: number; l10: number; l30: number; del: number }
      >();
      const xFolders = new Map<string, MigratedFolder>();
      let vectorCountOff = 0;

      for (const batch of snap.batches()) {
        expect(batch.batch.items.length).toBe(batch.settlements.length);
        if (batch.v1_source_id === 'x.bookmarks')
          for (const f of batch.batch.folders ?? []) xFolders.set(f.external_id, f);
        for (let i = 0; i < batch.batch.items.length; i += 1) {
          const item = batch.batch.items[i]!;
          const settlement = batch.settlements[i]!;
          expect(item.external_id).toBe(settlement.external_id);
          const rec: CollectedItem = {
            v1SourceId: batch.v1_source_id,
            source: batch.source,
            part: batch.part,
            accountExternalId: batch.account_external_id,
            item,
            settlement,
          };
          all.push(rec);
          bySourceAndId.set(`${batch.v1_source_id}::${item.external_id}`, rec);
          const st = perSourceLevels.get(batch.v1_source_id) ?? {
            total: 0,
            l0: 0,
            l10: 0,
            l30: 0,
            del: 0,
          };
          st.total += 1;
          if (item.status === 'deleted') st.del += 1;
          else if (settlement.tier === LEVEL_PRIVATE) st.l0 += 1;
          else if (settlement.tier === LEVEL_SECURE) st.l10 += 1;
          else if (settlement.tier === LEVEL_SECRET) st.l30 += 1;
          perSourceLevels.set(batch.v1_source_id, st);
          for (const ch of settlement.chunks) if (ch.embedding !== null) vectorCountOff += 1;
        }
      }
      expect(vectorCountOff).toBe(0);
      expect(all).toHaveLength(1875);

      const expectedBySource: Record<
        string,
        { total: number; l0: number; l10: number; l30: number; del: number }
      > = {
        'x.bookmarks': { total: 385, l0: 377, l10: 5, l30: 1, del: 2 },
        [V1_WA_SOURCE]: { total: 604, l0: 572, l10: 30, l30: 2, del: 0 },
        'telegram.messages': { total: 192, l0: 169, l10: 22, l30: 1, del: 0 },
        'readwise.library': { total: 60, l0: 49, l10: 10, l30: 1, del: 0 },
        'gmail.email': { total: 246, l0: 225, l10: 19, l30: 2, del: 0 },
        'google_drive.docs': { total: 84, l0: 69, l10: 14, l30: 1, del: 0 },
        'dropbox.files': { total: 95, l0: 78, l10: 15, l30: 2, del: 0 },
        'evernote.notes': { total: 61, l0: 49, l10: 11, l30: 1, del: 0 },
        'local.files': { total: 78, l0: 63, l10: 13, l30: 2, del: 0 },
        'archive.imports': { total: 70, l0: 58, l10: 11, l30: 1, del: 0 },
      };
      for (const [src, exp] of Object.entries(expectedBySource))
        expect(perSourceLevels.get(src)).toEqual(exp);

      const rawTruth = readIndependentRawParity(snap.tierSets);
      for (const r of all) {
        if (r.item.status === 'deleted') continue;
        const truth = rawTruth.get(`${r.v1SourceId}::${r.item.external_id}`);
        expect(truth).toBeDefined();
        expect(r.settlement.tier).toBeGreaterThanOrEqual(truth!.rawMinLevel);
        if (truth!.rawMinLevel >= LEVEL_SECURE) expect(r.settlement.tier).not.toBe(LEVEL_PRIVATE);
        if (truth!.hasSecretLoc || truth!.rawMinLevel === LEVEL_SECRET) {
          expect(r.settlement.tier).toBe(LEVEL_SECRET);
          expect(Object.keys(r.item).sort()).toEqual([
            'authored_at',
            'external_id',
            'part',
            'saved_at',
          ]);
          expect(r.settlement.chunks).toHaveLength(0);
        }
      }

      for (const spec of V1_SOURCE_TABLE) {
        const get = (id: string) => bySourceAndId.get(`${spec.v1SourceId}::${id}`)!;
        const dual = get('case-dual-store');
        expect(dual.settlement.tier).toBe(LEVEL_SECURE);
        expect(dual.item.body_text).toContain('Present in both stores');
        expect(get('case-short-low').settlement.tier).toBe(LEVEL_PRIVATE);
        expect(get('case-long-excerpt-zero').settlement.tier).toBe(LEVEL_SECURE);
        expect(get('case-long-excerpt-zero').settlement.rejudge_pending).toBe(true);
        expect(get('case-long-excerpt-partial').settlement.tier).toBe(LEVEL_SECURE);
        expect(get('case-long-excerpt-partial').settlement.rejudge_pending).toBe(true);
        expect(get('case-long-owner-rule').settlement.tier).toBe(LEVEL_PRIVATE);
        expect(get('case-long-owner-rule').settlement.tier_source).toBe('owner_rule');
        expect(get('case-long-manual').settlement.tier).toBe(LEVEL_PRIVATE);
        expect(get('case-long-manual').settlement.tier_source).toBe('manual');
        expect(get('case-long-full-windows').settlement.tier).toBe(LEVEL_PRIVATE);
        expect(get('case-secure-settled').settlement.tier).toBe(LEVEL_SECURE);
        expect(get('case-secure-pending').settlement.tier).toBe(LEVEL_SECURE);
        expect(get('case-secure-pending').settlement.tier_source).toBe('pending');
        expect(get('case-secret-1').settlement.tier).toBe(LEVEL_SECRET);
        expect(Object.keys(get('case-secret-1').item).sort()).toEqual([
          'authored_at',
          'external_id',
          'part',
          'saved_at',
        ]);
      }

      expect(canaries).toHaveLength(10);
      for (const c of canaries) {
        const rec = bySourceAndId.get(`${c.source}::${c.provider_item_id}`)!;
        expect(rec.settlement.tier).toBe(c.level);
        if (c.level === LEVEL_SECRET) expect(rec.item.body_text).toBeUndefined();
        else expect(rec.item.body_text).toContain(c.token);
      }
      expect(bySourceAndId.get('x.bookmarks::700000000000000000')?.item.status).toBe('deleted');
      expect(bySourceAndId.get('x.bookmarks::800000000000000000')?.item.saved_at_estimated).toBe(
        true,
      );
      expect(bySourceAndId.get('x.bookmarks::910000000000000001')?.item.saved_at_estimated).toBe(
        false,
      );
      expect(xFolders.get('x-folder:xf-101')?.name).toBe('Systems Reading');
      expect(bySourceAndId.get(`${V1_WA_SOURCE}::wa-dm-voice`)?.item.body_text).toContain(
        'cedar samples',
      );
      expect(bySourceAndId.get('telegram.messages::tg-voice-1')?.item.body_text).toContain(
        '1180 degrees',
      );
      expect(bySourceAndId.get('dropbox.files::photo-kayak')?.item.body_text).toContain(
        'red kayak',
      );
      expect(bySourceAndId.get('dropbox.files::photo-kayak')?.settlement.tier).toBe(LEVEL_PRIVATE);
      expect(bySourceAndId.get('dropbox.files::photo-receipt')?.item.body_text).toContain('HW-209');
      expect(bySourceAndId.get('dropbox.files::photo-receipt')?.settlement.tier).toBe(
        LEVEL_PRIVATE,
      );
      expect(bySourceAndId.get('dropbox.files::photo-lab')?.settlement.tier).toBe(LEVEL_SECURE);
      expect(bySourceAndId.get('local.files::lf-scan-pdf')?.item.body_text).toContain('640.00');
      expect(bySourceAndId.get('local.files::lf-unreadable-bin')?.settlement.extract_error).toBe(
        'unsupported_binary_format',
      );

      const countVecs = (opts: ReadV1Options) =>
        [...readViaDoor(v1Root, sharedWorkDir, opts).batches()]
          .flatMap((b) => b.settlements.flatMap((s) => s.chunks))
          .filter((c) => c.embedding !== null).length;
      expect(countVecs({ carryVectors: false })).toBe(0);
      expect(countVecs({ carryVectors: true })).toBe(1859);
      const carriedChunks = [
        ...readViaDoor(v1Root, sharedWorkDir, { carryVectors: true }).batches(),
      ]
        .flatMap((b) => b.settlements.flatMap((s) => s.chunks))
        .filter((c) => c.embedding !== null);
      expect(carriedChunks[0]?.embedding_model).toBe(FIXTURE_EMBED_MODEL);
      expect(carriedChunks[0]?.embedding_provider).toBe('built-in');
      expect(carriedChunks[0]?.embedding_backend).toBe('local');
      expect(carriedChunks[0]?.embedding_current).toBe(true);
      expect(carriedChunks[0]?.embedding_stored_numbers).toBe(
        carriedChunks[0]!.embedding!.byteLength / Float32Array.BYTES_PER_ELEMENT,
      );
    },
  );

  archiveTest(
    'archived failed_terminal extraction settles as failed and preserves corrupt_pdf',
    (fixture) => {
      const { dir, sharedWorkDir } = fixture;
      const root = join(dir, 'archived-terminal-extraction');
      mkdirSync(root);
      createAuditEdgeCaseRoot(root);
      const settlement = [...readViaDoor(root, sharedWorkDir).batches()]
        .flatMap(({ settlements }) => settlements)
        .find(({ external_id }) => external_id === 'v1-ext-fail');
      expect(settlement && [settlement.extract_status, settlement.extract_error]).toEqual([
        'failed',
        'corrupt_pdf',
      ]);
    },
  );

  archiveTest('first-audit regressions on synthetic v1 schemas and edge cases', (fixture) => {
    const { dir, sharedWorkDir } = fixture;
    const edgeRoot = join(dir, 'audit-edge-root');
    mkdirSync(edgeRoot, { recursive: true });
    createAuditEdgeCaseRoot(edgeRoot);

    const batches = [
      ...readViaDoor(edgeRoot, sharedWorkDir, {
        carryVectors: true,
        compatibleEmbeddingModels: new Set(['compat-embed']),
      }).batches(),
    ];
    const itemsById = new Map<
      string,
      { batch: (typeof batches)[number]; item: MigratedItem; settle: MigratedItemSettlement }
    >();
    for (const b of batches) {
      for (let i = 0; i < b.batch.items.length; i += 1) {
        itemsById.set(b.batch.items[i]!.external_id, {
          batch: b,
          item: b.batch.items[i]!,
          settle: b.settlements[i]!,
        });
      }
    }

    // 1 & 2. Both sec-interrupted and sec-releasable cross with the exact 4-key Secret shape
    for (const id of ['sec-interrupted', 'sec-releasable'] as const) {
      const rec = itemsById.get(id)!;
      expect(rec.settle.tier).toBe(LEVEL_SECRET);
      expect(rec.settle.secret_tombstone).toBe(true);
      expect(rec.settle.chunks).toHaveLength(0);
      expect(rec.item).toEqual({
        external_id: id,
        part: 'files',
        authored_at: Date.parse(TS),
        saved_at: Date.parse(TS),
      });
      expect(
        rec.batch.batch.conversations?.some(
          (c) => c.external_id === 'conv-sec-hidden' || c.external_id === 'conv-sec-ok',
        ),
      ).toBe(false);
    }

    // 3. Multi-verdict same window
    expect(itemsById.get('multi-win-secure')!.settle.tier).toBe(LEVEL_SECURE);
    expect(itemsById.get('multi-win-secret')!.settle.tier).toBe(LEVEL_SECRET);
    expect(itemsById.get('multi-win-secret')!.item.body_text).toBeUndefined();

    // 4. Raw whitespace body (`a` + 1200 spaces + `b`) lands at 10 pending
    const ws = itemsById.get('ws-long-body')!;
    expect(ws.settle.tier).toBe(LEVEL_SECURE);
    expect(ws.settle.rejudge_pending).toBe(true);

    // 5. Dual-store with distinct bodies selects secure_local's body
    const dual = itemsById.get('dual-diff-body')!;
    expect(dual.settle.tier).toBe(LEVEL_SECURE);
    expect(dual.item.body_text).toBe('AUTHORITATIVE_SECURE_BODY');

    // 6. Stored vector facts + strict chunk hash check (no caller compatibility list)
    const vecGood = itemsById.get('vec-good')!.settle.chunks[0]!;
    expect(vecGood.embedding).not.toBeNull();
    expect(vecGood.embedding_model).toBe('compat-embed');
    expect(vecGood.embedding_provider).toBe('fixture');
    expect(vecGood.embedding_backend).toBe('local');
    expect(vecGood.embedding_epoch).toBe('1');
    expect(vecGood.embedding_current).toBe(true);
    expect(vecGood.embedding_stored_numbers).toBe(2);
    const vecBad = itemsById.get('vec-bad-hash')!.settle.chunks[0]!;
    expect(vecBad.embedding).toBeNull();
    expect(vecBad.embedding_current).toBe(false);
    expect(vecBad.embedding_stored_numbers).toBe(0);
    const vecOther = itemsById.get('vec-incompat')!.settle.chunks[0]!;
    expect(vecOther.embedding).not.toBeNull();
    expect(vecOther.embedding_model).toBe('incompat-embed');
    expect(vecOther.embedding_current).toBe(true);

    // 8. Missing media_judgments row -> Secure (10) pending
    const missingImg = itemsById.get('photo-missing-judgment')!;
    expect(missingImg.settle.tier).toBe(LEVEL_SECURE);
    expect(missingImg.settle.rejudge_pending).toBe(true);

    // 9. Shared archive-family store with two account_scope values emits separate account batches
    expect(itemsById.get('arc-alpha-1')!.batch.account_external_id).toBe('archive:imp-alpha');
    expect(itemsById.get('arc-beta-1')!.batch.account_external_id).toBe('archive:imp-beta');

    // 10. Legacy archive and legacy WhatsApp
    expect(itemsById.get('leg-arc-1')!.batch.source).toBe('archive-imports');
    expect(itemsById.get('leg-arc-1')!.batch.part).toBe('chat');
    expect(itemsById.get('leg-arc-1')!.settle.tier).toBe(LEVEL_SECURE);
    expect(itemsById.get('leg-wa-1')!.batch.source).toBe('whatsapp');
    expect(itemsById.get('leg-wa-1')!.settle.tier).toBe(LEVEL_SECURE);

    // 11. Standalone Linux `~/.config/olympus/tier-rules.json` discovery
    const linuxHome = join(dir, 'linux-home');
    const linuxData = join(linuxHome, '.local', 'share', 'olympus');
    const linuxCfg = join(linuxHome, '.config', 'olympus');
    mkdirSync(linuxData, { recursive: true });
    plantSettingsCopy(linuxCfg, 'tier-rules.json', {
      rules: [
        { id: 'linux-rule', strength: 'prior', tier: V1_TIERS.mid, match: { source: 'gmail' } },
      ],
    });
    expect(readViaDoor(linuxData, sharedWorkDir).ownerRules.map((r) => r.id)).toEqual([
      'linux-rule',
    ]);
  });

  archiveTest(
    'Named Fix 2: createV1Reader honors merged Limits.PUSH_BATCH_MAX_ITEMS with zero fallback to defaults',
    (fixture) => {
      const { v1Root, sharedWorkDir, defaultV2Dir } = fixture;
      const customLimits = { ...DEFAULT_LIMITS, PUSH_BATCH_MAX_ITEMS: 7 };
      const reader = createV1Reader({
        limits: customLimits,
        v1Roots: [v1Root],
        workDir: sharedWorkDir,
        v2DataDir: defaultV2Dir,
        ownerConfigDir: null,
      });
      const batches = [...reader.readSourceBatches(v1Root, { v1Sources: ['local.files'] })];
      expect(batches.length).toBeGreaterThan(1);
      for (const b of batches.slice(0, -1)) {
        expect(b.batch.items).toHaveLength(7);
        expect(b.batch.done).toBe(false);
      }
      expect(batches[batches.length - 1]!.batch.done).toBe(true);
      expect(batches.reduce((n, b) => n + b.batch.items.length, 0)).toBe(78);
    },
  );

  archiveTest(
    'Wall 1: source-settings chat-floors.json and privacy.json are yielded as rules and enforce floors',
    (fixture) => {
      const { dir, v1Root, sharedWorkDir } = fixture;
      const copyRoot = join(dir, 'wall1-chat-floors');
      cpSync(v1Root, copyRoot, { recursive: true });
      plantSettingsCopy(join(copyRoot, 'olympus-config'), 'chat-floors.json', {
        floors: [{ source: 'telegram', chat: 'tg-chat-zoe', tier: V1_TIERS.mid }],
      });
      const snap = readViaDoor(copyRoot, sharedWorkDir, { v1Sources: ['telegram.messages'] });
      expect(
        snap.ownerRules.some(
          (r) =>
            r.place === 'source_scope_rule' &&
            r.ruleInput.target_id === 'tg-chat-zoe' &&
            r.ruleInput.tier === LEVEL_SECURE,
        ),
      ).toBe(true);
      const zoe = [...snap.batches()]
        .flatMap((b) => b.settlements)
        .find((s) => s.external_id === 'tg-zoe-latest');
      expect(zoe?.tier).toBe(LEVEL_SECURE);
      expect(zoe?.rejudge_pending).toBe(false);
      expect(zoe?.tier_source).toBe('owner_rule');
    },
  );

  archiveTest(
    'names-only: files known by name only cross with no body, folder sync_mode=names_only, and zero extract work',
    (fixture) => {
      const { dir, sharedWorkDir } = fixture;
      const root = join(dir, 'names-only-root');
      const dbStores = join(root, 'sources', 'dropbox.files', '1', 'stores');
      const intDb = join(dbStores, `${V1_DOMAINS.internal}.sqlite`);
      const ldgDb = join(dbStores, `${V1_DOMAINS.internal}.tier-ledger.sqlite`);

      // 1. Explicit metadata_only folder in file-source-scopes.json
      const scopedFile = storeItemAndChunk({
        pk: 1,
        provider: 'dropbox',
        account: 'acct-1',
        conv: 'dropbox-files',
        id: 'db-names-scoped',
        title: 'archive-2021.zip',
        locator: '/Archive/archive-2021.zip',
        body: '',
        trust: V1_TRUST[V1_DOMAINS.internal],
        mime: 'application/zip',
        folderKeys: ['/Archive'],
        labels: [],
      });
      // 2. Implicit metadata-only file (content_read = 0, no chunks, no failed extraction job)
      const implicitFile = storeItemAndChunk({
        pk: 2,
        provider: 'dropbox',
        account: 'acct-1',
        conv: 'dropbox-files',
        id: 'db-names-implicit',
        title: 'raw-video.mov',
        locator: '/Media/raw-video.mov',
        body: '',
        trust: V1_TRUST[V1_DOMAINS.internal],
        mime: 'video/quicktime',
        folderKeys: ['/Media'],
        labels: [],
        bytesAvailable: 0,
      });
      // 3. Normal full-text file in an ingest folder
      const fullFile = storeItemAndChunk({
        pk: 3,
        provider: 'dropbox',
        account: 'acct-1',
        conv: 'dropbox-files',
        id: 'db-full-doc',
        title: 'notes.txt',
        locator: '/Docs/notes.txt',
        body: 'Full body text of notes.',
        trust: V1_TRUST[V1_DOMAINS.internal],
        mime: 'text/plain',
        folderKeys: ['/Docs'],
        labels: [],
      });
      writeV1Store(intDb, {
        sync_runs: [...scopedFile.sync_runs, ...implicitFile.sync_runs, ...fullFile.sync_runs],
        items: [...scopedFile.items, ...implicitFile.items, ...fullFile.items],
        chunks: [...scopedFile.chunks, ...implicitFile.chunks, ...fullFile.chunks],
      });
      writeV1Ledger(ldgDb, {
        tier_items: [
          {
            provider: 'dropbox',
            account_scope: 'acct-1',
            conversation_key: 'dropbox-files',
            provider_item_id: 'db-names-scoped',
            family: 'file',
            metadata_tier: V1_TIERS.low,
            content_tier: V1_TIERS.low,
            content_read: 0,
            decided_by: 'sniffer',
            reasons_json: '[]',
            engine_version: 'fixture',
            map_revision: 'fixture',
            decided_at: TS,
          },
          {
            provider: 'dropbox',
            account_scope: 'acct-1',
            conversation_key: 'dropbox-files',
            provider_item_id: 'db-names-implicit',
            family: 'file',
            metadata_tier: V1_TIERS.low,
            content_tier: V1_TIERS.low,
            content_read: 0,
            decided_by: 'sniffer',
            reasons_json: '[]',
            engine_version: 'fixture',
            map_revision: 'fixture',
            decided_at: TS,
          },
          {
            provider: 'dropbox',
            account_scope: 'acct-1',
            conversation_key: 'dropbox-files',
            provider_item_id: 'db-full-doc',
            family: 'file',
            metadata_tier: V1_TIERS.low,
            content_tier: V1_TIERS.low,
            content_read: 1,
            decided_by: 'sniffer',
            reasons_json: '[]',
            engine_version: 'fixture',
            map_revision: 'fixture',
            decided_at: TS,
          },
        ],
      });
      plantSettingsCopy(join(root, 'olympus-config'), 'file-source-scopes.json', {
        approvals: [
          fileScopeApproval('dropbox.files', [
            { key: '/Archive', state: 'metadata_only' },
            { key: '/Docs', state: 'ingest' },
          ]),
        ],
      });

      const batches = [...readViaDoor(root, sharedWorkDir).batches()];
      const foldersById = new Map(
        batches.flatMap((b) => b.batch.folders ?? []).map((f) => [f.external_id, f]),
      );
      const itemsById = new Map(
        batches.flatMap((b) =>
          b.batch.items.map((item, idx) => [
            item.external_id,
            { item, settle: b.settlements[idx]! },
          ]),
        ),
      );

      expect(foldersById.get('/Archive')?.sync_mode).toBe('names_only');
      expect(foldersById.get('/Media')?.sync_mode).toBeUndefined();
      expect(foldersById.get('/Docs')?.sync_mode).toBe('full');

      for (const id of ['db-names-scoped', 'db-names-implicit'] as const) {
        const { item, settle } = itemsById.get(id)!;
        expect(item.body_text).toBeNull();
        expect(item.attachment_ref).toBeUndefined();
        expect(settle.chunks).toEqual([]);
        expect(settle.extract_status).toBe('skipped');
        expect(settle.extract_error).toBeNull();
        expect(settle.tier).toBe(LEVEL_PRIVATE);
        expect(settle.rejudge_pending).toBe(false);
      }

      const full = itemsById.get('db-full-doc')!;
      expect(full.item.body_text).toBe('Full body text of notes.');
      expect(full.settle.extract_status).toBe('ready');
      expect(full.settle.chunks).toHaveLength(1);
    },
  );

  archiveTest(
    'work-folder safety: refuses non-owner-only permissions, root overlap, and insufficient free space',
    (fixture) => {
      const { dir, v1Root, sharedWorkDir, defaultV2Dir } = fixture;
      const looseWork = join(dir, 'loose-work');
      mkdirSync(looseWork, { mode: 0o755 });
      chmodSync(looseWork, 0o755);
      expect(() =>
        createV1Reader({
          limits: DEFAULT_LIMITS,
          v1Roots: [v1Root],
          workDir: looseWork,
          v2DataDir: defaultV2Dir,
          ownerConfigDir: null,
        }),
      ).toThrow(/owner_only/);

      const subRoot = join(dir, 'work-overlap-v1');
      const insideV1 = join(subRoot, 'nested-work');
      mkdirSync(insideV1, { recursive: true, mode: 0o700 });
      chmodSync(insideV1, 0o700);
      expect(() =>
        createV1Reader({
          limits: DEFAULT_LIMITS,
          v1Roots: [subRoot],
          workDir: insideV1,
          v2DataDir: defaultV2Dir,
          ownerConfigDir: null,
        }),
      ).toThrow(/overlaps_v1_root/);

      const sparseRoot = join(dir, 'sparse-wal-root');
      const sparseDb = join(sparseRoot, 'sources', 'local.files', '1', 'stores', 'internal.sqlite');
      const s1 = storeItemAndChunk({
        pk: 1,
        provider: 'local_files',
        account: 'acct-1',
        conv: 'c-sparse',
        id: 'sparse-1',
        title: 'sparse.txt',
        locator: '/sparse.txt',
        body: 'initial',
        trust: V1_TRUST[V1_DOMAINS.internal],
      });
      const s2 = storeItemAndChunk({
        pk: 2,
        provider: 'local_files',
        account: 'acct-1',
        conv: 'c-sparse',
        id: 'sparse-2',
        title: 'sparse2.txt',
        locator: '/sparse2.txt',
        body: 'pending',
        trust: V1_TRUST[V1_DOMAINS.internal],
      });
      const walFiles = writeV1WalSnapshot(
        sparseDb,
        { sync_runs: s1.sync_runs, items: s1.items, chunks: s1.chunks },
        { sync_runs: s2.sync_runs, items: s2.items, chunks: s2.chunks },
      );
      const impossibleBytes = 1_000_000_000_000_000; // number-ok: 1 PB sparse WAL size
      truncateSync(walFiles.walPath, impossibleBytes);
      const expectedNeeded = statSync(walFiles.dbPath).size + statSync(walFiles.walPath).size;
      expect(() => [...readViaDoor(sparseRoot, sharedWorkDir).batches()]).toThrow(
        new RegExp(`v1_stage_insufficient_space.*${expectedNeeded}`),
      );
    },
  );

  archiveTest(
    'Amendment 27 by-names cleanup: refuses and preserves a planted note inside a staged leaf',
    (fixture) => {
      const { dir, v1Root, defaultV2Dir } = fixture;
      const noteWork = makeWorkDir(dir, 'owned-dir-leaf-stranger');
      const firstReader = createV1Reader({
        limits: DEFAULT_LIMITS,
        v1Roots: [v1Root],
        workDir: noteWork,
        v2DataDir: defaultV2Dir,
        ownerConfigDir: null,
      });
      expect(
        firstReader.readDataRoot(v1Root, { v1Sources: ['local.files'] }).roots.length,
      ).toBeGreaterThan(0);
      const stageDir = join(noteWork, 'olympus-v1-stage');
      const tagBytes = readFileSync(join(stageDir, 'CACHEDIR.TAG'));
      const fakeLeaf = join(stageDir, `v1stage-${'a'.repeat(32)}`);
      mkdirSync(fakeLeaf, { mode: 0o700 });
      writeFileSync(join(fakeLeaf, 'CACHEDIR.TAG'), tagBytes, { mode: 0o600 });
      const plantedNote = join(fakeLeaf, 'caller-note.txt');
      writeFileSync(plantedNote, 'do-not-delete', { mode: 0o600 });

      expect(() =>
        createV1Reader({
          limits: DEFAULT_LIMITS,
          v1Roots: [v1Root],
          workDir: noteWork,
          v2DataDir: defaultV2Dir,
          ownerConfigDir: null,
        }),
      ).toThrow(/owned_dir_leaf_stranger/);
      expect(existsSync(plantedNote)).toBe(true);
      expect(readFileSync(plantedNote, 'utf8')).toBe('do-not-delete');
    },
  );
});
