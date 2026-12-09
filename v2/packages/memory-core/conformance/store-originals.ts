// Item original lifecycle and disk-debt conformance cases for Store (L0 Amendment 18, commit 2).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { existsSync } from 'node:fs';
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { accountFolder, accountOriginalPath } from '../src/account-files.ts';
import type { ItemOriginal, Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../src/types.ts';
import {
  SCRIPTED_SECRET_CANARY,
  createScriptedSecretScreen,
  type StoreCoreHelpers,
} from './store.ts';

async function writeRealFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
}

interface ProtectedSiblings {
  readonly besidePath: string;
  readonly otherAccountPath: string;
}

async function seedOtherAccount(store: Store): Promise<string> {
  const other = await store.upsertAccount({
    source: 'synthetic-source',
    part: 'default',
    external_account_id: 'acct-other-originals',
    display_name: 'Other Synthetic Account',
  });
  return other.id;
}

async function plantProtectedSiblings(
  dir: string,
  accountId: string,
  otherAccountId: string,
  itemId: string,
): Promise<ProtectedSiblings> {
  const besidePath = join(accountFolder(dir, accountId), 'beside-originals.txt');
  const otherAccountPath = accountOriginalPath(dir, otherAccountId, itemId);
  await writeRealFile(besidePath, 'BESIDE_ORIGINALS_MUST_SURVIVE');
  await writeRealFile(otherAccountPath, 'OTHER_ACCOUNT_SAME_ITEM_ID_MUST_SURVIVE');
  return { besidePath, otherAccountPath };
}

async function assertProtectedSiblingsIntact(siblings: ProtectedSiblings): Promise<void> {
  expect(existsSync(siblings.besidePath)).toBe(true);
  expect(await readFile(siblings.besidePath, 'utf8')).toBe('BESIDE_ORIGINALS_MUST_SURVIVE');
  expect(existsSync(siblings.otherAccountPath)).toBe(true);
  expect(await readFile(siblings.otherAccountPath, 'utf8')).toBe(
    'OTHER_ACCOUNT_SAME_ITEM_ID_MUST_SURVIVE',
  );
}

function assertNoOriginalKeyOrPath(value: unknown, originalPath: string): void {
  const seen = new Set<unknown>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const el of node) walk(el);
      return;
    }
    if (node instanceof Map) {
      for (const val of node.values()) walk(val);
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      expect(k).not.toBe('original');
      walk(v);
    }
  };
  walk(value);
  const serialized = JSON.stringify(value, (_k, v) => (v instanceof Map ? [...v.entries()] : v));
  expect(serialized).not.toContain('"original":');
  expect(serialized).not.toContain('originals/');
  expect(serialized).not.toContain(originalPath);
}

