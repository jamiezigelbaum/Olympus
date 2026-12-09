import { join } from 'node:path';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import type { ImportedItemInspection, ImportedItemKey } from '../src/contracts/store-types.ts';
import { LEVEL_SECRET, LEVEL_SECURE } from '../src/types.ts';
import {
  type EndedRowFault,
  plantBrokenEndedRow,
  withStoreReadCount,
} from '../test/store/broken-ended-row.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';

const DB_FILENAME = 'a47.sqlite';
const EMPTY_HOLDS: ImportedItemInspection['holds'] = {
  text: false,
  pieces: false,
  vectors: false,
  search_rows: false,
};

function itemKey(accountId: string, externalId: string): ImportedItemKey {
  return { account_id: accountId, source: 'synthetic-source', external_id: externalId };
}

async function seedSecret(store: Store, key: ImportedItemKey): Promise<ImportedItemInspection> {
  const result = await store.upsertItem({
    ...key,
    media_kind: 'text',
    body_text: SCRIPTED_SECRET_CANARY,
    saved_at: 1,
  });
  expect(result.tier).toBe(LEVEL_SECRET);
  return { item_id: result.item_id, tier: LEVEL_SECRET, status: 'live', holds: EMPTY_HOLDS };
}

export function registerStoreA47Conformance({
  makeStore,
  makeOptions,
  seedAccount,
}: StoreCoreHelpers): void {
  async function withStore(
    dir: string,
    run: (store: Store, accountId: string, pageRows: number) => Promise<void>,
  ): Promise<void> {
    const options = makeOptions();
    const store = await makeStore(dir, { ...options, dbFilename: DB_FILENAME });
    try {
      await run(store, await seedAccount(store), options.limits.STORE_PAGE_ROWS);
    } finally {
      await store.close();
    }
  }

  test('A47: a clean Secret item returns only its id, tier, status and four false flags', async () => {
    await withTempDir('olympus-store-a47-', (dir) =>
      withStore(dir, async (store, accountId) => {
        const key = itemKey(accountId, 'clean');
        const expected = await seedSecret(store, key);
        expect(await store.inspectImportedItems([key])).toEqual([expected]);
      }),
    );
  });

  const faults: readonly EndedRowFault[] = ['text', 'pieces', 'vectors', 'search_rows'];
  for (const fault of faults) {
    test(`A47: inspection detects retained ${fault} on a Secret item`, async () => {
      await withTempDir('olympus-store-a47-', (dir) =>
        withStore(dir, async (store, accountId) => {
          const key = itemKey(accountId, fault);
          const expected = await seedSecret(store, key);
          plantBrokenEndedRow(dir, expected.item_id, fault, DB_FILENAME);
          const holds = { ...EMPTY_HOLDS, [fault]: true };
          // SQLite stores the vector on its carrier piece, so both exist in this case.
          if (fault === 'vectors') holds.pieces = true;
          expect(await store.inspectImportedItems([key])).toEqual([{ ...expected, holds }]);
        }),
      );
    });
  }

  test('A47: removed and missing rows keep their key positions, including repeated keys', async () => {
    await withTempDir('olympus-store-a47-', (dir) =>
      withStore(dir, async (store, accountId) => {
        const secret = itemKey(accountId, 'created-first');
        const expectedSecret = await seedSecret(store, secret);
        const removed = itemKey(accountId, 'created-second');
        const input = { ...removed, media_kind: 'text', saved_at: 1 } as const;
        const live = await store.upsertItem({ ...input, body_text: 'Synthetic removed text' });
        const deleted = await store.upsertItem({ ...input, status: 'deleted', deleted_at: 2 });
        expect(deleted.item_id).toBe(live.item_id);
        expect(deleted.tier).toBe(LEVEL_SECURE);
        const expectedRemoved: ImportedItemInspection = {
          item_id: live.item_id,
          tier: LEVEL_SECURE,
          status: 'deleted',
          holds: EMPTY_HOLDS,
        };
        const missing = itemKey(accountId, 'never-written');
        expect(await store.inspectImportedItems([removed, missing, secret, removed])).toEqual([
          expectedRemoved,
          null,
          expectedSecret,
          expectedRemoved,
        ]);
      }),
    );
  });

  test('A47: more than STORE_PAGE_ROWS keys are refused before any SQLite read', async () => {
    await withTempDir('olympus-store-a47-', (dir) =>
      withStoreReadCount(join(dir, DB_FILENAME), (readCount) =>
        withStore(dir, async (store, accountId, pageRows) => {
          const key = itemKey(accountId, 'page-limit');
          const expected = await seedSecret(store, key);
          const keys = Array.from({ length: pageRows }, () => key);
          const beforeRefusal = readCount();
          try {
            await store.inspectImportedItems([...keys, key]);
            fail('Expected RangeError for more than STORE_PAGE_ROWS keys');
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
          }
          expect(readCount()).toBe(beforeRefusal);
          expect(await store.inspectImportedItems(keys)).toEqual(keys.map(() => expected));
          expect(readCount()).toBeGreaterThan(beforeRefusal);
        }),
      ),
    );
  });
}
