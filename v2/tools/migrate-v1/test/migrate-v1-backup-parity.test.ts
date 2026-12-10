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
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type OpenStore,
  type Store,
} from '@olympus/memory-core';
import { openStore } from '@olympus/memory-core/store';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import { encodeFloat32Vector } from '../../../proving-ground/archive/util.ts';
import { V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1OwnerConfig,
  writeV1People,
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
import { BODY, TIMESTAMP, ledgerRow, storeRows, storeStem } from './reader-door-fixtures.ts';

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
      'My private key is -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA=\n-----END OPENSSH PRIVATE KEY-----',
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
