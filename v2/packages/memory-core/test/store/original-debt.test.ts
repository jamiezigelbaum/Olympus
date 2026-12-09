import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import { accountOriginalPath } from '../../src/account-files.ts';
import type { Store, UpsertOwnerRuleInput } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_SECRET } from '../../src/types.ts';
import { account, chat, deps, high } from './stepback-fixtures.ts';

const marker = 'synthetic-screen-marker';
const original = { kind: 'local', mime_type: 'application/pdf' } as const;
const paid = { clear_owed_since: null, originals_owed: 0, media_owed: 0 };
const fixtureBytes = 'synthetic original';
const siblingBytes = 'unrelated sibling';
const otherAccountBytes = 'unrelated account';
const crashFlag = '--original-debt-crash-writer';

type CrashCommit = Pick<Fixture, 'item' | 'path' | 'sibling' | 'otherPath'>;

function screening() {
  const scripted = createScriptedSecretScreen(marker);
  let enabled = false;
  return {
    ...deps,
    secretScreen: {
      rulesVersion: scripted.rulesVersion,
      screen: (input: Parameters<typeof scripted.screen>[0]) =>
        enabled ? scripted.screen(input) : deps.secretScreen.screen(input),
    },
    enable: () => {
      enabled = true;
    },
  };
}

function secretRule(target_kind: UpsertOwnerRuleInput['target_kind'], target_id: string) {
  return {
    target_kind,
    target_id,
    tier: LEVEL_SECRET,
    rule_kind: 'tier',
    source_origin: 'dashboard',
  } as const;
}

