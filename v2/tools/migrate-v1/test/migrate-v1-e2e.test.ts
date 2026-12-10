// End-to-end v1 -> v2 migration, Secret finality, Section 12 settlement, people/rules,
// idempotent re-run, --verify-only parity, and folder-guard tests (zero mocks).

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  type ImportedItemInspection,
} from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { buildCanaries } from '../../../proving-ground/archive/world.ts';
import { SeededRng } from '../../../proving-ground/archive/util.ts';
import { writeV1DataRoot } from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { migrateV1, type ParityRow } from '../src/index.ts';
import { V1_VECTOR_MODEL_ID } from '../src/write/v1-vector-facts.ts';

const TINY_WAV = Buffer.from(
  '524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100',
  'hex',
);

function buildSmallArchive(scratch: string, v1Root: string) {
  const ttsWork = join(scratch, 'tts-work');
  mkdirSync(ttsWork, { recursive: true, mode: 0o700 });
  const wavPath = join(ttsWork, 'fixture.wav');
  writeFileSync(wavPath, TINY_WAV);
  const speechProgram = join(ttsWork, 'fixture-tts.sh');
  writeFileSync(speechProgram, `#!/bin/sh\ncp ${JSON.stringify(wavPath)} "$4"\n`);
  chmodSync(speechProgram, 0o755);

  const rng = new SeededRng(42);
  const canaries = buildCanaries(rng);
  const summary = writeV1DataRoot({
    v1Root,
    rng,
    scale: 'small',
    canaries,
    speechProgram,
    workDir: ttsWork,
    embedModelId: V1_VECTOR_MODEL_ID,
  });
  return { canaries, summary };
}

function makePaths(dir: string) {
  const root = join(dir, 'v1');
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const backupDir = join(dir, 'backups');
  for (const p of [dataDir, workDir, backupDir]) mkdirSync(p, { recursive: true, mode: 0o700 });
  return { root, dataDir, workDir, backupDir };
}

