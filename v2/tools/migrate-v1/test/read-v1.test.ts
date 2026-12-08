// Integration proof of L8 migrator reader on LH's made-up v1 data root (V1_FIXTURE.md),
// audit regression cases, and all 5 lead must-holds. Zero network; runs on both Bun and Node.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type NormalizedFolder,
  type NormalizedItem,
} from '@olympus/memory-core';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  makeTempDir,
  test,
  type TempDirHandle,
} from '../../../testkit.ts';
import {
  V1_LEGACY_WHATSAPP_SOURCE_ID,
  V1_SOURCE_TABLE,
  createV1Reader,
  openV1ReadOnly,
  readV1DataRoot,
  readV1OwnerRules,
  readV1SourceBatches,
  readV1TextFile,
  type MigratedItemSettlement,
} from '../src/read/index.ts';
import {
  attemptWritesThroughReader,
  createAuditEdgeCaseRoot,
  createWalSnapshot,
  plantMacLayoutWithSecretTraps,
  plantSecondAccountCollision,
  readIndependentRawParity,
  readQueryOnlyFlag,
} from './v1-fixture-helper.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const V2_ROOT = resolve(HERE, '../../..');
const GENERATE_SCRIPT = join(V2_ROOT, 'proving-ground/archive/generate.ts');
const FIXTURE_EMBED_MODEL = 'v1-local-embed-768';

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

interface CollectedItem {
  v1SourceId: string;
  source: string;
  part: string;
  accountExternalId: string;
  item: NormalizedItem;
  settlement: MigratedItemSettlement;
}

