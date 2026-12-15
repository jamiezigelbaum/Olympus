// Focused regressions for L14 bug fixes and privacy/parity walls:
// 1. backup.ts: v1 manifest.json & manifest.json.tmp never collide with backup manifest,
//    and forbidden sign-in/session/secret files are never opened or copied.
// 2. parity.ts: per-chunk vector count accuracy (carried vs owed) against Store.inspectImportedItems,
//    plus parity fail-closed checks (missing_item, level_below_v1, secret_content).
// 3. Level-floor wall: v1 owner force-lowest rule never lowers a Secure/Secret item.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountOriginalPath,
  createElevatedReadScope,
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type OpenStore,
  type Store,
} from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import { encodeFloat32Vector } from '../../../proving-ground/archive/util.ts';
import { V1_DOMAINS, V1_TIERS, V1_TRUST } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1OwnerConfig,
  writeV1People,
  writeV1SecretLocations,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { migrateV1, type ParityRow } from '../src/index.ts';
import {
  V1_VECTOR_BACKEND,
  V1_VECTOR_DIMENSION,
  V1_VECTOR_MODEL_ID,
  V1_VECTOR_PROVIDER,
} from '../src/write/v1-vector-facts.ts';
import {
  BODY,
  TIMESTAMP,
  ledgerRow,
  locationRow,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';

function makePaths(dir: string) {
  const root = join(dir, 'v1');
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const backupDir = join(dir, 'backups');
  for (const p of [root, dataDir, workDir, backupDir]) {
    mkdirSync(p, { recursive: true, mode: 0o700 });
  }
  return { root, dataDir, workDir, backupDir };
}

function makeVector(seed: number): Uint8Array {
  const arr = new Float32Array(V1_VECTOR_DIMENSION);
  arr[seed % V1_VECTOR_DIMENSION] = 1;
  return encodeFloat32Vector(arr);
}

function writeMultiChunkV1Item(
  root: string,
  opts: { id: string; chunkCount: number; vectorizedChunks: number; tier?: string },
) {
  const subject = { id: opts.id, account: 'vec-acct' };
  const base = storeRows(subject, BODY);
  const chunks = Array.from({ length: opts.chunkCount }, (_, idx) => {
    const text = `Chunk ${idx} body for ${opts.id}`;
    const hash = sha256Hex(text);
    return {
      chunk_pk: idx + 1,
      item_pk: 1,
      chunk_index: idx,
      bounded_text: text,
      content_hash: hash,
      indexed_at: TIMESTAMP,
      embedding_input_hash: hash,
    };
  });
  const embeddings = chunks.slice(0, opts.vectorizedChunks).map((c, idx) => ({
    chunk_pk: c.chunk_pk,
    item_pk: c.item_pk,
    content_hash: c.embedding_input_hash,
    model_id: V1_VECTOR_MODEL_ID,
    embedding: makeVector(idx + 1),
    embedded_at: TIMESTAMP,
  }));
  const stem = storeStem(root);
  writeV1Store(`${stem}.sqlite`, {
    sync_runs: base.sync_runs,
    items: base.items,
    chunks,
    embedding_models: [
      {
        model_id: V1_VECTOR_MODEL_ID,
        provider: V1_VECTOR_PROVIDER,
        embedding_backend: V1_VECTOR_BACKEND,
        dimension: V1_VECTOR_DIMENSION,
        embedding_epoch: 'test-epoch',
        cloud_embedding_eligible: 0,
        created_at: TIMESTAMP,
      },
    ],
    chunk_embeddings: embeddings,
  });
  const row = ledgerRow(subject);
  writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
    tier_items: [
      {
        ...row,
        metadata_tier: opts.tier ?? row.metadata_tier,
        content_tier: opts.tier ?? row.content_tier,
      },
    ],
  });
}