test(
  'E2E migration: full synthetic archive, Section 12 settlement, Secret finality, people, rules, idempotency, and verify-only',
  () =>
    withTempDir('migrate-v1-e2e-', async (dir) => {
      const p = makePaths(dir);
      const { canaries } = buildSmallArchive(dir, p.root);

      const rows: ParityRow[] = [];
      const res = await migrateV1({
        ...p,
        limits: DEFAULT_LIMITS,
        onParityRow: (r) => rows.push(r),
      });

      expect(res.exitCode).toBe(0);
      expect(res.codes).toEqual([]);
      expect(res.writes).toBeGreaterThan(0);
      expect(rows.length).toBeGreaterThan(1_800);
      expect(res.counts.carriedVectors).toBe(2_359);
      expect(res.counts.owedVectors).toBe(0);
      expect(res.counts.transcripts).toBeGreaterThan(0);
      expect(res.counts.ocr).toBeGreaterThan(0);
      expect(res.counts.rejudge).toBeGreaterThan(0);

      // Every parity row has valid closed codes, unique v2Id, and tier >= v1Level
      const seenV2Ids = new Set<string>();
      for (const row of rows) {
        assert.ok(row.v2Id, `missing v2Id for ${row.source}/${row.v1Id}`);
        assert.ok(!seenV2Ids.has(row.v2Id), `duplicate v2Id ${row.v2Id}`);
        seenV2Ids.add(row.v2Id);
        assert.ok(row.v2Level !== null && row.v2Level >= row.v1Level, row.v1Id);
        assert.ok(row.codes.every((c) => /^[a-z][a-z0-9_]*$/.test(c)));
      }

      // Verify Store contents directly through Store APIs
      const store = await openStore(p.dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
        readonly: true,
      });
      try {
        const accounts = await store.listAccounts();
        expect(accounts.length).toBeGreaterThanOrEqual(10);

        const elevated = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'migrate-v1-e2e',
          reason: 'test-inspection',
        });

        // Verify Section 12 settlement cases on local.files (v2 source 'local-files', part 'files')
        const localAcct = accounts.find((a) => a.source === 'local-files' && a.part === 'files');
        assert.ok(localAcct, 'local-files account must exist');
        const caseIds = [
          'case-dual-store',
          'case-short-low',
          'case-long-excerpt-zero',
          'case-long-excerpt-partial',
          'case-long-owner-rule',
          'case-long-manual',
          'case-long-full-windows',
          'case-secret-1',
        ];
        const inspected = await store.inspectImportedItems(
          caseIds.map((external_id) => ({
            account_id: localAcct.id,
            source: localAcct.source,
            part: localAcct.part,
            external_id,
          })),
        );
        const byCase = new Map<string, ImportedItemInspection>();
        for (let i = 0; i < caseIds.length; i += 1) {
          const hit = inspected[i];
          assert.ok(hit, `expected migrated row for ${caseIds[i]}`);
          byCase.set(caseIds[i]!, hit);
        }

        expect(byCase.get('case-dual-store')!.tier).toBe(LEVEL_SECURE);
        expect(byCase.get('case-short-low')!.tier).toBe(LEVEL_PRIVATE);
        expect(byCase.get('case-long-excerpt-zero')!.tier).toBe(LEVEL_SECURE);
        expect(byCase.get('case-long-excerpt-partial')!.tier).toBe(LEVEL_SECURE);
        expect(byCase.get('case-long-owner-rule')!.tier).toBe(LEVEL_PRIVATE);
        expect(byCase.get('case-long-manual')!.tier).toBe(LEVEL_PRIVATE);
        expect(byCase.get('case-long-full-windows')!.tier).toBe(LEVEL_PRIVATE);

        const secretCase = byCase.get('case-secret-1')!;
        expect(secretCase.tier).toBe(LEVEL_SECRET);
        expect(secretCase.holds).toEqual({
          text: false,
          pieces: false,
          vectors: false,
          vector_count: 0,
          search_rows: false,
        });

        // Re-judge pending items keep tier_source = 'pending'
        const excerptZeroItem = await store.getItem(
          elevated,
          byCase.get('case-long-excerpt-zero')!.item_id,
        );
        expect(excerptZeroItem?.tier_source).toBe('pending');

        // Secret finality: zero Secret canaries searchable in v2 FTS even at elevated scope
        const secretCanaries = canaries.filter((c) => c.level === LEVEL_SECRET);
        expect(secretCanaries.length).toBeGreaterThan(0);
        for (const canary of secretCanaries) {
          const fts = await store.searchFts(elevated, {
            query: canary.token,
            limit: 10,
          });
          expect(fts.hits).toHaveLength(0);
        }

        // People + not_same exclusion (Maya Chen vs Maya Patel) preserved
        const mayaChen = await store.findIdentity({
          kind: 'handle',
          value_norm: 'mayachen_dev',
          source: 'x',
        });
        const mayaPatel = await store.findIdentity({
          kind: 'handle',
          value_norm: 'mayapatel_ops',
          source: 'x',
        });
        assert.ok(mayaChen && mayaPatel, 'both Maya identities must migrate');
        expect(mayaChen.person_id).not.toBe(mayaPatel.person_id);
        const exclusions = await store.listPeopleExclusions(mayaChen.person_id);
        expect(
          exclusions.some(
            (e) =>
              (e.person_a_id === mayaChen.person_id && e.person_b_id === mayaPatel.person_id) ||
              (e.person_a_id === mayaPatel.person_id && e.person_b_id === mayaChen.person_id),
          ),
        ).toBe(true);

        // Owner rules migrated
        const rulesPage = await store.listOwnerRules(null, { limit: 100 });
        expect(rulesPage.rules.length).toBeGreaterThanOrEqual(2);
      } finally {
        await store.close();
      }

      // Idempotent second run: zero writes, 'no_changes', backup skipped (still 1 backup dir)
      const backupsAfterFirst = readdirSync(p.backupDir);
      expect(backupsAfterFirst).toHaveLength(1);
      const second = await migrateV1({ ...p, limits: DEFAULT_LIMITS });
      expect(second.exitCode).toBe(0);
      expect(second.writes).toBe(0);
      expect(second.codes).toContain('no_changes');
      expect(readdirSync(p.backupDir)).toEqual(backupsAfterFirst);

      // --verify-only mode: read-only parity check against fresh empty backupDir creates no backup
      const verifyBackupDir = join(dir, 'verify-backups');
      mkdirSync(verifyBackupDir, { recursive: true, mode: 0o700 });
      const verified = await migrateV1({
        ...p,
        backupDir: verifyBackupDir,
        limits: DEFAULT_LIMITS,
        verifyOnly: true,
      });
      expect(verified.exitCode).toBe(0);
      expect(verified.writes).toBe(0);
      expect(verified.counts.carriedVectors).toBe(2_359);
      expect(verified.counts.owedVectors).toBe(0);
      expect(readdirSync(verifyBackupDir)).toHaveLength(0);
    }),
  90_000,
);

test('Folder overlap validation rejects overlapping dataDir, workDir, and backupDir before touching store', () =>
  withTempDir('migrate-v1-overlap-', async (dir) => {
    const p = makePaths(dir);
    mkdirSync(p.root, { recursive: true, mode: 0o700 });

    const r1 = await migrateV1({ ...p, dataDir: join(p.root, 'inside'), limits: DEFAULT_LIMITS });
    expect(r1.exitCode).toBe(1);
    expect(r1.codes).toEqual(['overlapping_data_dir']);

    const r2 = await migrateV1({
      ...p,
      workDir: join(p.dataDir, 'inside'),
      limits: DEFAULT_LIMITS,
    });
    expect(r2.exitCode).toBe(1);
    expect(r2.codes).toEqual(['overlapping_work_dir']);

    const r3 = await migrateV1({
      ...p,
      backupDir: join(p.root, 'backup-inside'),
      limits: DEFAULT_LIMITS,
    });
    expect(r3.exitCode).toBe(1);
    expect(r3.codes).toEqual(['overlapping_backup_dir']);
  }));
