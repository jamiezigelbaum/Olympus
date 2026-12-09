// Amendment 37: original placement through the Store contract.

import { lstatSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { accountFolder, accountHelperFolder, accountOriginalPath } from '../src/account-files.ts';
import type { Store, UpsertItemInput } from '../src/contracts/store.ts';
import { LEVEL_SECRET } from '../src/types.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';

const FILE_BYTES = 'synthetic original bytes';
const HELPER_REL = 'handover/original.bin';

async function seed(helpers: StoreCoreHelpers, store: Store, dir: string) {
  const accountId = await helpers.seedAccount(store);
  const input = {
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'a37-original',
    media_kind: 'document',
    title: 'Synthetic document',
    saved_at: Date.UTC(2026, 11, 9),
    extract_status: 'pending',
    original: { kind: 'local', mime_type: 'application/octet-stream' },
  } satisfies UpsertItemInput;
  const item = await store.upsertItem(input);
  expect(item.original).toBe('local');
  const account = accountFolder(dir, accountId);
  const helper = accountHelperFolder(dir, accountId);
  const source = join(helper, HELPER_REL);
  const destination = accountOriginalPath(dir, accountId, item.item_id);
  await mkdir(dirname(source), { recursive: true });
  await mkdir(dirname(destination), { recursive: true });
  return {
    input,
    account,
    helper,
    source,
    destination,
    placement: { item_id: item.item_id, helper_rel: HELPER_REL },
  };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

async function makeSecret(store: Store, { placement }: Fixture): Promise<void> {
  const result = await store.recordExtractResult({
    item_id: placement.item_id,
    extract_status: 'ready',
    body_text: `Synthetic secret ${SCRIPTED_SECRET_CANARY}`,
    body_hash: 'a37-secret-extract',
  });
  expect(result.tier).toBe(LEVEL_SECRET);
  expect(result.original).toBeNull();
}

// Capture listings, identities and contents without following symlinks.
async function snapshot(path: string): Promise<unknown> {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return { inode: stat.ino, link: await readlink(path) };
  if (stat.isDirectory()) {
    const names = (await readdir(path)).sort();
    const entries = await Promise.all(
      names.map(async (name) => [name, await snapshot(join(path, name))]),
    );
    return { inode: stat.ino, entries };
  }
  return { inode: stat.ino, bytes: await readFile(path, 'utf8') };
}

async function assertRefused(
  store: Store,
  fixture: Fixture,
  answer: 'failed' | 'not_wanted',
  helperRel = HELPER_REL,
  paths = [fixture.account],
): Promise<void> {
  const before = await Promise.all(paths.map(snapshot));
  expect(await store.placeOriginal({ ...fixture.placement, helper_rel: helperRel })).toBe(answer);
  expect(await Promise.all(paths.map(snapshot))).toEqual(before);
}

export function registerStoreA37Conformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions } = helpers;

  async function withFixture(run: (store: Store, fixture: Fixture, dir: string) => Promise<void>) {
    await withTempDir('olympus-store-a37-', async (temp) => {
      const dir = await realpath(temp);
      const store = await makeStore(dir, makeOptions());
      try {
        await run(store, await seed(helpers, store, dir), dir);
      } finally {
        await store.close();
      }
    });
  }

  test('A37: places a local original by rename and accepts a replay', async () => {
    await withFixture(async (store, { source, destination, placement }) => {
      await writeFile(source, FILE_BYTES);
      const before = await lstat(source);
      expect(await store.placeOriginal(placement)).toBe('placed');
      expect(lstatSync(source, { throwIfNoEntry: false })).toBeUndefined();
      const after = await lstat(destination);
      expect(after.isFile()).toBe(true);
      expect(after.ino).toBe(before.ino);
      expect(after.dev).toBe(before.dev);
      expect(await readFile(destination, 'utf8')).toBe(FILE_BYTES);

      expect(await store.placeOriginal(placement)).toBe('placed');
      expect(lstatSync(source, { throwIfNoEntry: false })).toBeUndefined();
      expect(await snapshot(destination)).toEqual({ inode: before.ino, bytes: FILE_BYTES });
    });
  });

  const stopWanting: Record<string, (store: Store, fixture: Fixture) => Promise<void>> = {
    'made Secret': makeSecret,
    removed: async (store, { input, placement }) => {
      const { original: _original, ...fields } = input;
      const result = await store.upsertItem({
        ...fields,
        status: 'deleted',
        deleted_at: input.saved_at + 1,
      });
      expect(result.item_id).toBe(placement.item_id);
    },
    'original cleared': async (store, { input, placement }) => {
      const result = await store.upsertItem({ ...input, original: null });
      expect(result.item_id).toBe(placement.item_id);
      expect(result.original).toBeNull();
    },
  };

  for (const [reason, change] of Object.entries(stopWanting)) {
    test(`A37: leaves the hand-over alone when the item is ${reason}`, async () => {
      await withFixture(async (store, fixture) => {
        await writeFile(fixture.source, FILE_BYTES);
        await change(store, fixture);
        expect(await readFile(fixture.source, 'utf8')).toBe(FILE_BYTES);
        expect(lstatSync(fixture.destination, { throwIfNoEntry: false })).toBeUndefined();
        await assertRefused(store, fixture, 'not_wanted');
      });
    });
  }

  test('A37: refuses a missing source and destination', async () => {
    await withFixture(async (store, fixture) => {
      await assertRefused(store, fixture, 'failed');
    });
  });

  for (const end of ['source', 'destination'] as const) {
    for (const kind of ['link', 'directory'] as const) {
      test(`A37: refuses a ${kind} at the ${end}`, async () => {
        await withFixture(async (store, fixture) => {
          if (end === 'destination') await writeFile(fixture.source, FILE_BYTES);
          const invalid = fixture[end];
          if (kind === 'link') {
            const target = join(fixture.helper, 'link-target.bin');
            await writeFile(target, FILE_BYTES);
            await symlink(target, invalid);
          } else {
            await mkdir(invalid);
          }
          await assertRefused(store, fixture, 'failed');
        });
      });
    }
  }

  test('A37: refuses a replay when the destination is a link to a regular file', async () => {
    await withFixture(async (store, fixture) => {
      const target = join(fixture.helper, 'link-target.bin');
      await writeFile(target, FILE_BYTES);
      await symlink(target, fixture.destination);
      await assertRefused(store, fixture, 'failed');
    });
  });

  const components: Record<string, (fixture: Fixture) => string> = {
    accounts: ({ account }) => dirname(account),
    'account folder': ({ account }) => account,
    'helper folder': ({ helper }) => helper,
    'nested helper folder': ({ source }) => dirname(source),
    'originals folder': ({ destination }) => dirname(destination),
  };

  for (const [name, getComponent] of Object.entries(components)) {
    test(`A37: refuses a link at the ${name} component`, async () => {
      await withFixture(async (store, fixture, dir) => {
        await writeFile(fixture.source, FILE_BYTES);
        const component = getComponent(fixture);
        const target = join(dir, 'relocated-directory');
        await rename(component, target);
        await symlink(target, component);
        await assertRefused(store, fixture, 'failed', HELPER_REL, [
          dirname(fixture.account),
          target,
        ]);
      });
    });
  }

  const invalidPaths: Record<string, (fixture: Fixture) => string> = {
    absolute: ({ source }) => source,
    empty: () => '',
    'empty part': () => 'handover//original.bin',
    'dot part': () => 'handover/./original.bin',
    'parent part': () => 'handover/../handover/original.bin',
  };

  for (const [name, helperRel] of Object.entries(invalidPaths)) {
    test(`A37: refuses an invalid helper path (${name})`, async () => {
      await withFixture(async (store, fixture) => {
        await writeFile(fixture.source, FILE_BYTES);
        await assertRefused(store, fixture, 'failed', helperRel(fixture));
      });
    });
  }

  test('A37: making an item Secret after placement clears the file and its debt', async () => {
    await withFixture(async (store, fixture) => {
      await writeFile(fixture.source, FILE_BYTES);
      expect(await store.placeOriginal(fixture.placement)).toBe('placed');
      expect(await readFile(fixture.destination, 'utf8')).toBe(FILE_BYTES);
      await makeSecret(store, fixture);
      expect((await store.settleJournal()).originals_owed).toBe(0);
      expect(lstatSync(fixture.destination, { throwIfNoEntry: false })).toBeUndefined();
    });
  });

  test('A37: a read-only store refuses placement and moves nothing', async () => {
    await withFixture(async (_store, fixture, dir) => {
      await writeFile(fixture.source, FILE_BYTES);
      const reader = await makeStore(dir, { ...makeOptions(), readonly: true });
      try {
        await assertRefused(reader, fixture, 'failed');
      } finally {
        await reader.close();
      }
    });
  });
}