test('Bug #1 regression: backup isolates v1 files under files/ so manifest.json & manifest.json.tmp never collide, and excludes secrets', () =>
  withTempDir('migrate-v1-backup-collision-', async (dir) => {
    const p = makePaths(dir);
    writeMultiChunkV1Item(p.root, { id: 'backup-doc', chunkCount: 1, vectorizedChunks: 1 });

    // Plant colliding names AND forbidden secret/session files in v1 root
    const v1ManifestBytes = '{"v1_original_manifest":true}\n';
    const v1ManifestTmpBytes = 'temporary v1 payload\n';
    const nestedFileBytes = 'nested payload under files/\n';
    writeFileSync(join(p.root, 'manifest.json'), v1ManifestBytes);
    writeFileSync(join(p.root, 'manifest.json.tmp'), v1ManifestTmpBytes);
    mkdirSync(join(p.root, 'files'), { recursive: true });
    writeFileSync(join(p.root, 'files', 'note.txt'), nestedFileBytes);

    const forbiddenRelPaths = [
      'secrets.enc',
      'secrets.key',
      'handles.json',
      'worker.env',
      'session.db',
      'session/auth.json',
      'telegram_owner.session',
    ];
    for (const rel of forbiddenRelPaths) {
      const full = join(p.root, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, `SECRET_MATERIAL:${rel}`);
    }

    const openedPaths: string[] = [];
    const res = await migrateV1({
      ...p,
      limits: DEFAULT_LIMITS,
      onV1Open: (abs) => openedPaths.push(abs),
    });
    expect(res.exitCode).toBe(0);

    // Inspect the backup directory
    const backupNames = readdirSync(p.backupDir);
    expect(backupNames).toHaveLength(1);
    const backupPath = join(p.backupDir, backupNames[0]!);

    // Top-level manifest.json is the SHA-256 backup manifest, intact and valid JSON
    const manifest = JSON.parse(readFileSync(join(backupPath, 'manifest.json'), 'utf8')) as Record<
      string,
      string
    >;
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    expect(manifest['manifest.json']).toBe(sha(v1ManifestBytes));
    expect(manifest['manifest.json.tmp']).toBe(sha(v1ManifestTmpBytes));
    expect(manifest['files/note.txt']).toBe(sha(nestedFileBytes));

    // Backed-up v1 files live under files/ and match byte-for-byte
    expect(readFileSync(join(backupPath, 'files', 'manifest.json'), 'utf8')).toBe(v1ManifestBytes);
    expect(readFileSync(join(backupPath, 'files', 'manifest.json.tmp'), 'utf8')).toBe(
      v1ManifestTmpBytes,
    );
    expect(readFileSync(join(backupPath, 'files', 'files', 'note.txt'), 'utf8')).toBe(
      nestedFileBytes,
    );

    // Forbidden files were never opened or copied
    for (const rel of forbiddenRelPaths) {
      expect(manifest[rel]).toBeUndefined();
      expect(existsSync(join(backupPath, 'files', rel))).toBe(false);
      expect(openedPaths.some((abs) => abs.endsWith(rel))).toBe(false);
    }
  }));

test('Bug #2 regression: parity counts per-chunk carried vs owed vectors accurately (both mixed chunks and partial destination)', () =>
  withTempDir('migrate-v1-parity-vectors-', async (dir) => {
    // Part A: 3-chunk item with 2 vectorized chunks and 1 missing-vector chunk
    const p1 = makePaths(join(dir, 'mixed'));
    writeMultiChunkV1Item(p1.root, { id: 'mixed-3', chunkCount: 3, vectorizedChunks: 2 });
    const rowsA: ParityRow[] = [];
    const resA = await migrateV1({
      ...p1,
      limits: DEFAULT_LIMITS,
      onParityRow: (r) => rowsA.push(r),
    });
    expect(resA.exitCode).toBe(0);
    expect(resA.counts.carriedVectors).toBe(2);
    expect(resA.counts.owedVectors).toBe(1);
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0]!.codes).toContain('vector_owed');

    // Part B: 3-chunk item where all 3 qualify to carry, migrated cleanly -> 3 carried, 0 owed
    const p2 = makePaths(join(dir, 'full'));
    writeMultiChunkV1Item(p2.root, { id: 'full-3', chunkCount: 3, vectorizedChunks: 3 });
    const resB = await migrateV1({ ...p2, limits: DEFAULT_LIMITS });
    expect(resB.exitCode).toBe(0);
    expect(resB.counts.carriedVectors).toBe(3);
    expect(resB.counts.owedVectors).toBe(0);

    // Part C: Simulate destination holding only 1 vector out of 3 (holds.vectors=true, vector_count=1).
    // Before Bug #2 fix, parity saw holds.vectors===true and miscounted 3 carried / 0 owed.
    const partialRows: ParityRow[] = [];
    const wrappedOpen: OpenStore = async (dataDir, deps) => {
      const real = await openStore(dataDir, deps);
      return {
        ...real,
        inspectImportedItems: async (keys) => {
          const rows = await real.inspectImportedItems(keys);
          return rows.map((row) =>
            row ? { ...row, holds: { ...row.holds, vectors: true, vector_count: 1 } } : null,
          );
        },
      };
    };
    const resC = await migrateV1({
      ...p2,
      limits: DEFAULT_LIMITS,
      verifyOnly: true,
      openStore: wrappedOpen,
      onParityRow: (r) => partialRows.push(r),
    });
    expect(resC.exitCode).toBe(0);
    expect(resC.counts.carriedVectors).toBe(1);
    expect(resC.counts.owedVectors).toBe(2);
    expect(partialRows[0]!.codes).toContain('vector_owed');
  }));

