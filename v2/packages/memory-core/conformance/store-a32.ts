// Media-cache debt conformance for Store (L0 Amendment 32).
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readlink, rename, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { mediaCachePath } from '../src/account-files.ts';
import type { Store, UpsertChunkInput, UpsertItemInput } from '../src/contracts/store.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET, createPrivateReadScope } from '../src/types.ts';
import {
  SCRIPTED_SECRET_CANARY,
  createScriptedSecretScreen,
  type StoreCoreHelpers,
  type StoreFactoryOptions,
} from './store.ts';

const CACHE_BYTES = 'Synthetic media bytes';
const SHA = createHash('sha256').update(CACHE_BYTES).digest('hex');
const SAVED_AT = Date.UTC(2026, 0, 1);
const scope = createPrivateReadScope('conformance-a32');

async function blockCacheFile(dir: string, bytes = CACHE_BYTES) {
  const sha = createHash('sha256').update(bytes).digest('hex');
  const path = mediaCachePath(dir, sha);
  const staged = join(dir, `${sha}.staged`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  // The write may try to settle immediately. Hold a directory in its place to observe the debt.
  await rename(path, staged);
  await mkdir(path);
  await writeFile(join(path, 'keep'), 'Directory contents');
  return {
    path,
    async unblock(restoreFile = true) {
      expect(await readFile(join(path, 'keep'), 'utf8')).toBe('Directory contents');
      await rename(path, join(dir, `${sha}.directory`));
      if (restoreFile) await rename(staged, path);
    },
  };
}

async function expectMediaDebt(store: Store, count: number): Promise<void> {
  const state = await store.settleJournal();
  expect(state.media_owed).toBe(count);
  if (count > 0) expect(state.clear_owed_since).not.toBe(null);
}

async function expectRangeError(write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return;
  }
  throw new Error('Expected invalid media_sha256 to throw RangeError');
}

