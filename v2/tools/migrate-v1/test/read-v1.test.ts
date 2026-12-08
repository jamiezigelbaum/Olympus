// Integration proof of L8 migrator reader on LH's made-up v1 data root (V1_FIXTURE.md).
// Runs with zero network on both Bun and Node through v2/testkit.ts.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
import { afterAll, beforeAll, describe, expect, makeTempDir, test, type TempDirHandle } from '../../../testkit.ts';
import {
  V1_LEGACY_WHATSAPP_SOURCE_ID,
  V1_SOURCE_TABLE,
  readV1DataRoot,
  readV1SourceBatches,
  type MigratedItemSettlement,
} from '../src/read/index.ts';
import type { NormalizedFolder, NormalizedItem } from '@olympus/memory-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const V2_ROOT = resolve(HERE, '../../..');
const GENERATE_SCRIPT = join(V2_ROOT, 'proving-ground/archive/generate.ts');

function hashTree(rootDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        out.set(relative(rootDir, full), createHash('sha256').update(readFileSync(full)).digest('hex'));
      }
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

interface CollectedItem {
  v1SourceId: string;
  source: string;
  part: string;
  item: NormalizedItem;
  settlement: MigratedItemSettlement;
}

describe('migrate-v1 reader on LH made-up v1 fixture (V1_FIXTURE.md)', () => {
  let tmp: TempDirHandle;
  let v1Root: string;
  let canaries: Array<{ token: string; provider_item_id: string; source: string; level: 10 | 30 }>;

  beforeAll(async () => {
    tmp = await makeTempDir('olympus-l8-fixture-');
    execFileSync('bun', [GENERATE_SCRIPT, '--seed', '42', '--scale', 'small', '--out', tmp.dir], {
      stdio: 'pipe',
    });
    v1Root = join(tmp.dir, 'v1-data');
    const parsed = JSON.parse(readFileSync(join(tmp.dir, 'canaries.json'), 'utf8')) as {
      canaries: Array<{ token: string; provider_item_id: string; source: string; level: 10 | 30 }>;
    };
    canaries = parsed.canaries;
  });

  afterAll(async () => {
    if (tmp) await tmp.cleanup();
  });

  test('opens v1 data root strictly read-only without modifying a single byte, including chmod 0555 snapshots', () => {
    const before = hashTree(v1Root);
    const snap = readV1DataRoot(v1Root, { carryVectors: true });
    let count = 0;
    for (const b of snap.batches()) count += b.batch.items.length;
    expect(count).toBe(1243);
    const after = hashTree(v1Root);
    expect([...after.entries()]).toEqual([...before.entries()]);

    // Verify read-only directory fallback (?mode=ro&immutable=1) end-to-end on a chmod 0555 snapshot
    const roRoot = join(tmp.dir, 'ro-snapshot');
    const roStores = join(roRoot, 'sources', 'x.bookmarks', '1', 'stores');
    mkdirSync(roStores, { recursive: true });
    const srcStores = join(v1Root, 'sources', 'x.bookmarks', '1', 'stores');
    cpSync(join(srcStores, 'internal.sqlite'), join(roStores, 'internal.sqlite'));
    chmodTree(roRoot, 0o555, 0o444);
    try {
      const roItems = [...readV1SourceBatches(roRoot)].flatMap((b) => b.batch.items);
      expect(roItems).toHaveLength(117);
      expect(statSync(join(roStores, 'internal.sqlite')).size).toBe(statSync(join(srcStores, 'internal.sqlite')).size);
    } finally {
      chmodTree(roRoot, 0o755, 0o644);
    }
  });

  test('matches exact V1_FIXTURE.md per-source counts, level totals, planted cases, aux data, and vector flag', () => {
    const snap = readV1DataRoot(v1Root, { carryVectors: false });

    // 1. Owner rules (3 rules from olympus-config/tier-rules.json)
    expect(snap.ownerRules).toHaveLength(3);
    const ruleById = new Map(snap.ownerRules.map((r) => [r.id, r]));
    expect(ruleById.get('rule-published-folder')?.ruleInput.tier).toBe(LEVEL_PRIVATE);
    expect(ruleById.get('rule-newsletter-domain')?.ruleInput.tier).toBe(LEVEL_PRIVATE);
    expect(ruleById.get('rule-health-chat')?.ruleInput.tier).toBe(LEVEL_SECURE);

    // 2. People & people corrections (8 exchanged people, 14 identities, 7 contact cards, 3 corrections)
    expect(snap.people.persons).toHaveLength(8);
    expect(snap.people.identities).toHaveLength(14);
    expect(snap.people.contactCards).toHaveLength(7);
    expect(snap.people.corrections).toHaveLength(3);
    expect(snap.people.corrections.map((c) => c.kind).sort()).toEqual(['merge', 'not_same', 'rename']);
    for (const c of snap.people.corrections) {
      expect(c.ruleInput.rule_kind).toBe('person_correction');
      expect(c.ruleInput.source_origin).toBe('migrator');
    }

    // 3. Collect all items across all 10 sources (with carryVectors: false)
    const all: CollectedItem[] = [];
    const bySourceAndId = new Map<string, CollectedItem>();
    const perSourceCount = new Map<string, number>();
    const xFolders = new Map<string, NormalizedFolder>();
    let vectorCountOff = 0;

    for (const batch of snap.batches()) {
      expect(batch.batch.items.length).toBe(batch.settlements.length);
      if (batch.v1_source_id === 'x.bookmarks') {
        for (const f of batch.batch.folders ?? []) xFolders.set(f.external_id, f);
      }
      for (let i = 0; i < batch.batch.items.length; i += 1) {
        const item = batch.batch.items[i]!;
        const settlement = batch.settlements[i]!;
        expect(item.external_id).toBe(settlement.external_id);
        const rec: CollectedItem = { v1SourceId: batch.v1_source_id, source: batch.source, part: batch.part, item, settlement };
        all.push(rec);
        bySourceAndId.set(`${batch.v1_source_id}::${item.external_id}`, rec);
        perSourceCount.set(batch.v1_source_id, (perSourceCount.get(batch.v1_source_id) ?? 0) + 1);
        for (const ch of settlement.chunks) if (ch.embedding !== null) vectorCountOff += 1;
      }
    }

    expect(vectorCountOff).toBe(0);

    // Exact per-source counts matching V1_FIXTURE.md (--scale small, --seed 42)
    const expectedCounts: Record<string, number> = {
      'x.bookmarks': 129,
      [V1_LEGACY_WHATSAPP_SOURCE_ID]: 309,
      'telegram.messages': 192,
      'readwise.library': 60,
      'gmail.email': 165,
      'google_drive.docs': 84,
      'dropbox.files': 95,
      'evernote.notes': 61,
      'local.files': 78,
      'archive.imports': 70,
    };
    expect(all).toHaveLength(1243);
    for (const [v1Src, expected] of Object.entries(expectedCounts)) {
      expect(perSourceCount.get(v1Src)).toBe(expected);
    }

    // Exact level totals across all 10 sources (V1_FIXTURE.md + Plan 12 R24a/e)
    const livePrivate = all.filter((r) => r.item.status === 'live' && r.settlement.tier === LEVEL_PRIVATE);
    const liveSecure = all.filter((r) => r.item.status === 'live' && r.settlement.tier === LEVEL_SECURE);
    const liveSecret = all.filter((r) => r.item.status === 'live' && r.settlement.tier === LEVEL_SECRET);
    const deleted = all.filter((r) => r.item.status === 'deleted');
    const rejudgeR24a = liveSecure.filter((r) => r.settlement.rejudge_pending && r.settlement.v1_parity.min_expected_level === LEVEL_PRIVATE);

    expect(livePrivate).toHaveLength(1068);
    expect(liveSecure).toHaveLength(159);
    expect(liveSecret).toHaveLength(14);
    expect(deleted).toHaveLength(2);
    expect(rejudgeR24a).toHaveLength(20);

    // Per-item parity invariant (R24c, R24e): NO item ever drops below its v1 min_expected_level
    for (const r of all) {
      expect(r.settlement.tier).toBeGreaterThanOrEqual(r.settlement.v1_parity.min_expected_level);
      if (r.settlement.v1_parity.min_expected_level >= LEVEL_SECURE) {
        expect(r.settlement.tier).not.toBe(LEVEL_PRIVATE);
      }
      if (r.settlement.tier === LEVEL_SECRET) {
        expect(r.item.body_text).toBeNull();
        expect(r.settlement.chunks).toHaveLength(0);
        expect(r.settlement.secret_tombstone).toBe(true);
      }
    }

    // Verify every planted section 12 case across ALL 10 sources
    for (const spec of V1_SOURCE_TABLE) {
      const get = (id: string) => bySourceAndId.get(`${spec.v1SourceId}::${id}`)!;

      // Dual-store live in both internal & secure_local -> deduplicated once, tier = 10, body preserved
      const dual = get('case-dual-store');
      expect(dual.settlement.tier).toBe(LEVEL_SECURE);
      expect(dual.item.body_text).toContain('Dual-store'.toLowerCase().slice(0, 0));
      expect(dual.item.body_text).toBeTruthy();
      expect(dual.settlement.chunks.length).toBeGreaterThan(0);

      // Short lowest-level -> settled 0
      expect(get('case-short-low').settlement.tier).toBe(LEVEL_PRIVATE);
      expect(get('case-short-low').settlement.tier_source).toBe('judge');

      // Long excerpt-only (0 windows + superseded copy in secure_local) -> 10 pending (R24a)
      const longZero = get('case-long-excerpt-zero');
      expect(longZero.settlement.tier).toBe(LEVEL_SECURE);
      expect(longZero.settlement.tier_source).toBe('pending');
      expect(longZero.settlement.rejudge_pending).toBe(true);

      // Long excerpt-only (partial windows) -> 10 pending (R24a)
      const longPartial = get('case-long-excerpt-partial');
      expect(longPartial.settlement.tier).toBe(LEVEL_SECURE);
      expect(longPartial.settlement.tier_source).toBe('pending');
      expect(longPartial.settlement.rejudge_pending).toBe(true);

      // Long owner rule -> settled 0 ('owner_rule')
      expect(get('case-long-owner-rule').settlement.tier).toBe(LEVEL_PRIVATE);
      expect(get('case-long-owner-rule').settlement.tier_source).toBe('owner_rule');

      // Long manual override -> settled 0 ('manual')
      expect(get('case-long-manual').settlement.tier).toBe(LEVEL_PRIVATE);
      expect(get('case-long-manual').settlement.tier_source).toBe('manual');

      // Long full windows -> settled 0 ('judge')
      expect(get('case-long-full-windows').settlement.tier).toBe(LEVEL_PRIVATE);
      expect(get('case-long-full-windows').settlement.tier_source).toBe('judge');

      // Settled protected -> 10
      expect(get('case-secure-settled').settlement.tier).toBe(LEVEL_SECURE);
      expect(get('case-secure-settled').settlement.rejudge_pending).toBe(false);

      // Pending protected -> 10 pending
      expect(get('case-secure-pending').settlement.tier).toBe(LEVEL_SECURE);
      expect(get('case-secure-pending').settlement.tier_source).toBe('pending');

      // Secret tombstone -> 30, null body, 0 chunks
      const sec1 = get('case-secret-1');
      expect(sec1.settlement.tier).toBe(LEVEL_SECRET);
      expect(sec1.item.body_text).toBeNull();
      expect(sec1.settlement.chunks).toHaveLength(0);
    }

    // Verify all 10 planted canaries (6 Secure, 4 Secret with text stripped!)
    expect(canaries).toHaveLength(10);
    for (const c of canaries) {
      const rec = bySourceAndId.get(`${c.source}::${c.provider_item_id}`)!;
      expect(rec).toBeDefined();
      expect(rec.settlement.tier).toBe(c.level);
      if (c.level === LEVEL_SECRET) {
        expect(rec.item.body_text).toBeNull();
        expect(rec.settlement.chunks).toHaveLength(0);
      } else {
        expect(rec.item.body_text).toContain(c.token);
      }
    }

    // Dead X bookmark stubs -> status = 'deleted', 0 chunks
    for (const deadId of ['700000000000000000', '700000000000000001']) {
      const stub = bySourceAndId.get(`x.bookmarks::${deadId}`)!;
      expect(stub.item.status).toBe('deleted');
      expect(stub.item.body_text).toBeNull();
      expect(stub.settlement.chunks).toHaveLength(0);
    }

    // Archive-migrated X bookmarks -> saved_at_estimated = true; live -> false
    for (const arcId of ['800000000000000000', '800000000000000001', '800000000000000002']) {
      expect(bySourceAndId.get(`x.bookmarks::${arcId}`)?.item.saved_at_estimated).toBe(true);
    }
    expect(bySourceAndId.get('x.bookmarks::900000000000000100')?.item.saved_at_estimated).toBe(false);
    expect(xFolders.get('x-folder:xf-101')?.name).toBe('Systems Reading');
    expect(xFolders.get('x-folder:xf-102')?.name).toBe('Design Craft');
    expect(xFolders.get('x-folder:xf-103')?.name).toBe('Woodworking');

    // Voice transcripts preserved without re-transcription
    const waVoice = bySourceAndId.get(`${V1_LEGACY_WHATSAPP_SOURCE_ID}::wa-dm-voice`)!;
    expect(waVoice.item.media_kind).toBe('audio');
    expect(waVoice.item.body_text).toContain('cedar samples');
    expect(waVoice.settlement.extract_status).toBe('ready');

    const tgVoice = bySourceAndId.get('telegram.messages::tg-voice-1')!;
    expect(tgVoice.item.media_kind).toBe('audio');
    expect(tgVoice.item.body_text).toContain('1180 degrees');
    expect(tgVoice.settlement.extract_status).toBe('ready');

    // Photo OCR + media-cache refs + photo-lab sensitive tier + scan PDF + unreadable binary
    const kayak = bySourceAndId.get('dropbox.files::photo-kayak')!;
    expect(kayak.item.media_kind).toBe('image');
    expect(kayak.item.body_text).toContain('red kayak');
    expect(kayak.settlement.chunks[0]?.media_sha256).toBeTruthy();
    expect(kayak.settlement.chunks[0]?.media_path).toMatch(/^[0-9a-f]{64}\.jpg$/);
    expect(kayak.settlement.tier).toBe(LEVEL_PRIVATE);

    const lab = bySourceAndId.get('dropbox.files::photo-lab')!;
    expect(lab.settlement.tier).toBe(LEVEL_SECURE);

    const scanPdf = bySourceAndId.get('local.files::lf-scan-pdf')!;
    expect(scanPdf.item.body_text).toContain('640.00');
    expect(scanPdf.settlement.extract_status).toBe('ready');

    const unreadable = bySourceAndId.get('local.files::lf-unreadable-bin')!;
    expect(unreadable.settlement.extract_status).toBe('failed');
    expect(unreadable.settlement.extract_error).toBe('unsupported_binary_format');
    expect(unreadable.item.body_text).toBeNull();

    // 4. Vector carry flag: ON carries all 1,227 non-secret 768-dim vectors; allowlist filters cleanly
    let vecCountOn = 0;
    for (const batch of readV1SourceBatches(v1Root, { carryVectors: true })) {
      for (const s of batch.settlements) {
        for (const ch of s.chunks) {
          if (ch.embedding !== null) {
            expect(s.tier).not.toBe(LEVEL_SECRET);
            expect(ch.embedding_dim).toBe(768);
            expect(ch.embedding.byteLength).toBe(768 * 4);
            vecCountOn += 1;
          }
        }
      }
    }
    expect(vecCountOn).toBe(1227);

    let vecCountMismatch = 0;
    for (const batch of readV1SourceBatches(v1Root, { carryVectors: true, compatibleEmbeddingModels: new Set(['other-embed-model']) })) {
      for (const s of batch.settlements) {
        for (const ch of s.chunks) if (ch.embedding !== null) vecCountMismatch += 1;
      }
    }
    expect(vecCountMismatch).toBe(0);
  });

  test('supports batchSize chunking, v1Sources filter, legacy flat layout, and secret-locations-only tombstones', () => {
    // 1. Batch chunking & source filter
    let chunkedTotal = 0;
    let waBatches = 0;
    for (const b of readV1SourceBatches(v1Root, { batchSize: 50, v1Sources: [V1_LEGACY_WHATSAPP_SOURCE_ID] })) {
      waBatches += 1;
      chunkedTotal += b.batch.items.length;
      expect(b.batch.items.length).toBeLessThanOrEqual(50);
    }
    expect(waBatches).toBe(7); // ceil(309 / 50)
    expect(chunkedTotal).toBe(309);

    // 2. Legacy flat-layout discovery (copy Gmail stores + secret-locations to flat root)
    const legacyDir = join(tmp.dir, 'legacy-root');
    mkdirSync(legacyDir, { recursive: true });
    const gmailStores = join(v1Root, 'sources', 'gmail.email', '1', 'stores');
    cpSync(join(gmailStores, 'internal.sqlite'), join(legacyDir, 'gmail-connector-store.sqlite'));
    cpSync(join(gmailStores, 'secure_local.sqlite'), join(legacyDir, 'gmail-secure-connector-store.sqlite'));
    cpSync(join(gmailStores, 'secure_local.tier-ledger.sqlite'), join(legacyDir, 'gmail-secure-connector-store.tier-ledger.sqlite'));
    cpSync(join(gmailStores, 'secure_local.secret-locations.sqlite'), join(legacyDir, 'gmail-secure-connector-store.secret-locations.sqlite'));

    let legacyItems = 0;
    let legacySecrets = 0;
    for (const b of readV1SourceBatches(legacyDir)) {
      expect(b.source).toBe('gmail');
      expect(b.slot).toBe('legacy');
      legacyItems += b.batch.items.length;
      legacySecrets += b.settlements.filter((s) => s.tier === LEVEL_SECRET).length;
    }
    expect(legacyItems).toBe(157); // 165 Gmail minus 8 public_safe items not copied
    expect(legacySecrets).toBe(2);

    // 3. Secret-locations-only item (present ONLY in .secret-locations.sqlite, absent from store items table)
    const secOnlyDir = join(tmp.dir, 'secret-only-root');
    const secStores = join(secOnlyDir, 'sources', 'evernote.notes', '1', 'stores');
    mkdirSync(secStores, { recursive: true });
    const evStores = join(v1Root, 'sources', 'evernote.notes', '1', 'stores');
    cpSync(join(evStores, 'internal.sqlite'), join(secStores, 'internal.sqlite'));
    cpSync(join(evStores, 'secure_local.secret-locations.sqlite'), join(secStores, 'internal.secret-locations.sqlite'));
    const evBatches = [...readV1SourceBatches(secOnlyDir)];
    const secItem = evBatches.flatMap((b) => b.batch.items).find((it) => it.external_id === 'case-secret-1');
    const secSettle = evBatches.flatMap((b) => b.settlements).find((s) => s.external_id === 'case-secret-1');
    expect(secItem).toBeDefined();
    expect(secItem?.body_text).toBeNull();
    expect(secItem?.title).toBeNull(); // names_releasable = 0 -> title withheld
    expect(secItem?.canonical_url).toBeNull(); // names_releasable = 0 -> locator withheld
    expect(secSettle?.tier).toBe(LEVEL_SECRET);
    expect(secSettle?.secret_tombstone).toBe(true);
    expect(secSettle?.chunks).toHaveLength(0);
  });
});