test('Parity fails closed on missing_item, level_below_v1, and secret_content; owner force-lowest rule never lowers Secure items', () =>
  withTempDir('migrate-v1-parity-walls-', async (dir) => {
    const p = makePaths(dir);
    writeMultiChunkV1Item(p.root, {
      id: 'secure-doc',
      chunkCount: 1,
      vectorizedChunks: 1,
      tier: V1_TIERS.mid,
    });
    // Plant an owner force-lowest rule targeting local_files; it must NEVER lower a Secure v1 item
    writeV1OwnerConfig(join(p.root, 'olympus-config'), 'tier-rules.json', {
      schemaVersion: 1,
      rules: [
        {
          id: 'force-low-archive',
          source: 'local_files',
          match: { pathPrefix: '/archive' },
          tier: V1_TIERS.low,
          strength: 'force',
        },
      ],
    });

    const rows: ParityRow[] = [];
    const res = await migrateV1({
      ...p,
      limits: DEFAULT_LIMITS,
      onParityRow: (r) => rows.push(r),
    });
    expect(res.exitCode).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.v1Level).toBe(LEVEL_SECURE);
    expect(rows[0]!.v2Level).toBe(LEVEL_SECURE);

    // Helper to inject a corrupted inspection row during verifyOnly
    const runWithMutatedInspection = async (
      mutate: (
        row: NonNullable<Awaited<ReturnType<Store['inspectImportedItems']>>[number]>,
      ) => Awaited<ReturnType<Store['inspectImportedItems']>>[number],
    ) => {
      const wrappedOpen: OpenStore = async (dataDir, deps) => {
        const real = await openStore(dataDir, deps);
        return {
          ...real,
          inspectImportedItems: async (keys) => {
            const inspected = await real.inspectImportedItems(keys);
            return inspected.map((r) => (r ? mutate(r) : null));
          },
        };
      };
      return migrateV1({
        ...p,
        limits: DEFAULT_LIMITS,
        verifyOnly: true,
        openStore: wrappedOpen,
      });
    };

    const missing = await runWithMutatedInspection(() => null);
    expect(missing.exitCode).toBe(1);
    expect(missing.codes).toContain('missing_item');

    const lowered = await runWithMutatedInspection((r) => ({ ...r, tier: LEVEL_PRIVATE }));
    expect(lowered.exitCode).toBe(1);
    expect(lowered.codes).toContain('level_below_v1');

    const leakedSecret = await runWithMutatedInspection((r) => ({
      ...r,
      tier: LEVEL_SECRET,
      holds: { text: false, pieces: false, vectors: true, vector_count: 1, search_rows: false },
    }));
    expect(leakedSecret.exitCode).toBe(1);
    expect(leakedSecret.codes).toContain('secret_content');
    assert.ok(leakedSecret.codes.length >= 1);
  }));

test('Kept originals are copied for non-Secret items and never copied for Secret items', () =>
  withTempDir('migrate-v1-originals-secret-', async (dir) => {
    const p = makePaths(dir);
    const mediaDir = join(p.root, 'raw', 'whatsapp', 'media');
    mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
    const liveFile = join(mediaDir, 'live.wav');
    const secretFile = join(mediaDir, 'secret.wav');
    writeFileSync(liveFile, 'LIVE_AUDIO_BYTES');
    writeFileSync(secretFile, 'SECRET_AUDIO_BYTES');

    const liveSubj = { id: 'wa-live-orig', account: 'orig-acct' };
    const secretSubj = { id: 'wa-secret-orig', account: 'orig-acct' };
    const screenedSubj = { id: 'wa-screened-secret-orig', account: 'orig-acct' };
    const screenedFile = join(mediaDir, 'screened.wav');
    writeFileSync(screenedFile, 'SCREENED_SECRET_AUDIO_BYTES');
    const r1 = storeRows(liveSubj, 'Live voice note transcript', 1);
    const r2 = storeRows(secretSubj, 'Secret voice note transcript', 2);
    const r3 = storeRows(
      screenedSubj,
      `My private key is ${'-----BEGIN OPENSSH ' + 'PRIVATE KEY-----'}\nb3BlbnNzaC1rZXktdjEAAAA=\n-----END OPENSSH PRIVATE KEY-----`,
      3,
    );
    const stem = storeStem(p.root);
    writeV1Store(`${stem}.sqlite`, {
      sync_runs: [...r1.sync_runs, ...r2.sync_runs, ...r3.sync_runs],
      items: [
        {
          ...r1.items[0]!,
          mime_type: 'audio/wav',
          deferred_locator: `whatsapp-media-file:v1:${liveFile}`,
          bytes_available: 1,
          size_bytes: 16,
        },
        {
          ...r2.items[0]!,
          mime_type: 'audio/wav',
          deferred_locator: `whatsapp-media-file:v1:${secretFile}`,
          bytes_available: 1,
          size_bytes: 18,
        },
        {
          ...r3.items[0]!,
          mime_type: 'audio/wav',
          deferred_locator: `whatsapp-media-file:v1:${screenedFile}`,
          bytes_available: 1,
          size_bytes: 27,
        },
      ],
      chunks: [...r1.chunks, ...r2.chunks, ...r3.chunks],
    });
    writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
      tier_items: [
        ledgerRow(liveSubj),
        {
          ...ledgerRow(secretSubj),
          metadata_tier: V1_TIERS.secret,
          content_tier: V1_TIERS.secret,
        },
        ledgerRow(screenedSubj),
      ],
    });

    const rows: ParityRow[] = [];
    const res = await migrateV1({ ...p, limits: DEFAULT_LIMITS, onParityRow: (r) => rows.push(r) });
    expect(res.exitCode).toBe(0);
    expect(res.counts.originalsCopied).toBe(1);
    expect(res.counts.originalsSkippedSecret).toBe(1);

    const store = await openStore(p.dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: (await import('@olympus/memory-core/secrets')).createSecretScreen(),
      readonly: true,
    });
    try {
      const acct = (await store.listAccounts())[0]!;
      const liveRow = rows.find((r) => r.v1Id === 'wa-live-orig')!;
      const secretRow = rows.find((r) => r.v1Id === 'wa-secret-orig')!;
      const screenedRow = rows.find((r) => r.v1Id === 'wa-screened-secret-orig')!;
      expect(readFileSync(accountOriginalPath(p.dataDir, acct.id, liveRow.v2Id!), 'utf8')).toBe(
        'LIVE_AUDIO_BYTES',
      );
      expect(existsSync(accountOriginalPath(p.dataDir, acct.id, secretRow.v2Id!))).toBe(false);
      expect(existsSync(accountOriginalPath(p.dataDir, acct.id, screenedRow.v2Id!))).toBe(false);
      expect(screenedRow.v2Level).toBe(LEVEL_SECRET);
    } finally {
      await store.close();
    }
  }));