export function registerStoreOriginalsConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk } = helpers;

  test('A18/orig-1: local original reaches extract pending work and never appears in any scoped read', async () => {
    await withTempDir('olympus-store-a18-orig-1-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-a18-orig-1-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-a18-orig-1-sec',
          reason: 'verify scoped reads never expose original',
        });
        const ts = Date.UTC(2026, 11, 9, 10, 0);

        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-orig-1',
          kind: 'dm',
          title: 'Voice Chat',
        });
        const localOriginal: ItemOriginal = {
          kind: 'local',
          mime_type: 'audio/ogg',
          filename: 'voice-note.ogg',
          size_bytes: 512,
        };
        const writeRes = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-item-1',
          conversation_id: conv.id,
          media_kind: 'audio',
          title: 'Voice note',
          authored_at: ts,
          saved_at: ts,
          extract_status: 'pending',
          original: localOriginal,
        });
        expect(writeRes.original).toBe('local');

        const origPath = accountOriginalPath(dir, accountId, writeRes.item_id);
        await writeRealFile(origPath, 'OGG_LOCAL_BYTES');

        const pending = await store.nextPendingWork('extract', {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          now_ms: ts + 1000,
        });
        const found = pending.find((p) => p.item_id === writeRes.item_id);
        expect(found).toBeDefined();
        expect(found?.original).toEqual(localOriginal);

        const extractBody = 'A18_ORIG1_TRANSCRIPT_MARKER hello from voice note';
        const extracted = await store.recordExtractResult({
          item_id: writeRes.item_id,
          extract_status: 'ready',
          body_text: extractBody,
          body_hash: 'h-orig-1',
          chunks: [makeChunk(extractBody, 'ch-orig-1')],
        });
        expect(extracted.original).toBe('local');
        await settlePrivateViaJudge(store, writeRes.item_id, 'h-orig-1');

        for (const scope of [privateScope, elevatedScope]) {
          assertNoOriginalKeyOrPath(await store.getItem(scope, writeRes.item_id), origPath);
          assertNoOriginalKeyOrPath(await store.getItems(scope, [writeRes.item_id]), origPath);
          assertNoOriginalKeyOrPath(
            await store.listItems(scope, { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT }),
            origPath,
          );
          assertNoOriginalKeyOrPath(
            await store.getConversationWindow(scope, conv.id, 10),
            origPath,
          );
          assertNoOriginalKeyOrPath(
            await store.getChunksForItem(scope, writeRes.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
            origPath,
          );
          assertNoOriginalKeyOrPath(
            await store.searchFts(scope, {
              query: 'A18_ORIG1_TRANSCRIPT_MARKER',
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            }),
            origPath,
          );
          assertNoOriginalKeyOrPath(
            await store.getItemAttachments(scope, [writeRes.item_id]),
            origPath,
          );
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A18/orig-2: Secret at item write returns original null and removes local original file on settle', async () => {
    await withTempDir('olympus-store-a18-orig-2-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const otherAccountId = await seedOtherAccount(store);
        const ts = Date.UTC(2026, 11, 9, 10, 10);

        // Brand-new Secret write never retains a local original.
        const freshSecret = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-secret-fresh',
          media_kind: 'document',
          title: 'Secret doc',
          body_text: `leaked ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-orig-sec-fresh',
          saved_at: ts,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'application/pdf' },
        });
        expect(freshSecret.tier).toBe(LEVEL_SECRET);
        expect(freshSecret.original).toBeNull();

        // Existing item with local original turned Secret by a subsequent upsertItem.
        const initial = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-secret-update',
          media_kind: 'document',
          title: 'Initial clean doc',
          body_text: 'Clean body before secret edit',
          body_hash: 'h-orig-sec-clean',
          saved_at: ts,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'application/pdf', filename: 'a.pdf' },
        });
        expect(initial.original).toBe('local');
        const filePath = accountOriginalPath(dir, accountId, initial.item_id);
        await writeRealFile(filePath, 'PDF_BYTES_TO_DELETE');
        const siblings = await plantProtectedSiblings(
          dir,
          accountId,
          otherAccountId,
          initial.item_id,
        );

        const turnedSecret = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-secret-update',
          media_kind: 'document',
          title: 'Now secret doc',
          body_text: `secret=${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-orig-sec-hit',
          saved_at: ts,
          extract_status: 'ready',
        });
        expect(turnedSecret.tier).toBe(LEVEL_SECRET);
        expect(turnedSecret.original).toBeNull();

        const settled = await store.settleJournal();
        expect(settled).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });
        expect(existsSync(filePath)).toBe(false);
        await assertProtectedSiblingsIntact(siblings);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/orig-3: Secret at recordExtractResult clears local original and removes file on settle', async () => {
    await withTempDir('olympus-store-a18-orig-3-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const otherAccountId = await seedOtherAccount(store);
        const ts = Date.UTC(2026, 11, 9, 10, 20);

        const item = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-extract-secret',
          media_kind: 'document',
          title: 'Pending scan',
          saved_at: ts,
          extract_status: 'pending',
          original: { kind: 'local', mime_type: 'application/pdf' },
        });
        const filePath = accountOriginalPath(dir, accountId, item.item_id);
        await writeRealFile(filePath, 'EXTRACTED_SECRET_ORIGINAL');
        const siblings = await plantProtectedSiblings(dir, accountId, otherAccountId, item.item_id);

        const extractRes = await store.recordExtractResult({
          item_id: item.item_id,
          extract_status: 'ready',
          body_text: `OCR found ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-orig-extract-sec',
        });
        expect(extractRes.tier).toBe(LEVEL_SECRET);
        expect(extractRes.original).toBeNull();

        const settled = await store.settleJournal();
        expect(settled).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });
        expect(existsSync(filePath)).toBe(false);
        await assertProtectedSiblingsIntact(siblings);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/orig-4: Secret owner rule on a conversation removes every covered item original file', async () => {
    await withTempDir('olympus-store-a18-orig-4-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const otherAccountId = await seedOtherAccount(store);
        const ts = Date.UTC(2026, 11, 9, 10, 30);

        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-orig-secret-rule',
          kind: 'dm',
          title: 'Secret Rule Chat',
        });
        const i1 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-rule-1',
          conversation_id: conv.id,
          media_kind: 'image',
          body_text: 'Photo 1',
          body_hash: 'h-orig-rule-1',
          saved_at: ts,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'image/jpeg' },
        });
        const i2 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-rule-2',
          conversation_id: conv.id,
          media_kind: 'audio',
          body_text: 'Audio 2',
          body_hash: 'h-orig-rule-2',
          saved_at: ts + 1000,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'audio/ogg' },
        });
        const outside = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-rule-outside',
          media_kind: 'image',
          body_text: 'Outside chat photo',
          body_hash: 'h-orig-rule-out',
          saved_at: ts + 2000,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'image/jpeg' },
        });

        const path1 = accountOriginalPath(dir, accountId, i1.item_id);
        const path2 = accountOriginalPath(dir, accountId, i2.item_id);
        const pathOutside = accountOriginalPath(dir, accountId, outside.item_id);
        await writeRealFile(path1, 'COVERED_1');
        await writeRealFile(path2, 'COVERED_2');
        await writeRealFile(pathOutside, 'UNCOVERED_STAYS');
        const siblings = await plantProtectedSiblings(dir, accountId, otherAccountId, i1.item_id);

        await store.upsertOwnerRule({
          target_kind: 'conversation',
          target_id: conv.id,
          rule_kind: 'tier',
          tier: LEVEL_SECRET,
          source_origin: 'dashboard',
        });

        const settled = await store.settleJournal();
        expect(settled).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });
        expect(existsSync(path1)).toBe(false);
        expect(existsSync(path2)).toBe(false);
        expect(existsSync(pathOutside)).toBe(true);
        await assertProtectedSiblingsIntact(siblings);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/orig-5: rescreenItem making an item Secret removes its local original file on settle', async () => {
    await withTempDir('olympus-store-a18-orig-5-', async (dir) => {
      const v2Canary = 'A18_ORIG_RESCREEN_CANARY_V2';
      const ts = Date.UTC(2026, 11, 9, 10, 40);
      let accountId = '';
      let otherAccountId = '';
      let itemId = '';

      const storeV1 = await makeStore(dir, {
        secretScreen: createScriptedSecretScreen('A18_ORIG_V1_ONLY', 'scripted-v1'),
        limits: Object.freeze({ ...DEFAULT_LIMITS }),
      });
      try {
        accountId = await seedAccount(storeV1);
        otherAccountId = await seedOtherAccount(storeV1);
        const written = await storeV1.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-rescreen-item',
          media_kind: 'document',
          title: 'Note with rotated secret',
          body_text: `contains ${v2Canary}`,
          body_hash: 'h-orig-rescreen',
          saved_at: ts,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'application/pdf' },
        });
        itemId = written.item_id;
        await settlePrivateViaJudge(storeV1, itemId, 'h-orig-rescreen');
      } finally {
        await storeV1.close();
      }

      const filePath = accountOriginalPath(dir, accountId, itemId);
      await writeRealFile(filePath, 'RESCREEN_ORIGINAL_BYTES');
      const siblings = await plantProtectedSiblings(dir, accountId, otherAccountId, itemId);

      const storeV2 = await makeStore(dir, {
        secretScreen: createScriptedSecretScreen(v2Canary, 'scripted-v2'),
        limits: Object.freeze({ ...DEFAULT_LIMITS }),
      });
      try {
        const res = await storeV2.rescreenItem(itemId);
        expect(res.applied).toBe(true);
        expect(res.tier).toBe(LEVEL_SECRET);

        const settled = await storeV2.settleJournal();
        expect(settled).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });
        expect(existsSync(filePath)).toBe(false);
        await assertProtectedSiblingsIntact(siblings);
      } finally {
        await storeV2.close();
      }
    });
  });

  test('A18/orig-6: original null on a later write releases and removes the file on settle', async () => {
    await withTempDir('olympus-store-a18-orig-6-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const otherAccountId = await seedOtherAccount(store);
        const ts = Date.UTC(2026, 11, 9, 10, 50);

        const initial = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-release-null',
          media_kind: 'image',
          body_text: 'Photo before delete',
          body_hash: 'h-orig-null-1',
          saved_at: ts,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'image/png' },
        });
        expect(initial.original).toBe('local');
        const filePath = accountOriginalPath(dir, accountId, initial.item_id);
        await writeRealFile(filePath, 'RELEASE_NULL_BYTES');
        const siblings = await plantProtectedSiblings(
          dir,
          accountId,
          otherAccountId,
          initial.item_id,
        );

        const released = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-release-null',
          media_kind: 'image',
          body_text: 'Photo before delete',
          body_hash: 'h-orig-null-1',
          saved_at: ts,
          status: 'deleted',
          deleted_at: ts + 1000,
          extract_status: 'ready',
          original: null,
        });
        expect(released.original).toBeNull();

        const settled = await store.settleJournal();
        expect(settled).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });
        expect(existsSync(filePath)).toBe(false);
        await assertProtectedSiblingsIntact(siblings);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/orig-7: a later write giving local original again cancels owed removal so settling keeps the new file', async () => {
    await withTempDir('olympus-store-a18-orig-7-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const otherAccountId = await seedOtherAccount(store);
        const ts = Date.UTC(2026, 11, 9, 11, 0);

        const initial = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-readd',
          media_kind: 'image',
          body_text: 'Re-added image',
          body_hash: 'h-orig-readd',
          saved_at: ts,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'image/jpeg' },
        });
        const origPath = accountOriginalPath(dir, accountId, initial.item_id);
        const siblings = await plantProtectedSiblings(
          dir,
          accountId,
          otherAccountId,
          initial.item_id,
        );

        // Place a directory at origPath so the release stays owed rather than paying immediately.
        await mkdir(origPath, { recursive: true });
        const released = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-readd',
          media_kind: 'image',
          body_text: 'Re-added image',
          body_hash: 'h-orig-readd',
          saved_at: ts,
          extract_status: 'ready',
          original: null,
        });
        expect(released.original).toBeNull();
        expect((await store.settleJournal()).originals_owed).toBe(1);

        // Give the item a local original again: cancels what was owed in the same transaction.
        const restored = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-readd',
          media_kind: 'image',
          body_text: 'Re-added image',
          body_hash: 'h-orig-readd',
          saved_at: ts,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'image/jpeg', filename: 'new.jpg' },
        });
        expect(restored.original).toBe('local');

        // Caller puts the new file in place only after that write commits.
        await rmdir(origPath);
        await writeRealFile(origPath, 'NEW_ORIGINAL_MUST_SURVIVE_SETTLE');

        const settled = await store.settleJournal();
        expect(settled).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });
        expect(existsSync(origPath)).toBe(true);
        expect(await readFile(origPath, 'utf8')).toBe('NEW_ORIGINAL_MUST_SURVIVE_SETTLE');
        await assertProtectedSiblingsIntact(siblings);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/orig-8: a directory at the original path stays owed without throwing and pays once gone', async () => {
    await withTempDir('olympus-store-a18-orig-8-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const otherAccountId = await seedOtherAccount(store);
        const ts = Date.UTC(2026, 11, 9, 11, 10);

        const initial = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-dir-blocked',
          media_kind: 'document',
          body_text: 'Blocked original',
          body_hash: 'h-orig-dir',
          saved_at: ts,
          extract_status: 'ready',
          original: { kind: 'local', mime_type: 'application/pdf' },
        });
        const origPath = accountOriginalPath(dir, accountId, initial.item_id);
        await mkdir(origPath, { recursive: true });
        const siblings = await plantProtectedSiblings(
          dir,
          accountId,
          otherAccountId,
          initial.item_id,
        );

        await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-dir-blocked',
          media_kind: 'document',
          body_text: 'Blocked original',
          body_hash: 'h-orig-dir',
          saved_at: ts,
          extract_status: 'ready',
          original: null,
        });

        const blocked = await store.settleJournal();
        expect(blocked.originals_owed).toBe(1);
        expect(blocked.clear_owed_since).not.toBeNull();
        expect(existsSync(origPath)).toBe(true);

        // Once the directory is replaced by nothing, settling pays the debt.
        await rmdir(origPath);
        const paid = await store.settleJournal();
        expect(paid).toEqual({ clear_owed_since: null, originals_owed: 0, media_owed: 0 });
        await assertProtectedSiblingsIntact(siblings);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/orig-10: remote original reaches extract stage, clears on Secret, and owes nothing on disk', async () => {
    await withTempDir('olympus-store-a18-orig-10-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const ts = Date.UTC(2026, 11, 9, 11, 20);
        const remoteOrig: ItemOriginal = {
          kind: 'remote',
          url: 'https://provider.test/attachments/att-42',
          mime_type: 'application/pdf',
          filename: 'statement.pdf',
          size_bytes: 2048,
        };

        const written = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-remote-1',
          media_kind: 'document',
          title: 'Remote PDF',
          saved_at: ts,
          extract_status: 'pending',
          original: remoteOrig,
        });
        expect(written.original).toBe('remote');

        const pending = await store.nextPendingWork('extract', {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          now_ms: ts + 1000,
        });
        expect(pending.find((p) => p.item_id === written.item_id)?.original).toEqual(remoteOrig);

        const secRes = await store.recordExtractResult({
          item_id: written.item_id,
          extract_status: 'ready',
          body_text: `remote secret ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-orig-remote-sec',
        });
        expect(secRes.tier).toBe(LEVEL_SECRET);
        expect(secRes.original).toBeNull();

        expect(await store.settleJournal()).toEqual({
          clear_owed_since: null,
          originals_owed: 0,
          media_owed: 0,
        });
        const pendingAfter = await store.nextPendingWork('extract', {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          now_ms: ts + 2000,
        });
        expect(pendingAfter.some((p) => p.item_id === written.item_id)).toBe(false);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/orig-11: late recordExtractResult for an already-Secret item stores no text and leaves it Secret', async () => {
    await withTempDir('olympus-store-a18-orig-11-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-a18-orig-11-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-a18-orig-11-sec',
          reason: 'verify late extract result on Secret item stores no text',
        });
        const ts = Date.UTC(2026, 11, 9, 11, 30);

        const item = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orig-late-extract',
          media_kind: 'document',
          title: `Key ${SCRIPTED_SECRET_CANARY}`,
          saved_at: ts,
          extract_status: 'pending',
          original: { kind: 'local', mime_type: 'application/pdf' },
        });
        expect(item.tier).toBe(LEVEL_SECRET);
        expect(item.original).toBeNull();

        const lateToken = 'A18_LATE_EXTRACT_FOR_SECRET_ITEM_7711';
        const lateRes = await store.recordExtractResult({
          item_id: item.item_id,
          extract_status: 'ready',
          body_text: `${lateToken} should never be stored`,
          body_hash: 'h-orig-late-extract',
          chunks: [makeChunk(`${lateToken} should never be stored`, 'ch-orig-late')],
        });
        expect(lateRes.tier).toBe(LEVEL_SECRET);
        expect(lateRes.original).toBeNull();

        for (const scope of [privateScope, elevatedScope]) {
          expect(await store.getItem(scope, item.item_id)).toBeNull();
          expect(
            await store.getChunksForItem(scope, item.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const fts = await store.searchFts(scope, {
            query: lateToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(fts.hits).toHaveLength(0);
        }
        expect(await store.settleJournal()).toEqual({
          clear_owed_since: null,
          originals_owed: 0,
          media_owed: 0,
        });
      } finally {
        await store.close();
      }
    });
  });
}
