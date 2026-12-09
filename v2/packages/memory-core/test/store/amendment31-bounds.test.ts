import { strict as assert } from 'node:assert';
import { test, withTempDir } from '../../../../testkit.ts';
import type { Store } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import {
  account,
  chat,
  chunk,
  deps,
  high,
  type Message,
  message,
  replace,
} from './stepback-fixtures.ts';

const cap = 3;

function boundedStoreTest(name: string, run: (store: Store) => Promise<void>) {
  test(name, async () => {
    await withTempDir('l1-amendment31-', async (dir) => {
      const store = await openStore(dir, {
        ...deps,
        limits: { ...deps.limits, TOTAL_MATCHING_CAP: cap, CHAT_STRETCH_MAX_MESSAGES: cap },
      });
      try {
        await run(store);
      } finally {
        await store.close();
      }
    });
  });
}

boundedStoreTest(
  'replaceChunks refuses a chunk over CHAT_STRETCH_MAX_MESSAGES before writing',
  async (store) => {
    const owner = await account(store);
    const room = await chat(store, owner.id, 'member-cap');
    const members: Message[] = [];
    for (let i = 0; i <= cap; i++) {
      members.push(await message(store, owner.id, `member-${i}`, { conversation_id: room.id }));
    }
    const anchor = members[0]!;
    const makeChunk = (id: string, selected: readonly Message[]) =>
      chunk(id, selected.map(({ input }) => input.body_text).join('\n'), selected);
    const prior = makeChunk('prior', members.slice(0, cap));
    assert.equal((await replace(store, anchor, prior)).applied, true);
    const before = await store.getChunksForItem(high, anchor.item_id, { limit: 1 });
    assert.deepEqual(
      before.map(({ id }) => id),
      [prior.id],
    );

    await assert.rejects(replace(store, anchor, makeChunk('oversized', members)), {
      name: 'RangeError',
      message: /CHAT_STRETCH_MAX_MESSAGES/,
    });
    assert.deepEqual(await store.getChunksForItem(high, anchor.item_id, { limit: 1 }), before);
  },
);

boundedStoreTest('getPersonWithIdentities refuses above TOTAL_MATCHING_CAP', async (store) => {
  const person = await store.upsertPerson({ display_name: 'Many identities' });
  for (let i = 0; i <= cap; i++) {
    await store.upsertIdentity({
      person_id: person.id,
      kind: 'handle',
      value_norm: `identity-${i}`,
      source: 'synthetic',
      link_reason: 'synthetic fixture',
    });
    if (i === cap - 1) {
      assert.equal((await store.getPersonWithIdentities(person.id))?.identities.length, cap);
    }
  }
  await assert.rejects(store.getPersonWithIdentities(person.id), {
    name: 'RangeError',
    message: /TOTAL_MATCHING_CAP/,
  });
});

boundedStoreTest('listPeopleExclusions refuses above TOTAL_MATCHING_CAP', async (store) => {
  const person = await store.upsertPerson({ display_name: 'Many exclusions' });
  for (let i = 0; i <= cap; i++) {
    const other = await store.upsertPerson({ display_name: `Excluded ${i}` });
    await store.addPeopleExclusion(person.id, other.id);
    if (i === cap - 1) assert.equal((await store.listPeopleExclusions(person.id)).length, cap);
  }
  await assert.rejects(store.listPeopleExclusions(person.id), {
    name: 'RangeError',
    message: /TOTAL_MATCHING_CAP/,
  });
});