test('Gate 1 regression: adding a new identity matching a force-lowest sender rule to an existing person never lowers their Secure item', () =>
  withTempDir('migrate-v1-late-person-rule-', async (dir) => {
    const p = makePaths(dir);
    // 1. Pre-populate a Secure item authored by person-alice via her primary email
    const subject = { id: 'alice-secure-doc', account: 'acct-1', provider: 'gmail' };
    const base = storeRows(subject, 'Sensitive medical summary for Alice.');
    const stem = storeStem(p.root, 'internal', 'gmail.email');
    writeV1Store(`${stem}.sqlite`, {
      sync_runs: base.sync_runs.map((r) => ({ ...r, connector_id: 'gmail.email' })),
      items: [
        {
          ...base.items[0]!,
          family: 'email',
          sender_id: 'alice@primary.example',
        },
      ],
      chunks: base.chunks,
    });
    writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
      tier_items: [
        {
          ...ledgerRow(subject),
          family: 'email',
          metadata_tier: V1_TIERS.mid,
          content_tier: V1_TIERS.mid,
        },
      ],
    });
    // 2. People index links alice@primary.example AND alice@newsletter.example to the SAME person,
    //    while tier-rules.json sets a force-lowest rule on @newsletter.example.
    writeV1People(join(p.root, 'people-index.sqlite'), {
      people_persons: [
        {
          person_id: 'person-alice',
          display_name: 'Alice Example',
          is_owner: 0,
          name_shareable: 1,
          item_count: 1,
          linked_by_json: '[]',
        },
      ],
      people_identities: [
        {
          identity_key: 'sender:gmail:alice@primary.example',
          person_id: 'person-alice',
          provider: 'gmail',
          sender_id: 'alice@primary.example',
          sender_label: 'Alice',
          keys_json: JSON.stringify(['alice@primary.example', 'alice@newsletter.example']),
          names_json: JSON.stringify(['Alice']),
          is_owner: 0,
          item_count: 1,
          link_reason: 'email',
        },
      ],
    });
    writeV1OwnerConfig(join(p.root, 'olympus-config'), 'tier-rules.json', {
      schemaVersion: 1,
      rules: [
        {
          id: 'force-low-newsletter',
          source: 'gmail',
          match: { sender: '@newsletter.example' },
          tier: V1_TIERS.low,
          strength: 'force',
        },
      ],
    });

    const first = await migrateV1({ ...p, limits: DEFAULT_LIMITS });
    expect(first.exitCode).toBe(0);

    // Re-verify strictly in --verify-only mode: alice-secure-doc MUST remain Secure (10), never lowered to Private (0)
    const rows: ParityRow[] = [];
    const verified = await migrateV1({
      ...p,
      limits: DEFAULT_LIMITS,
      verifyOnly: true,
      onParityRow: (r) => rows.push(r),
    });
    expect(verified.exitCode).toBe(0);
    expect(verified.codes).toEqual([]);
    const aliceRow = rows.find((r) => r.v1Id === 'alice-secure-doc');
    assert.ok(aliceRow, 'alice-secure-doc parity row must exist');
    expect(aliceRow.v1Level).toBe(LEVEL_SECURE);
    expect(aliceRow.v2Level).toBe(LEVEL_SECURE);
  }));