export function registerStoreA32Conformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk } = helpers;

  async function withStore(
    run: (store: Store, dir: string, options: StoreFactoryOptions) => Promise<void>,
    options = makeOptions(),
  ): Promise<void> {
    await withTempDir('olympus-store-a32-', async (dir) => {
      const store = await makeStore(dir, options);
      try {
        await store.setActiveIndexVersion('v1');
        await run(store, dir, options);
      } finally {
        await store.close();
      }
    });
  }

  async function seedMedia(
    store: Store,
    accountId: string,
    name: string,
    {
      sha = SHA,
      conversationId,
      body = 'Synthetic caption',
    }: { sha?: string; conversationId?: string; body?: string } = {},
  ) {
    const bodyHash = `body-${name}`;
    const input = {
      account_id: accountId,
      source: 'synthetic-source',
      external_id: name,
      conversation_id: conversationId,
      media_kind: 'image',
      body_text: body,
      body_hash: bodyHash,
      authored_at: SAVED_AT,
      saved_at: SAVED_AT,
      extract_status: 'ready',
    } satisfies UpsertItemInput;
    const { item_id: id } = await store.upsertItem(input);
    await settlePrivateViaJudge(store, id, bodyHash);
    const chunk = { ...makeChunk(body, `chunk-${name}`), media_sha256: sha };
    const replace = (chunks: readonly UpsertChunkInput[]) =>
      store.replaceChunks({ item_id: id, expected_body_hash: bodyHash, chunks });
    expect((await replace([chunk])).applied).toBe(true);
    expect(await store.getChunksForItem(scope, id, { limit: 1 })).toHaveLength(1);
    return { id, input, chunk, replace };
  }

  type MediaItem = Awaited<ReturnType<typeof seedMedia>>;
  const removalRoads: Record<string, (store: Store, item: MediaItem) => Promise<void>> = {
    'item write screens Secret': async (store, { input }) => {
      const result = await store.upsertItem({
        ...input,
        body_text: SCRIPTED_SECRET_CANARY,
        body_hash: 'secret-write',
      });
      expect(result.tier).toBe(LEVEL_SECRET);
    },
    'extract result screens Secret': async (store, { id }) => {
      const result = await store.recordExtractResult({
        item_id: id,
        extract_status: 'ready',
        body_text: SCRIPTED_SECRET_CANARY,
        body_hash: 'secret-extract',
      });
      expect(result.tier).toBe(LEVEL_SECRET);
    },
    'owner rule makes the item Secret': async (store, { id }) => {
      await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: id,
        rule_kind: 'tier',
        tier: LEVEL_SECRET,
        source_origin: 'dashboard',
      });
      expect(await store.getItem(scope, id)).toBeNull();
    },
    'atomic owner rule change makes the item Secret': async (store, { id }) => {
      await store.applyOwnerRuleChange(
        {
          kind: 'set_rule',
          rule: {
            target_kind: 'item',
            target_id: id,
            rule_kind: 'tier',
            tier: LEVEL_SECRET,
            source_origin: 'dashboard',
          },
        },
        { tap: 'none', actor: 'owner_agent', op: 'set-tier', nowMs: SAVED_AT + 1 },
      );
      expect(await store.getItem(scope, id)).toBeNull();
    },
    'chunk replacement drops the hash': async (_store, { chunk, replace }) => {
      expect(
        (await replace([{ ...chunk, text_hash: 'replacement', media_sha256: null }])).applied,
      ).toBe(true);
    },
    'item tombstone removes its chunks': async (store, { input }) => {
      await store.upsertItem({ ...input, status: 'deleted', deleted_at: SAVED_AT + 1 });
    },
  };

  for (const [road, remove] of Object.entries(removalRoads)) {
    test(`A32: ${road} and owes the last media file`, async () => {
      await withStore(async (store, dir) => {
        const accountId = await seedAccount(store);
        const item = await seedMedia(store, accountId, 'removed');
        const file = await blockCacheFile(dir);
        await remove(store, item);
        await expectMediaDebt(store, 1);
        await file.unblock();
        await expectMediaDebt(store, 0);
        expect(existsSync(file.path)).toBe(false);
      });
    });
  }

  test('A32: rescreening with changed rules owes the last media file', async () => {
    await withTempDir('olympus-store-a32-rescreen-', async (dir) => {
      const options = makeOptions();
      const before = await makeStore(dir, {
        ...options,
        secretScreen: createScriptedSecretScreen('OLD_RULE_ONLY', 'a32-before'),
      });
      let itemId: string;
      try {
        await before.setActiveIndexVersion('v1');
        const accountId = await seedAccount(before);
        const item = await seedMedia(before, accountId, 'rescreen', {
          body: SCRIPTED_SECRET_CANARY,
        });
        itemId = item.id;
      } finally {
        await before.close();
      }
      const file = await blockCacheFile(dir);
      const after = await makeStore(dir, {
        ...options,
        secretScreen: createScriptedSecretScreen(SCRIPTED_SECRET_CANARY, 'a32-after'),
      });
      try {
        const result = await after.rescreenItem(itemId);
        expect(result.applied).toBe(true);
        expect(result.tier).toBe(LEVEL_SECRET);
        await expectMediaDebt(after, 1);
        await file.unblock();
        await expectMediaDebt(after, 0);
        expect(existsSync(file.path)).toBe(false);
      } finally {
        await after.close();
      }
    });
  });

  test('A32: joining chats owes the media file of a dropped chunk', async () => {
    await withStore(async (store, dir) => {
      const accountId = await seedAccount(store);
      const chat = { account_id: accountId, kind: 'dm', title: 'Synthetic chat' } as const;
      const into = await store.upsertConversation({ ...chat, external_id: 'primary' });
      const from = await store.upsertConversation({ ...chat, external_id: 'secondary' });
      const item = await seedMedia(store, accountId, 'moved', { conversationId: from.id });
      const file = await blockCacheFile(dir);
      await store.upsertConversation({
        ...chat,
        external_id: into.external_id,
        alias_external_ids: [from.external_id],
      });
      expect((await store.getItem(scope, item.id))?.conversation_id).toBe(into.id);
      expect(await store.getChunksForItem(scope, item.id, { limit: 1 })).toHaveLength(0);
      await expectMediaDebt(store, 1);
      await file.unblock();
      await expectMediaDebt(store, 0);
      expect(existsSync(file.path)).toBe(false);
    });
  });

  for (const shared of [true, false]) {
    const title = shared ? 'one of two chunks keeps the hash' : 'replacement keeps the same hash';
    test(`A32: ${title}, so the file stays`, async () => {
      await withStore(async (store, dir) => {
        const accountId = await seedAccount(store);
        const item = await seedMedia(store, accountId, 'first');
        if (shared) await seedMedia(store, accountId, 'second');
        const file = await blockCacheFile(dir);
        const chunks = shared ? [] : [{ ...item.chunk, text_hash: 'same-media-replacement' }];
        expect((await item.replace(chunks)).applied).toBe(true);
        await expectMediaDebt(store, 0);
        await file.unblock();
        await expectMediaDebt(store, 0);
        expect(await readFile(file.path, 'utf8')).toBe(CACHE_BYTES);
      });
    });
  }

  test('A32: a link and its target survive settlement and the link stays owed', async () => {
    await withStore(async (store, dir) => {
      const accountId = await seedAccount(store);
      const item = await seedMedia(store, accountId, 'link');
      const path = mediaCachePath(dir, SHA);
      const target = join(dir, 'link-target');
      await mkdir(dirname(path), { recursive: true });
      await writeFile(target, CACHE_BYTES);
      await symlink(target, path);
      expect((await item.replace([])).applied).toBe(true);
      await expectMediaDebt(store, 1);
      expect((await lstat(path)).isSymbolicLink()).toBe(true);
      expect(await readlink(path)).toBe(target);
      expect(await readFile(target, 'utf8')).toBe(CACHE_BYTES);
    });
  });

  test('A32: an owed file that is missing counts as paid', async () => {
    await withStore(async (store, dir) => {
      const accountId = await seedAccount(store);
      const item = await seedMedia(store, accountId, 'missing');
      const file = await blockCacheFile(dir);
      expect((await item.replace([])).applied).toBe(true);
      await expectMediaDebt(store, 1);
      await file.unblock(false);
      expect(existsSync(file.path)).toBe(false);
      await expectMediaDebt(store, 0);
    });
  });

  test('A32: one settlement pays more than a page of owed media files', async () => {
    const options = makeOptions();
    const limits = Object.freeze({ ...options.limits, STORE_PAGE_ROWS: 2 });
    await withStore(
      async (store, dir) => {
        const accountId = await seedAccount(store);
        const count = limits.STORE_PAGE_ROWS + 1;
        const files = [];
        for (let index = 0; index < count; index += 1) {
          const bytes = `Synthetic image ${index}`;
          const sha = createHash('sha256').update(bytes).digest('hex');
          const item = await seedMedia(store, accountId, `page-${index}`, { sha });
          files.push(await blockCacheFile(dir, bytes));
          expect((await item.replace([])).applied).toBe(true);
        }
        await expectMediaDebt(store, count);
        for (const file of files) await file.unblock();
        await expectMediaDebt(store, 0);
        for (const file of files) expect(existsSync(file.path)).toBe(false);
      },
      { ...options, limits },
    );
  });

  test('A32: malformed hashes are refused by every chunk write without partial changes', async () => {
    await withStore(async (store, _dir, { limits }) => {
      const accountId = await seedAccount(store);
      const item = await seedMedia(store, accountId, 'invalid', { body: 'First second' });
      const window = { limit: limits.LIST_MAX_LIMIT };
      const before = await store.getItem(scope, item.id);
      const chunksBefore = await store.getChunksForItem(scope, item.id, window);
      for (const bad of [
        SHA.toUpperCase(),
        SHA.slice(1),
        `${SHA}a`,
        '../elsewhere',
        'g'.repeat(64),
        '',
      ]) {
        const chunks = [
          { ...makeChunk('First', 'valid-first-chunk'), media_sha256: SHA },
          {
            ...makeChunk('second', 'invalid-second-chunk'),
            chunk_index: 1,
            start_char: 'First '.length,
            end_char: item.input.body_text.length,
            media_sha256: bad,
          },
        ];
        await expectRangeError(() => item.replace(chunks));
        expect(await store.getChunksForItem(scope, item.id, window)).toEqual(chunksBefore);
        const changed = {
          body_text: item.input.body_text,
          body_hash: 'invalid-new-body',
          chunks,
        };
        await expectRangeError(() => store.upsertItem({ ...item.input, ...changed }));
        expect(await store.getItem(scope, item.id)).toEqual(before);
        expect(await store.getChunksForItem(scope, item.id, window)).toEqual(chunksBefore);
        await expectRangeError(() =>
          store.recordExtractResult({
            item_id: item.id,
            extract_status: 'ready',
            ...changed,
          }),
        );
        expect(await store.getItem(scope, item.id)).toEqual(before);
        expect(await store.getChunksForItem(scope, item.id, window)).toEqual(chunksBefore);
        await expectRangeError(() =>
          store.importSettledItem({
            ...item.input,
            ...changed,
            external_id: 'invalid-import',
            settled_tier: LEVEL_PRIVATE,
            settled_tier_source: 'judge',
          }),
        );
        expect((await store.countItems(scope, { account_id: accountId })).exact_count).toBe(1);
        await expectMediaDebt(store, 0);
      }
    });
  });

  test('A32: a read-only store reports media debt and leaves the file alone', async () => {
    await withStore(async (store, dir, options) => {
      const accountId = await seedAccount(store);
      const item = await seedMedia(store, accountId, 'readonly');
      const file = await blockCacheFile(dir);
      expect((await item.replace([])).applied).toBe(true);
      await expectMediaDebt(store, 1);
      await file.unblock();
      const reader = await makeStore(dir, { ...options, readonly: true });
      try {
        await expectMediaDebt(reader, 1);
        expect(await readFile(file.path, 'utf8')).toBe(CACHE_BYTES);
      } finally {
        await reader.close();
      }
      expect(await readFile(file.path, 'utf8')).toBe(CACHE_BYTES);
      await expectMediaDebt(store, 0);
      expect(existsSync(file.path)).toBe(false);
    });
  });
}