describe('migrate-v1 reader: LH made-up fixture, audit fixes, and lead must-holds', () => {
  let tmp: TempDirHandle;
  let v1Root: string;
  let canaries: Array<{ token: string; provider_item_id: string; source: string; level: 10 | 30 }>;

  beforeAll(async () => {
    tmp = await makeTempDir('olympus-l8-fixture-');
    execFileSync('bun', [GENERATE_SCRIPT, '--seed', '42', '--scale', 'small', '--out', tmp.dir], {
      stdio: 'pipe',
    });
    v1Root = join(tmp.dir, 'v1-data');
    canaries = (
      JSON.parse(readFileSync(join(tmp.dir, 'canaries.json'), 'utf8')) as {
        canaries: typeof canaries;
      }
    ).canaries;
  });

  afterAll(async () => {
    if (tmp) await tmp.cleanup();
  });

  test('MUST-HOLD 1: every v1 file is opened read-only (chmod 0555/0444 full tree + WAL snapshot + PRAGMA query_only)', () => {
    // 1a. Full copy of entire made-up v1 root set to chmod 0555/0444 must read cleanly with zero errors
    const roRoot = join(tmp.dir, 'mh1-ro-full');
    cpSync(v1Root, roRoot, { recursive: true });
    chmodTree(roRoot, 0o555, 0o444);
    try {
      const snap = readV1DataRoot(roRoot, {
        carryVectors: true,
        compatibleEmbeddingModels: new Set([FIXTURE_EMBED_MODEL]),
      });
      expect(snap.ownerRules.filter((r) => r.ruleInput.target_kind !== 'item')).toHaveLength(3);
      expect(snap.ownerRules.filter((r) => r.ruleInput.target_kind === 'item')).toHaveLength(10);
      expect(snap.people.persons).toHaveLength(8);
      const count = [...snap.batches()].reduce((sum, b) => sum + b.batch.items.length, 0);
      expect(count).toBe(1243);
    } finally {
      chmodTree(roRoot, 0o755, 0o644);
    }

    // 1b. PRAGMA query_only must be ON for both non-WAL and WAL handles
    const sampleDbPath = join(v1Root, 'sources', 'x.bookmarks', '1', 'stores', 'internal.sqlite');
    const roDb = openV1ReadOnly(sampleDbPath);
    try {
      expect(readQueryOnlyFlag(roDb)).toBe(1);
    } finally {
      roDb.close();
    }

    // 1c. WAL snapshot in BOTH writable dir (must not create -shm!) and chmod 0555/0444 dir (must read uncheckpointed WAL row!)
    const walRoot = join(tmp.dir, 'mh1-wal-root');
    const walStores = join(walRoot, 'sources', 'x.bookmarks', '1', 'stores');
    mkdirSync(walStores, { recursive: true });
    const { dbPath, walPath } = createWalSnapshot(walStores, 'internal.sqlite');
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(statSync(walPath).size).toBeGreaterThan(0);

    const walHandle = openV1ReadOnly(dbPath);
    try {
      expect(readQueryOnlyFlag(walHandle)).toBe(1);
    } finally {
      walHandle.close();
    }
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const writableWalIds = [...readV1SourceBatches(walRoot)]
      .flatMap((b) => b.batch.items.map((i) => i.external_id))
      .sort();
    expect(writableWalIds).toEqual(['wal-row-1', 'wal-row-2']);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    chmodTree(walRoot, 0o555, 0o444);
    try {
      const roWalIds = [...readV1SourceBatches(walRoot)]
        .flatMap((b) => b.batch.items.map((i) => i.external_id))
        .sort();
      expect(roWalIds).toEqual(['wal-row-1', 'wal-row-2']);
    } finally {
      chmodTree(walRoot, 0o755, 0o644);
    }
  });

  test('MUST-HOLD 2: a write through the reader fails (non-WAL and WAL handles)', () => {
    const workDir = join(tmp.dir, 'mh2-write-refusal');
    mkdirSync(workDir, { recursive: true });
    const regularCopy = join(workDir, 'internal.sqlite');
    cpSync(join(v1Root, 'sources', 'x.bookmarks', '1', 'stores', 'internal.sqlite'), regularCopy);
    const beforeRegular = createHash('sha256').update(readFileSync(regularCopy)).digest('hex');

    const dbRegular = openV1ReadOnly(regularCopy);
    try {
      const res = attemptWritesThroughReader(dbRegular);
      expect(res.threw).toBe(res.total);
    } finally {
      dbRegular.close();
    }
    expect(createHash('sha256').update(readFileSync(regularCopy)).digest('hex')).toBe(
      beforeRegular,
    );

    const walDir = join(workDir, 'wal');
    mkdirSync(walDir, { recursive: true });
    const { dbPath: walDbPath } = createWalSnapshot(walDir, 'internal.sqlite');
    const beforeWal = hashTree(walDir);
    const dbWal = openV1ReadOnly(walDbPath);
    try {
      const res = attemptWritesThroughReader(dbWal);
      expect(res.threw).toBe(res.total);
    } finally {
      dbWal.close();
    }
    expect([...hashTree(walDir).entries()]).toEqual([...beforeWal.entries()]);
  });

  test('MUST-HOLD 3: every v1 file SHA-256 is unchanged after a full read of the made-up root (and WAL root)', () => {
    const before = hashTree(v1Root);
    const snap = readV1DataRoot(v1Root, {
      carryVectors: true,
      compatibleEmbeddingModels: new Set([FIXTURE_EMBED_MODEL]),
    });
    const total = [...snap.batches()].reduce((sum, b) => sum + b.batch.items.length, 0);
    expect(total).toBe(1243);
    const after = hashTree(v1Root);
    expect([...after.entries()]).toEqual([...before.entries()]);

    // Also verify a writable WAL root gains zero bytes and zero -shm files
    const walDir = join(tmp.dir, 'mh3-wal-sha');
    const walStores = join(walDir, 'sources', 'x.bookmarks', '1', 'stores');
    mkdirSync(walStores, { recursive: true });
    createWalSnapshot(walStores, 'internal.sqlite');
    const walBefore = hashTree(walDir);
    const walItems = [...readV1SourceBatches(walDir)].flatMap((b) => b.batch.items);
    expect(walItems).toHaveLength(2);
    expect([...hashTree(walDir).entries()]).toEqual([...walBefore.entries()]);
  });

  test('MUST-HOLD 4: reader never opens or touches any path under a sibling 2.0 data root', () => {
    const sandbox = join(tmp.dir, 'mh4-sibling');
    const v1Copy = join(sandbox, 'v1-data');
    const v2Sibling = join(sandbox, 'v2-data');
    cpSync(v1Root, v1Copy, { recursive: true });
    mkdirSync(join(v2Sibling, 'olympus-config'), { recursive: true });
    writeFileSync(join(v2Sibling, 'olympus.sqlite'), 'v2-store-bytes');
    writeFileSync(
      join(v2Sibling, 'tier-rules.json'),
      '{"rules":[{"id":"v2-trap","tier":"secure","match":{"source":"gmail"}}]}',
    );
    writeFileSync(join(v2Sibling, 'olympus-config', 'tier-rules.json'), '{"rules":[]}');
    const v2Before = hashTree(v2Sibling);

    const prevEnv = process.env.OLYMPUS_DATA_DIR;
    process.env.OLYMPUS_DATA_DIR = v2Sibling;
    chmodTree(v2Sibling, 0o000, 0o000);
    const openedPaths: string[] = [];
    try {
      const snap = readV1DataRoot(v1Copy, {
        carryVectors: true,
        compatibleEmbeddingModels: new Set([FIXTURE_EMBED_MODEL]),
        onReadPath: (p) => openedPaths.push(p),
      });
      const count = [...snap.batches()].reduce((sum, b) => sum + b.batch.items.length, 0);
      expect(count).toBe(1243);
      expect(openedPaths.length).toBeGreaterThan(0);
      expect(openedPaths.filter((p) => isUnder(p, v2Sibling))).toEqual([]);
      expect(snap.ownerRules.some((r) => r.id === 'v2-trap')).toBe(false);
    } finally {
      chmodTree(v2Sibling, 0o755, 0o644);
      if (prevEnv === undefined) delete process.env.OLYMPUS_DATA_DIR;
      else process.env.OLYMPUS_DATA_DIR = prevEnv;
    }
    expect([...hashTree(v2Sibling).entries()]).toEqual([...v2Before.entries()]);
  });

  test('MUST-HOLD 5: reader never opens secrets.enc or any sign-in/session file listed in V1_DATA_LAYOUT.md', () => {
    const fakeHome = join(tmp.dir, 'mh5-fake-home');
    const { v1DataDir, forbiddenFiles } = plantMacLayoutWithSecretTraps(fakeHome);
    cpSync(join(v1Root, 'sources', 'gmail.email'), join(v1DataDir, 'sources', 'gmail.email'), {
      recursive: true,
    });

    // Make every single sign-in/session/key file unreadable (0o000) so any OS open throws EACCES
    for (const f of forbiddenFiles) chmodSync(f, 0o000);
    const openedPaths: string[] = [];
    try {
      const snap = readV1DataRoot(v1DataDir, { onReadPath: (p) => openedPaths.push(p) });
      // Mac default ~/.olympus/tier-rules.json WAS read (plus gmail's manual item override) while zero secret/session files were touched
      expect(
        snap.ownerRules.filter((r) => r.ruleInput.target_kind !== 'item').map((r) => r.id),
      ).toEqual(['mac-home-rule']);
      expect(snap.ownerRules.some((r) => r.ruleInput.target_kind === 'item')).toBe(true);
      const items = [...snap.batches()].flatMap((b) => b.batch.items);
      expect(items).toHaveLength(165);

      const forbiddenSet = new Set(forbiddenFiles.map((f) => resolve(f)));
      expect(openedPaths.filter((p) => forbiddenSet.has(resolve(p)))).toEqual([]);
      for (const f of forbiddenFiles) {
        expect(() => openV1ReadOnly(f)).toThrow(/v1_forbidden_secret_path/);
        expect(() => readV1TextFile(f)).toThrow(/v1_forbidden_secret_path/);
      }
    } finally {
      for (const f of forbiddenFiles) chmodSync(f, 0o644);
    }
  });

  test('matches exact V1_FIXTURE.md per-source-by-level counts, independent raw parity, planted cases, and vector rules', () => {
    const snap = readV1DataRoot(v1Root, { carryVectors: false });
    expect(snap.ownerRules.filter((r) => r.ruleInput.target_kind !== 'item')).toHaveLength(3);
    expect(snap.ownerRules.filter((r) => r.ruleInput.target_kind === 'item')).toHaveLength(10);
    const ruleById = new Map(snap.ownerRules.map((r) => [r.id, r]));
    expect(ruleById.get('rule-published-folder')?.ruleInput.tier).toBe(LEVEL_PRIVATE);
    expect(ruleById.get('rule-newsletter-domain')?.ruleInput.tier).toBe(LEVEL_PRIVATE);
    expect(ruleById.get('rule-health-chat')?.ruleInput.tier).toBe(LEVEL_SECURE);

    expect(snap.people.persons).toHaveLength(8);
    expect(snap.people.identities).toHaveLength(14);
    expect(snap.people.contactCards).toHaveLength(7);
    expect(snap.people.corrections).toHaveLength(3);
    expect(snap.people.corrections.map((c) => c.kind).sort()).toEqual([
      'merge',
      'not_same',
      'rename',
    ]);

    const all: CollectedItem[] = [];
    const bySourceAndId = new Map<string, CollectedItem>();
    const perSourceLevels = new Map<
      string,
      { total: number; l0: number; l10: number; l30: number; del: number }
    >();
    const xFolders = new Map<string, NormalizedFolder>();
    let vectorCountOff = 0;

    for (const batch of snap.batches()) {
      expect(batch.batch.items.length).toBe(batch.settlements.length);
      if (batch.v1_source_id === 'x.bookmarks')
        for (const f of batch.batch.folders ?? []) xFolders.set(f.external_id, f);
      for (let i = 0; i < batch.batch.items.length; i += 1) {
        const item = batch.batch.items[i]!,
          settlement = batch.settlements[i]!;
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
    expect(all).toHaveLength(1243);

    // Exact per-source-by-level counts (V1_FIXTURE.md + R24a: 2 long-excerpt items per source move from ledger lowest -> 10 pending)
    const expectedBySource: Record<
      string,
      { total: number; l0: number; l10: number; l30: number; del: number }
    > = {
      'x.bookmarks': { total: 129, l0: 112, l10: 14, l30: 1, del: 2 },
      [V1_LEGACY_WHATSAPP_SOURCE_ID]: { total: 309, l0: 277, l10: 30, l30: 2, del: 0 },
      'telegram.messages': { total: 192, l0: 169, l10: 22, l30: 1, del: 0 },
      'readwise.library': { total: 60, l0: 49, l10: 10, l30: 1, del: 0 },
      'gmail.email': { total: 165, l0: 144, l10: 19, l30: 2, del: 0 },
      'google_drive.docs': { total: 84, l0: 69, l10: 14, l30: 1, del: 0 },
      'dropbox.files': { total: 95, l0: 78, l10: 15, l30: 2, del: 0 },
      'evernote.notes': { total: 61, l0: 49, l10: 11, l30: 1, del: 0 },
      'local.files': { total: 78, l0: 63, l10: 13, l30: 2, del: 0 },
      'archive.imports': { total: 70, l0: 58, l10: 11, l30: 1, del: 0 },
    };
    for (const [src, exp] of Object.entries(expectedBySource))
      expect(perSourceLevels.get(src)).toEqual(exp);

    // Independent raw-SQLite parity check (reads v1 SQLite files directly without resolveV1ItemLevel)
    const rawTruth = readIndependentRawParity(v1Root);
    for (const r of all) {
      if (r.item.status === 'deleted') continue;
      const truth = rawTruth.get(`${r.v1SourceId}::${r.item.external_id}`);
      expect(truth).toBeDefined();
      expect(r.settlement.tier).toBeGreaterThanOrEqual(truth!.rawMinLevel);
      if (truth!.rawMinLevel >= LEVEL_SECURE) expect(r.settlement.tier).not.toBe(LEVEL_PRIVATE);
      if (truth!.hasSecretLoc || truth!.rawMinLevel === LEVEL_SECRET) {
        expect(r.settlement.tier).toBe(LEVEL_SECRET);
        expect(r.item.body_text).toBeNull();
        expect(r.item.title).toBeNull();
        expect(r.item.canonical_url).toBeNull();
        expect(r.settlement.chunks).toHaveLength(0);
      }
    }

    // Planted Section 12 cases across all 10 sources
    for (const spec of V1_SOURCE_TABLE) {
      const get = (id: string) => bySourceAndId.get(`${spec.v1SourceId}::${id}`)!;
      const dual = get('case-dual-store');
      expect(dual.settlement.tier).toBe(LEVEL_SECURE);
      expect(dual.item.body_text).toContain('Present in both internal and secure_local stores');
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
      expect(get('case-secret-1').item.body_text).toBeNull();
      expect(get('case-secret-1').item.title).toBeNull();
    }

    // All 10 canaries + X stubs/folders + voice + all 3 photos (including explicit photo-receipt!) + scan/unreadable
    expect(canaries).toHaveLength(10);
    for (const c of canaries) {
      const rec = bySourceAndId.get(`${c.source}::${c.provider_item_id}`)!;
      expect(rec.settlement.tier).toBe(c.level);
      if (c.level === LEVEL_SECRET) expect(rec.item.body_text).toBeNull();
      else expect(rec.item.body_text).toContain(c.token);
    }
    expect(bySourceAndId.get('x.bookmarks::700000000000000000')?.item.status).toBe('deleted');
    expect(bySourceAndId.get('x.bookmarks::800000000000000000')?.item.saved_at_estimated).toBe(
      true,
    );
    expect(bySourceAndId.get('x.bookmarks::900000000000000100')?.item.saved_at_estimated).toBe(
      false,
    );
    expect(xFolders.get('x-folder:xf-101')?.name).toBe('Systems Reading');
    expect(
      bySourceAndId.get(`${V1_LEGACY_WHATSAPP_SOURCE_ID}::wa-dm-voice`)?.item.body_text,
    ).toContain('cedar samples');
    expect(bySourceAndId.get('telegram.messages::tg-voice-1')?.item.body_text).toContain(
      '1180 degrees',
    );
    expect(bySourceAndId.get('dropbox.files::photo-kayak')?.item.body_text).toContain('red kayak');
    expect(bySourceAndId.get('dropbox.files::photo-kayak')?.settlement.tier).toBe(LEVEL_PRIVATE);
    expect(bySourceAndId.get('dropbox.files::photo-receipt')?.item.body_text).toContain('HW-209');
    expect(bySourceAndId.get('dropbox.files::photo-receipt')?.settlement.tier).toBe(LEVEL_PRIVATE);
    expect(bySourceAndId.get('dropbox.files::photo-lab')?.settlement.tier).toBe(LEVEL_SECURE);
    expect(bySourceAndId.get('local.files::lf-scan-pdf')?.item.body_text).toContain('640.00');
    expect(bySourceAndId.get('local.files::lf-unreadable-bin')?.settlement.extract_error).toBe(
      'unsupported_binary_format',
    );

    // Vector carry flag: omit allowlist -> 0; incompatible model -> 0; matching model -> 1227
    const countVecs = (opts: Parameters<typeof readV1SourceBatches>[1]) =>
      [...readV1SourceBatches(v1Root, opts)]
        .flatMap((b) => b.settlements.flatMap((s) => s.chunks))
        .filter((c) => c.embedding !== null).length;
    expect(countVecs({ carryVectors: true })).toBe(0);
    expect(
      countVecs({ carryVectors: true, compatibleEmbeddingModels: new Set(['other-embed']) }),
    ).toBe(0);
    expect(
      countVecs({ carryVectors: true, compatibleEmbeddingModels: new Set([FIXTURE_EMBED_MODEL]) }),
    ).toBe(1227);
  });

  test('archived failed_terminal extraction settles as failed and preserves corrupt_pdf', () => {
    const root = join(tmp.dir, 'archived-terminal-extraction');
    mkdirSync(root);
    createAuditEdgeCaseRoot(root);
    const settlement = [...readV1SourceBatches(root)]
      .flatMap(({ settlements }) => settlements)
      .find(({ external_id }) => external_id === 'v1-ext-fail');
    expect(settlement && [settlement.extract_status, settlement.extract_error]).toEqual([
      'failed',
      'corrupt_pdf',
    ]);
  });

  test('first-audit regressions on synthetic v1 schemas and edge cases', () => {
    const edgeRoot = join(tmp.dir, 'audit-edge-root');
    mkdirSync(edgeRoot, { recursive: true });
    createAuditEdgeCaseRoot(edgeRoot);

    const batches = [
      ...readV1SourceBatches(edgeRoot, {
        carryVectors: true,
        compatibleEmbeddingModels: new Set(['compat-embed']),
      }),
    ];
    const itemsById = new Map<
      string,
      { batch: (typeof batches)[number]; item: NormalizedItem; settle: MigratedItemSettlement }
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

    // 1. Secret location + older lowest-level ledger row + names_releasable = 0
    const secInt = itemsById.get('sec-interrupted')!;
    expect(secInt.settle.tier).toBe(LEVEL_SECRET);
    expect(secInt.settle.secret_tombstone).toBe(true);
    expect(secInt.item.body_text).toBeNull();
    expect(secInt.item.title).toBeNull();
    expect(secInt.item.canonical_url).toBeNull();
    expect(secInt.item.conversation_external_id ?? null).toBeNull();
    expect(secInt.item.folder_external_ids).toBeUndefined();
    expect(secInt.settle.chunks).toHaveLength(0);
    expect(
      secInt.batch.batch.conversations?.some(
        (c) => c.external_id === 'conv-sec-hidden' || c.title.includes('TOP SECRET'),
      ),
    ).toBe(false);

    // 2. Secret item with names_releasable = 1 keeps title/locator, drops body/chunks
    const secRel = itemsById.get('sec-releasable')!;
    expect(secRel.settle.tier).toBe(LEVEL_SECRET);
    expect(secRel.item.body_text).toBeNull();
    expect(secRel.item.title).toBe('Releasable Vault Title');
    expect(secRel.item.canonical_url).toBe('/vault/releasable.txt');

    // 3. Multi-verdict same window: higher verdict never overwritten by later lowest verdict
    expect(itemsById.get('multi-win-secure')!.settle.tier).toBe(LEVEL_SECURE);
    expect(itemsById.get('multi-win-secret')!.settle.tier).toBe(LEVEL_SECRET);
    expect(itemsById.get('multi-win-secret')!.item.body_text).toBeNull();

    // 4. Raw whitespace body (`a` + 1200 spaces + `b`) lands at 10 pending
    const ws = itemsById.get('ws-long-body')!;
    expect(ws.settle.tier).toBe(LEVEL_SECURE);
    expect(ws.settle.rejudge_pending).toBe(true);

    // 5. Dual-store with distinct bodies selects secure_local's body
    const dual = itemsById.get('dual-diff-body')!;
    expect(dual.settle.tier).toBe(LEVEL_SECURE);
    expect(dual.item.body_text).toBe('AUTHORITATIVE_SECURE_BODY');

    // 6. Vector compatibility + chunk hash check
    expect(itemsById.get('vec-good')!.settle.chunks[0]?.embedding).not.toBeNull();
    expect(itemsById.get('vec-bad-hash')!.settle.chunks[0]?.embedding).toBeNull();
    expect(itemsById.get('vec-incompat')!.settle.chunks[0]?.embedding).toBeNull();

    // 8. Missing media_judgments row -> Secure (10) pending
    const missingImg = itemsById.get('photo-missing-judgment')!;
    expect(missingImg.settle.tier).toBe(LEVEL_SECURE);
    expect(missingImg.settle.rejudge_pending).toBe(true);

    // 9. Shared archive-family store with two account_scope values emits separate account_external_id batches
    expect(itemsById.get('arc-alpha-1')!.batch.account_external_id).toBe('archive:imp-alpha');
    expect(itemsById.get('arc-beta-1')!.batch.account_external_id).toBe('archive:imp-beta');

    // 10. Legacy archive (`archive-chat-connector-store.sqlite`) and legacy WhatsApp (`connector-store.db`)
    expect(itemsById.get('leg-arc-1')!.batch.source).toBe('archive-imports');
    expect(itemsById.get('leg-arc-1')!.batch.part).toBe('chat');
    expect(itemsById.get('leg-arc-1')!.settle.tier).toBe(LEVEL_SECURE);
    expect(itemsById.get('leg-wa-1')!.batch.source).toBe('whatsapp');
    expect(itemsById.get('leg-wa-1')!.settle.tier).toBe(LEVEL_SECURE);

    // 11. Standalone Linux `~/.config/olympus/tier-rules.json` discovery
    const linuxHome = join(tmp.dir, 'linux-home');
    const linuxData = join(linuxHome, '.local', 'share', 'olympus');
    const linuxCfg = join(linuxHome, '.config', 'olympus');
    mkdirSync(linuxData, { recursive: true });
    mkdirSync(linuxCfg, { recursive: true });
    writeFileSync(
      join(linuxCfg, 'tier-rules.json'),
      JSON.stringify({ rules: [{ id: 'linux-rule', tier: 'secure', match: { source: 'gmail' } }] }),
    );
    expect(readV1OwnerRules(linuxData).map((r) => r.id)).toEqual(['linux-rule']);
  });

  test('Wall 2: planting a second account with the same provider_item_id across every side table leaves acct-1 yield byte-identical', () => {
    const baseRoot = join(tmp.dir, 'wall2-base');
    const collideRoot = join(tmp.dir, 'wall2-collide');
    mkdirSync(baseRoot, { recursive: true });
    mkdirSync(collideRoot, { recursive: true });
    createAuditEdgeCaseRoot(baseRoot);
    createAuditEdgeCaseRoot(collideRoot);
    plantSecondAccountCollision(collideRoot);

    const readAcct1 = (root: string) =>
      JSON.stringify(
        [
          ...readV1SourceBatches(root, {
            v1Sources: ['local.files'],
            carryVectors: true,
            compatibleEmbeddingModels: new Set(['compat-embed']),
          }),
        ]
          .filter((b) => b.account_external_id === 'acct-1')
          .map((b) => ({
            ...b,
            settlements: b.settlements.map((s) => ({
              ...s,
              chunks: s.chunks.map((c) => ({
                ...c,
                embedding: c.embedding ? [...c.embedding] : null,
              })),
            })),
          })),
      );
    expect(readAcct1(collideRoot)).toBe(readAcct1(baseRoot));
  });

  test('Named Fix 2: createV1Reader honors merged Limits.PUSH_BATCH_MAX_ITEMS with zero fallback to defaults', () => {
    const customLimits = { ...DEFAULT_LIMITS, PUSH_BATCH_MAX_ITEMS: 7 };
    const reader = createV1Reader({ limits: customLimits });
    const batches = [...reader.readSourceBatches(v1Root, { v1Sources: ['local.files'] })];
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches.slice(0, -1)) {
      expect(b.batch.items).toHaveLength(7);
      expect(b.batch.done).toBe(false);
    }
    expect(batches[batches.length - 1]!.batch.done).toBe(true);
    expect(batches.reduce((n, b) => n + b.batch.items.length, 0)).toBe(78);
  });

  test('Wall 1: source-settings chat-floors.json and privacy.json are yielded as rules and enforce floors', () => {
    const copyRoot = join(tmp.dir, 'wall1-chat-floors');
    cpSync(v1Root, copyRoot, { recursive: true });
    writeFileSync(
      join(copyRoot, 'olympus-config', 'chat-floors.json'),
      JSON.stringify({ floors: [{ source: 'telegram', chat: 'tg-chat-zoe', tier: 'secure' }] }),
    );
    const snap = readV1DataRoot(copyRoot, { v1Sources: ['telegram.messages'] });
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
  });
});