test('Trial 1 regression: tombstoned superseded secure_local copy after move to internal keeps live body/chunks while preserving Wall 1 floor & Secret finality', () =>
  withTempDir('migrate-v1-tombstoned-moved-', async (tmp) => {
    const p = makePaths(tmp);
    const movedSubj = { id: 'moved-live-1', account: 'acct-moved' };
    const secretSubj = { id: 'secret-tomb-2', account: 'acct-moved' };
    const movedLive = storeRows(
      movedSubj,
      'Full body text of moved live item that must never be lost.',
      1,
      V1_TRUST[V1_DOMAINS.internal],
    );
    const secretLive = storeRows(
      secretSubj,
      'Secret text that must be stripped by Wall 1 finality.',
      2,
      V1_TRUST[V1_DOMAINS.internal],
    );

    // Live copies in internal.sqlite after v1 moved items from secure_local -> internal
    const movedChunk = movedLive.chunks[0]!;
    writeV1Store(`${storeStem(p.root, V1_DOMAINS.internal)}.sqlite`, {
      sync_runs: [...movedLive.sync_runs, ...secretLive.sync_runs],
      items: [...movedLive.items, ...secretLive.items],
      chunks: [...movedLive.chunks, ...secretLive.chunks],
      embedding_models: [
        {
          model_id: V1_VECTOR_MODEL_ID,
          provider: V1_VECTOR_PROVIDER,
          embedding_backend: V1_VECTOR_BACKEND,
          dimension: V1_VECTOR_DIMENSION,
          embedding_epoch: 'test-epoch',
          cloud_embedding_eligible: 0,
          created_at: TIMESTAMP,
        },
      ],
      chunk_embeddings: [
        {
          chunk_pk: movedChunk.chunk_pk,
          item_pk: movedChunk.item_pk,
          content_hash: movedChunk.embedding_input_hash,
          model_id: V1_VECTOR_MODEL_ID,
          embedding: makeVector(1),
          embedded_at: TIMESTAMP,
        },
      ],
    });

    // Old tombstoned copies in secure_local.sqlite left behind by v1 router
    const movedOld = storeRows(movedSubj, '', 1, V1_TRUST[V1_DOMAINS.secureLocal]);
    const secretOld = storeRows(secretSubj, '', 2, 'S'.concat('5'));
    writeV1Store(`${storeStem(p.root, V1_DOMAINS.secureLocal)}.sqlite`, {
      sync_runs: [...movedOld.sync_runs, ...secretOld.sync_runs],
      items: [
        { ...movedOld.items[0]!, tombstoned: 1 },
        { ...secretOld.items[0]!, tombstoned: 1 },
      ],
    });

    // Ledger confirms both items were routed to internal
    writeV1Ledger(`${storeStem(p.root, V1_DOMAINS.secureLocal)}.tier-ledger.sqlite`, {
      tier_items: [
        {
          ...ledgerRow(movedSubj),
          metadata_tier: V1_TIERS.low,
          content_tier: V1_TIERS.low,
          stored_trust_domain: V1_DOMAINS.internal,
          stored_trust_tier: V1_TRUST[V1_DOMAINS.internal],
          routed: 1,
        },
        {
          ...ledgerRow(secretSubj),
          metadata_tier: V1_TIERS.low,
          content_tier: V1_TIERS.low,
          stored_trust_domain: V1_DOMAINS.internal,
          stored_trust_tier: V1_TRUST[V1_DOMAINS.internal],
          routed: 1,
        },
      ],
      tier_copies: [
        {
          provider: 'local_files',
          account_scope: 'acct-moved',
          conversation_key: 'archive-conversation',
          provider_item_id: 'moved-live-1',
          corpus_id: 'internal-corpus',
          trust_domain: V1_DOMAINS.internal,
          layers: 'both',
          copy_state: 'current',
          generation: 2,
          updated_at: TIMESTAMP,
        },
        {
          provider: 'local_files',
          account_scope: 'acct-moved',
          conversation_key: 'archive-conversation',
          provider_item_id: 'secret-tomb-2',
          corpus_id: 'internal-corpus',
          trust_domain: V1_DOMAINS.internal,
          layers: 'both',
          copy_state: 'current',
          generation: 2,
          updated_at: TIMESTAMP,
        },
      ],
    });

    const first = await migrateV1({ ...p, limits: DEFAULT_LIMITS });
    expect(first.exitCode).toBe(0);
    expect(first.codes).toEqual([]);

    const store = await openStore(p.dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    try {
      const accts = await store.listAccounts({ source: 'local-files' });
      expect(accts).toHaveLength(1);
      const [moved, secret] = await store.inspectImportedItems([
        {
          account_id: accts[0]!.id,
          source: 'local-files',
          part: 'files',
          external_id: 'moved-live-1',
        },
        {
          account_id: accts[0]!.id,
          source: 'local-files',
          part: 'files',
          external_id: 'secret-tomb-2',
        },
      ]);
      assert.ok(moved, 'moved-live-1 must exist in v2 store');
      expect(moved.status).toBe('live');
      expect(moved.tier).toBe(LEVEL_SECURE); // Wall 1 floor holds
      expect(moved.holds.text).toBe(true);
      expect(moved.holds.pieces).toBe(true);
      expect(moved.holds.vector_count).toBe(1);

      assert.ok(secret, 'secret-tomb-2 must exist in v2 store');
      expect(secret.tier).toBe(LEVEL_SECRET); // Secret finality from older Secret copy still wins
      expect(secret.holds.text).toBe(false);
      expect(secret.holds.pieces).toBe(false);
    } finally {
      await store.close();
    }
  }));

test('Trial 2 regression: parents stream before cross-store children and orphaned attachments migrate cleanly without crashing', () =>
  withTempDir('migrate-v1-parent-order-', async (tmp) => {
    const p = makePaths(tmp);
    const parentSubj = { id: 'email-parent-1', account: 'acct-mail' };
    const childSubj = { id: 'email-att-1', account: 'acct-mail' };
    const orphanSubj = { id: 'email-att-orphan', account: 'acct-mail' };

    const childRows = storeRows(
      childSubj,
      'Attachment body whose parent lives in secure_local.',
      1,
      V1_TRUST[V1_DOMAINS.internal],
    );
    const orphanRows = storeRows(
      orphanSubj,
      'Orphan attachment whose parent was pruned in v1.',
      2,
      V1_TRUST[V1_DOMAINS.internal],
    );
    // Put BOTH child attachments in internal.sqlite (scanned BEFORE secure_local.sqlite!)
    writeV1Store(`${storeStem(p.root, V1_DOMAINS.internal)}.sqlite`, {
      sync_runs: [...childRows.sync_runs, ...orphanRows.sync_runs],
      items: [
        { ...childRows.items[0]!, parent_local_item_id: 'file-parent-99' },
        { ...orphanRows.items[0]!, parent_local_item_id: 'file-missing-999' },
      ],
      chunks: [...childRows.chunks, ...orphanRows.chunks],
    });

    // Put the parent email ONLY in secure_local.sqlite (scanned AFTER internal.sqlite!)
    const parentRows = storeRows(
      parentSubj,
      'Parent email stored in secure_local.',
      99,
      V1_TRUST[V1_DOMAINS.secureLocal],
    );
    writeV1Store(`${storeStem(p.root, V1_DOMAINS.secureLocal)}.sqlite`, {
      sync_runs: parentRows.sync_runs,
      items: [{ ...parentRows.items[0]!, local_item_id: 'file-parent-99' }],
      chunks: parentRows.chunks,
    });

    const res = await migrateV1({ ...p, limits: DEFAULT_LIMITS });
    expect(res.exitCode).toBe(0);
    expect(res.codes).toEqual([]);

    const verify = await migrateV1({ ...p, limits: DEFAULT_LIMITS, verifyOnly: true });
    expect(verify.exitCode).toBe(0);
    expect(verify.codes).toEqual([]);

    const store = await openStore(p.dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    try {
      const accts = await store.listAccounts({ source: 'local-files' });
      expect(accts).toHaveLength(1);
      const [parent, child, orphan] = await store.inspectImportedItems([
        {
          account_id: accts[0]!.id,
          source: 'local-files',
          part: 'files',
          external_id: 'email-parent-1',
        },
        {
          account_id: accts[0]!.id,
          source: 'local-files',
          part: 'files',
          external_id: 'email-att-1',
        },
        {
          account_id: accts[0]!.id,
          source: 'local-files',
          part: 'files',
          external_id: 'email-att-orphan',
        },
      ]);
      assert.ok(parent && child && orphan, 'all three items must be migrated');
      expect(parent.tier).toBe(LEVEL_SECURE);
      expect(child.tier).toBe(LEVEL_SECURE);
      expect(child.holds.text).toBe(true);
      expect(orphan.holds.text).toBe(true);
    } finally {
      await store.close();
    }
  }));

test('Sparta regression: whole_account=false in file-source-scopes.json matches path prefixes so ingest subfolders keep body and chunks', () =>
  withTempDir('migrate-v1-file-scopes-', async (tmp) => {
    const p = makePaths(tmp);
    const ingestSubj = { id: 'file-ingest-1', account: 'acct-files' };
    const metaSubj = { id: 'file-meta-2', account: 'acct-files' };
    const outsideSubj = { id: 'file-outside-3', account: 'acct-files' };

    const ingestRows = storeRows(
      ingestSubj,
      'Indexed document inside approved ingest subfolder.',
      1,
      V1_TRUST[V1_DOMAINS.internal],
    );
    const metaRows = storeRows(
      metaSubj,
      'Metadata-only archive document whose body must be stripped.',
      2,
      V1_TRUST[V1_DOMAINS.internal],
    );
    const outsideRows = storeRows(
      outsideSubj,
      'Unselected folder document whose body must be stripped.',
      3,
      V1_TRUST[V1_DOMAINS.internal],
    );

    writeV1Store(`${storeStem(p.root, V1_DOMAINS.internal)}.sqlite`, {
      sync_runs: [...ingestRows.sync_runs, ...metaRows.sync_runs, ...outsideRows.sync_runs],
      items: [
        { ...ingestRows.items[0]!, locator_uri: '/Projects/Nested/design.md' },
        { ...metaRows.items[0]!, locator_uri: '/Archive/2020/old.pdf' },
        { ...outsideRows.items[0]!, locator_uri: '/Unselected/random.txt' },
      ],
      chunks: [...ingestRows.chunks, ...metaRows.chunks, ...outsideRows.chunks],
    });

    mkdirSync(join(p.root, 'olympus-config'), { recursive: true });
    writeFileSync(
      join(p.root, 'olympus-config', 'file-source-scopes.json'),
      JSON.stringify({
        version: 1,
        approvals: [
          {
            source_id: 'local.files',
            account_generation: 'gen-1',
            revision: 'rev-1',
            status: 'approved',
            approved_at: TIMESTAMP,
            whole_account: false,
            selections: [
              { key: '/Projects', state: 'ingest' },
              { key: '/Archive', state: 'metadata_only' },
            ],
          },
        ],
      }),
    );

    const ownerConfigDir = join(p.root, 'olympus-config');
    const res = await migrateV1({ ...p, ownerConfigDir, limits: DEFAULT_LIMITS });
    expect(res.exitCode).toBe(0);
    expect(res.codes).toEqual([]);

    const verify = await migrateV1({
      ...p,
      ownerConfigDir,
      limits: DEFAULT_LIMITS,
      verifyOnly: true,
    });
    expect(verify.exitCode).toBe(0);
    expect(verify.codes).toEqual([]);

    const store = await openStore(p.dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    try {
      const accts = await store.listAccounts({ source: 'local-files' });
      expect(accts).toHaveLength(1);
      const [ingested, metaOnly, outside] = await store.inspectImportedItems([
        {
          account_id: accts[0]!.id,
          source: 'local-files',
          part: 'files',
          external_id: 'file-ingest-1',
        },
        {
          account_id: accts[0]!.id,
          source: 'local-files',
          part: 'files',
          external_id: 'file-meta-2',
        },
        {
          account_id: accts[0]!.id,
          source: 'local-files',
          part: 'files',
          external_id: 'file-outside-3',
        },
      ]);
      assert.ok(ingested && metaOnly && outside, 'all three file items must exist');
      expect(ingested.holds.text).toBe(true);
      expect(ingested.holds.pieces).toBe(true);
      expect(metaOnly.holds.pieces).toBe(false);
      expect(outside.holds.pieces).toBe(false);
    } finally {
      await store.close();
    }
  }));

test('2.0.1 regression: Telegram migration preserves colliding per-chat message IDs, isolates tiers/secrets across chats, fixes parent links, and uses canonical chat:id external_ids', () =>
  withTempDir('migrate-v1-telegram-4tuple-', async (tmp) => {
    const p = makePaths(tmp);
    const tgDir = join(p.root, 'sources', 'telegram.messages', '1', 'stores');
    mkdirSync(tgDir, { recursive: true, mode: 0o700 });
    const acct = 'telegram.acct1';
    const chatA = '-1001577711241';
    const chatB = '-1001688680296';

    const makeItem = (
      itemPk: number,
      conv: string,
      id: string,
      text: string,
      opts: {
        parentLocalId?: string;
        mimeType?: string;
        trustTier?: string;
        senderLabel?: string;
      } = {},
    ) => {
      const hash = sha256Hex(text);
      return {
        item: {
          item_pk: itemPk,
          family: 'chat',
          local_item_id: `${acct}:${conv}:${id}`,
          parent_local_item_id: opts.parentLocalId ?? null,
          provider: 'telegram',
          account_scope: acct,
          provider_conversation_id: conv,
          provider_item_id: id,
          title: conv === chatA ? 'Chat A' : 'Chat B',
          mime_type: opts.mimeType ?? 'text/plain',
          authored_at: TIMESTAMP,
          fetched_at: TIMESTAMP,
          indexed_at: TIMESTAMP,
          content_hash: hash,
          trust_tier: opts.trustTier ?? V1_TRUST[V1_DOMAINS.internal],
          tombstoned: 0,
          sync_run_id: `run-${itemPk}`,
          sender_id: conv === chatA ? 'user-a' : 'user-b',
          sender_label: opts.senderLabel ?? (conv === chatA ? 'Alice' : 'Kilgore Trout'),
          sender_is_owner: 0,
        },
        chunk: {
          chunk_pk: itemPk,
          item_pk: itemPk,
          chunk_index: 0,
          bounded_text: text,
          content_hash: hash,
          indexed_at: TIMESTAMP,
        },
        syncRun: {
          sync_run_id: `run-${itemPk}`,
          corpus_id: `corpus-${itemPk}`,
          connector_id: 'telegram',
          status: 'completed',
          started_at: TIMESTAMP,
        },
      };
    };

    const a98082 = makeItem(1, chatA, '98082', 'Chat A message 98082');
    const b98082 = makeItem(2, chatB, '98082', 'Chat B message 98082');
    const b98082Child = makeItem(3, chatB, '98082#child:media', 'Chat B photo caption', {
      parentLocalId: `${acct}:${chatB}:98082`,
      mimeType: 'image/jpeg',
    });
    const b98083 = makeItem(4, chatB, '98083', 'Chat B Kilgore message 98083');
    const a98084 = makeItem(5, chatA, '98084', 'Chat A message 98084');
    const b98084 = makeItem(6, chatB, '98084', 'Chat B message 98084 with override');

    writeV1Store(join(tgDir, `${V1_DOMAINS.internal}.sqlite`), {
      sync_runs: [
        a98082.syncRun,
        b98082.syncRun,
        b98082Child.syncRun,
        b98083.syncRun,
        a98084.syncRun,
        b98084.syncRun,
      ],
      items: [a98082.item, b98082.item, b98082Child.item, b98083.item, a98084.item, b98084.item],
      chunks: [
        a98082.chunk,
        b98082.chunk,
        b98082Child.chunk,
        b98083.chunk,
        a98084.chunk,
        b98084.chunk,
      ],
    });

    // Chat A has a Secret message 98083 (same numeric ID as Chat B's live Internal 98083!).
    writeV1SecretLocations(join(tgDir, `${V1_DOMAINS.secureLocal}.secret-locations.sqlite`), {
      secret_locations: [
        locationRow({ id: '98083', account: acct, provider: 'telegram', conversation: chatA }, 0),
      ],
    });

    const tgLedger = (conversation: string, id: string) => ({
      ...ledgerRow({ id, account: acct, provider: 'telegram', conversation }),
      family: 'chat',
      stored_trust_domain: V1_DOMAINS.internal,
      stored_trust_tier: V1_TRUST[V1_DOMAINS.internal],
      routed: 1,
    });

    // Ledger has low tier for Chat B 98083 and a manual Confidential override ONLY for Chat B 98084.
    writeV1Ledger(join(tgDir, `${V1_DOMAINS.secureLocal}.tier-ledger.sqlite`), {
      tier_items: [
        tgLedger(chatA, '98082'),
        tgLedger(chatB, '98082'),
        tgLedger(chatB, '98083'),
        tgLedger(chatA, '98084'),
        tgLedger(chatB, '98084'),
      ],
      tier_overrides: [
        {
          provider: 'telegram',
          account_scope: acct,
          conversation_key: chatB,
          provider_item_id: '98084',
          override_json: JSON.stringify({ kind: 'tier', tier: V1_TIERS.mid }),
          set_at: TIMESTAMP,
        },
      ],
    });

    const res = await migrateV1({ ...p, limits: DEFAULT_LIMITS });
    expect(res.exitCode).toBe(0);
    expect(res.codes).toEqual([]);

    const verify = await migrateV1({ ...p, limits: DEFAULT_LIMITS, verifyOnly: true });
    expect(verify.exitCode).toBe(0);
    expect(verify.codes).toEqual([]);

    const store = await openStore(p.dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    try {
      const accts = await store.listAccounts({ source: 'telegram' });
      expect(accts).toHaveLength(1);
      const accountId = accts[0]!.id;
      const extIds = [
        `${chatA}:98082`,
        `${chatB}:98082`,
        `${chatB}:98082#child:media`,
        `${chatA}:98083`,
        `${chatB}:98083`,
        `${chatA}:98084`,
        `${chatB}:98084`,
      ];
      const inspected = await store.inspectImportedItems(
        extIds.map((external_id) => ({
          account_id: accountId,
          source: 'telegram',
          part: 'messages',
          external_id,
        })),
      );
      const [iA82, iB82, iB82Child, iA83, iB83, iA84, iB84] = inspected;
      assert.ok(
        iA82 && iB82 && iB82Child && iA83 && iB83 && iA84 && iB84,
        'all 7 colliding Telegram items across both chats must exist under canonical chat:id keys',
      );

      // Secret isolation across chats sharing numeric ID 98083
      expect(iA83.tier).toBe(LEVEL_SECRET);
      expect(iA83.holds.text).toBe(false);
      expect(iB83.tier).toBe(LEVEL_PRIVATE);
      expect(iB83.holds.text).toBe(true);

      // Manual tier override isolation across chats sharing numeric ID 98084
      expect(iA84.tier).toBe(LEVEL_PRIVATE);
      expect(iB84.tier).toBe(LEVEL_SECURE);

      // Child parent_item_id points to Chat B's 98082 (same conversation), never Chat A's!
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test',
        reason: 'verify telegram parent link',
      });
      const [itemB82, itemB82Child, itemB83] = await store.getItems(scope, [
        iB82.item_id,
        iB82Child.item_id,
        iB83.item_id,
      ]);
      assert.ok(itemB82 && itemB82Child && itemB83);
      expect(itemB82Child.parent_item_id).toBe(itemB82.id);
      expect(itemB82Child.conversation_id).toBe(itemB82.conversation_id);
      expect(itemB83.body_text).toBe('Chat B Kilgore message 98083');
    } finally {
      await store.close();
    }
  }));