async function setup(store: Store, dir: string, route: string) {
  const owner = await account(store);
  const other = await account(store, 'other');
  const room = await chat(store, owner.id, 'original-room');
  const folder = await store.upsertFolder({
    account_id: owner.id,
    external_id: 'ruled-folder',
    name: 'Ruled folder',
  });
  const person = await store.upsertPerson({ display_name: 'Synthetic sender' });
  const sender = await store.upsertIdentity({
    person_id: person.id,
    kind: 'handle',
    value_norm: 'synthetic-sender',
    source: 'synthetic',
    link_reason: 'synthetic fixture',
  });
  const parentInput = {
    account_id: owner.id,
    source: 'synthetic',
    external_id: 'original-parent',
    media_kind: 'text',
    body_text: 'Synthetic parent',
    body_hash: 'parent-body',
  } as const;
  const parent = await store.upsertItem(parentInput);
  const inheritFolder = route === 'child follows parent into Secret folder';

  let undoId: string | undefined;
  if (route === 'undo restores Secret rule') {
    const { rule } = await store.upsertOwnerRule(secretRule('folder', folder.id));
    const removed = await store.deleteOwnerRule(rule.id, {
      actor: 'owner_dashboard',
      op: 'delete_owner_rule',
    });
    undoId = removed.change_id;
    assert.ok(undoId);
  }
  if (inheritFolder) await store.upsertOwnerRule(secretRule('folder', folder.id));

  const input = {
    account_id: owner.id,
    source: 'synthetic',
    external_id: 'original-item',
    media_kind: 'document',
    body_text: marker,
    body_hash: 'original-body',
    extract_status: 'ready',
    conversation_id: room.id,
    sender_identity_id: sender.id,
    ...(inheritFolder ? { parent_item_id: parent.item_id } : { folder_ids: [folder.id] }),
  } as const;
  const item = await store.upsertItem({ ...input, original });
  assert.equal((await store.getItem(high, item.item_id))?.body_text, marker);
  const path = accountOriginalPath(dir, owner.id, item.item_id);
  const sibling = join(dirname(path), 'unrelated-sibling');
  const otherPath = accountOriginalPath(dir, other.id, item.item_id);
  await mkdir(dirname(path), { recursive: true });
  await mkdir(dirname(otherPath), { recursive: true });
  await writeFile(path, fixtureBytes);
  await writeFile(sibling, siblingBytes);
  await writeFile(otherPath, otherAccountBytes);
  return { item, input, parentInput, room, folder, person, undoId, path, sibling, otherPath };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
type Release = (store: Store, fixture: Fixture, enableScreen: () => void) => Promise<unknown>;

const secretRoutes = {
  rescreenItem: (store, { item }, enable) => {
    enable();
    return store.rescreenItem(item.item_id);
  },
  upsertItem: (store, { input }, enable) => {
    enable();
    return store.upsertItem({
      ...input,
      body_text: `Changed ${marker}`,
      body_hash: 'changed-body',
    });
  },
  'upsertItem edit': (store, { input }, enable) => {
    enable();
    return store.upsertItem({
      ...input,
      message_kind: 'edit',
      body_text: `Edited ${marker}`,
      body_hash: 'edited-body',
    });
  },
  recordExtractResult: (store, { item }, enable) => {
    enable();
    return store.recordExtractResult({
      item_id: item.item_id,
      extract_status: 'ready',
      body_text: `Extracted ${marker}`,
      body_hash: 'extracted-body',
    });
  },
  'owner item rule': (store, { item }) => store.upsertOwnerRule(secretRule('item', item.item_id)),
  'owner folder rule': (store, { folder }) =>
    store.upsertOwnerRule(secretRule('folder', folder.id)),
  'owner chat rule': (store, { room }) =>
    store.upsertOwnerRule(secretRule('conversation', room.id)),
  'owner sender rule': (store, { person }) =>
    store.upsertOwnerRule(secretRule('person', person.id)),
  'owner account rule': (store, { input }) =>
    store.upsertOwnerRule(secretRule('account', input.account_id)),
  'owner source rule': (store, { input }) =>
    store.upsertOwnerRule(secretRule('source', input.source)),
  'undo restores Secret rule': (store, { undoId }) =>
    store.undoOwnerRuleChange(undoId!, Date.now()),
  importSettledItem: (store, { input }) =>
    store.importSettledItem({
      ...input,
      settled_tier: LEVEL_SECRET,
      settled_tier_source: 'manual',
    }),
  'child follows parent into Secret folder': (store, { parentInput, folder }) =>
    store.upsertItem({ ...parentInput, folder_ids: [folder.id] }),
  'conversation join inherits Secret rule': async (store, { input, room }) => {
    const ruled = await chat(store, input.account_id, 'secret-room');
    await store.upsertOwnerRule(secretRule('conversation', ruled.id));
    await store.upsertConversation({
      account_id: input.account_id,
      external_id: ruled.external_id,
      alias_external_ids: [room.external_id],
      kind: ruled.kind,
      title: ruled.title,
    });
  },
} satisfies Record<string, Release>;

const releaseRoutes: Record<string, Release> = {
  ...secretRoutes,
  'item tombstone': (store, { input }) =>
    store.upsertItem({ ...input, status: 'deleted', deleted_at: Date.now() }),
  'original set to null': (store, { input }) => store.upsertItem({ ...input, original: null }),
};

async function blockRemoval(path: string) {
  // A link must stay owed, even when its target is a real regular file.
  const parked = `${path}.parked`;
  await rename(path, parked);
  await symlink(basename(parked), path);
  return () => rename(parked, path);
}

async function observeDebt(dir: string, fixture: Fixture) {
  const observer = await openStore(dir, { ...deps, readonly: true });
  try {
    assert.ok((await lstat(fixture.path)).isSymbolicLink());
    assert.equal(await readFile(fixture.path, 'utf8'), fixtureBytes);
    return await observer.settleJournal();
  } finally {
    await observer.close();
  }
}

async function assertUnrelatedFilesRemain(fixture: Pick<Fixture, 'sibling' | 'otherPath'>) {
  assert.equal(await readFile(fixture.sibling, 'utf8'), siblingBytes);
  assert.equal(await readFile(fixture.otherPath, 'utf8'), otherAccountBytes);
}

async function assertRemoved(path: string) {
  await assert.rejects(lstat(path), { code: 'ENOENT' });
}

async function withWriter(run: (dir: string, store: Store, enable: () => void) => Promise<void>) {
  await withTempDir('l1-original-debt-', async (dir) => {
    const options = screening();
    const store = await openStore(dir, options);
    try {
      await run(dir, store, options.enable);
    } finally {
      await store.close();
    }
  });
}

function registerTests() {
  for (const [route, release] of Object.entries(releaseRoutes)) {
    test(`original debt: ${route}`, () =>
      withWriter(async (dir, store, enable) => {
        const fixture = await setup(store, dir, route);
        const allowRemoval = await blockRemoval(fixture.path);
        await release(store, fixture, enable);
        if (route !== 'original set to null') {
          assert.equal(await store.getItem(high, fixture.item.item_id), null, 'purge must commit');
        }
        const blocked = await observeDebt(dir, fixture);
        assert.equal(blocked.originals_owed, 1, 'committed release must leave one original owed');
        assert.equal(typeof blocked.clear_owed_since, 'number');

        assert.deepEqual(await store.settleJournal(), blocked, 'a link cannot pay the debt');
        await allowRemoval();
        assert.deepEqual(await store.settleJournal(), paid);
        await assertRemoved(fixture.path);
        await assertUnrelatedFilesRemain(fixture);
      }));
  }

  test('original debt: assigning a new local original cancels the outstanding removal', () =>
    withWriter(async (dir, store) => {
      const fixture = await setup(store, dir, 'restore original');
      const allowRemoval = await blockRemoval(fixture.path);
      await store.upsertItem({ ...fixture.input, original: null });
      const blocked = await observeDebt(dir, fixture);
      assert.equal(blocked.originals_owed, 1);

      const restored = await store.upsertItem({ ...fixture.input, original });
      assert.equal(restored.original, 'local');
      await allowRemoval();
      await writeFile(fixture.path, 'replacement original');
      assert.deepEqual(await store.settleJournal(), paid);
      assert.equal(await readFile(fixture.path, 'utf8'), 'replacement original');
      await assertUnrelatedFilesRemain(fixture);
    }));

  test('original debt: a symbolic link at an original path stays owed and leaves its target untouched', () =>
    withWriter(async (dir, store) => {
      const fixture = await setup(store, dir, 'symlink target untouched');
      const target = join(dir, 'symlink-target.txt');
      const targetBytes = 'TARGET_MUST_STAY_UNTOUCHED';
      await writeFile(target, targetBytes);
      await unlink(fixture.path);
      await symlink(target, fixture.path);

      await store.upsertItem({ ...fixture.input, original: null });

      const settled = await store.settleJournal();
      assert.equal(settled.originals_owed, 1);
      assert.equal(typeof settled.clear_owed_since, 'number');
      assert.ok((await lstat(fixture.path)).isSymbolicLink());
      assert.equal(await readFile(target, 'utf8'), targetBytes);
      await assertUnrelatedFilesRemain(fixture);
    }));

  for (const [component, depth] of [
    ['originals folder', 1],
    ['account folder', 2],
    ['parent of the account folder', 3],
  ] as const) {
    test(`settleJournal keeps debt when the ${component} is a symbolic link`, () =>
      withWriter(async (dir, store) => {
        await withTempDir('l1-original-outside-', async (outside) => {
          const fixture = await setup(store, dir, component);
          const restoreLeaf = await blockRemoval(fixture.path);
          await store.upsertItem({ ...fixture.input, original: null });
          assert.equal((await store.settleJournal()).originals_owed, 1, 'seed debt at leaf link');

          let link = fixture.path;
          for (let i = 0; i < depth; i++) link = dirname(link);
          const parked = `${link}.parked`;
          const targetFile = join(outside, relative(link, fixture.path));
          const targetBytes = 'synthetic file outside the account tree';
          await mkdir(dirname(targetFile), { recursive: true });
          await writeFile(targetFile, targetBytes);
          await restoreLeaf();
          await rename(link, parked);
          await symlink(outside, link, 'dir');
          try {
            const receipt = await store.settleJournal();
            const file = await readFile(targetFile, 'utf8').catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return null;
                throw error;
              },
            );
            assert.deepEqual(
              {
                owed: receipt.originals_owed,
                target: file,
                link: (await lstat(link)).isSymbolicLink(),
              },
              { owed: 1, target: targetBytes, link: true },
            );
            assert.equal(typeof receipt.clear_owed_since, 'number');
          } finally {
            await unlink(link);
            await rename(parked, link);
          }
          assert.deepEqual(await store.settleJournal(), paid);
          await assertRemoved(fixture.path);
        });
      }));
  }

  test('original debt: open pays a committed purge after SIGKILL', async () => {
    await withTempDir('l1-original-crash-', async (dir) => {
      const script = fileURLToPath(import.meta.url);
      const child = spawn(process.execPath, [script, crashFlag, dir], {
        stdio: ['pipe', 'pipe', 'inherit'],
        timeout: 4_000,
        killSignal: 'SIGKILL',
      });
      const exited = once(child, 'exit');
      const output = createInterface({ input: child.stdout });
      try {
        const commit = await output[Symbol.asyncIterator]().next();
        assert.equal(commit.done, false, 'writer exited before acknowledging the purge');
        const { item, path, sibling, otherPath } = JSON.parse(commit.value) as CrashCommit;
        assert.equal(child.kill('SIGKILL'), true);
        assert.deepEqual(await exited, [null, 'SIGKILL']);

        const observer = await openStore(dir, { ...deps, readonly: true });
        try {
          assert.equal(await observer.getItem(high, item.item_id), null);
          const blocked = await observer.settleJournal();
          assert.equal(blocked.originals_owed, 1);
          assert.equal(typeof blocked.clear_owed_since, 'number');
        } finally {
          await observer.close();
        }
        assert.ok((await lstat(path)).isSymbolicLink());
        await rename(`${path}.parked`, path);
        assert.equal(await readFile(path, 'utf8'), fixtureBytes);

        const reopened = await openStore(dir, deps);
        try {
          await assertRemoved(path);
          assert.deepEqual(await reopened.settleJournal(), paid);
          await assertUnrelatedFilesRemain({ sibling, otherPath });
        } finally {
          await reopened.close();
        }
      } finally {
        child.kill('SIGKILL');
        output.close();
        await exited;
      }
    });
  });
}

if (process.argv[2] === crashFlag) {
  const dir = process.argv[3]!;
  const options = screening();
  const writer = await openStore(dir, options);
  const fixture = await setup(writer, dir, 'crash');
  await blockRemoval(fixture.path);
  await secretRoutes.rescreenItem(writer, fixture, options.enable);
  const { item, path, sibling, otherPath } = fixture;
  const commit: CrashCommit = { item, path, sibling, otherPath };
  console.log(JSON.stringify(commit));
  // Leave Store open so SIGKILL prevents the close-time settlement.
  process.stdin.resume();
  await once(process.stdin, 'end');
} else {
  registerTests();
}
