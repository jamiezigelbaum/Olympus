import { strict as assert } from 'node:assert';
import { describe } from '../../../../testkit.ts';
import type { Store, UpsertChunkInput } from '../../src/contracts/store.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../../src/types.ts';
import {
  account,
  chat,
  chunk,
  high,
  type Message,
  message,
  storeTest,
} from './stepback-fixtures.ts';

const v1 = 'debt-fixture-v1';
const v2 = 'debt-fixture-v2';

function vectorChunk(id: string, anchor: Message, other?: Message) {
  const members = other ? [anchor, other] : undefined;
  const text = members
    ? members.map(({ input }) => input.body_text).join('\n')
    : anchor.input.body_text!;
  return { ...chunk(id, text, members), index_version: v1 };
}

async function writeChunks(store: Store, anchor: Message, data: UpsertChunkInput) {
  const receipt = await store.replaceChunks({
    item_id: anchor.item_id,
    expected_body_hash: anchor.body_hash,
    chunks: [data],
  });
  assert.equal(receipt.applied, true, JSON.stringify(receipt));
}

async function pending(store: Store) {
  // The page can fit every fixture item, including duplicate rows if the merge is wrong.
  const rows = await store.nextPendingWork('embed', { limit: 20, now_ms: Date.now() });
  return rows.map(({ item_id }) => item_id).sort();
}

async function seed(store: Store) {
  const owner = await account(store);
  const oldRoom = await chat(store, owner.id, 'old-room');
  const newRoom = await chat(store, owner.id, 'new-room');
  const originalAnchor = await message(store, owner.id, 'original anchor', {
    conversation_id: oldRoom.id,
  });
  const member = await message(store, owner.id, 'moved member', {
    conversation_id: oldRoom.id,
  });
  const neighbour = await message(store, owner.id, 'new neighbour', {
    conversation_id: newRoom.id,
  });
  const uncovered = await message(store, owner.id, 'coverage debt only');
  const covered = await message(store, owner.id, 'no debt at v1');

  await store.setActiveIndexVersion(v1);
  await writeChunks(store, originalAnchor, vectorChunk('original stretch', originalAnchor, member));
  for (const item of [member, neighbour, covered]) {
    await writeChunks(store, item, vectorChunk(item.item_id, item));
  }
  assert.deepEqual(await pending(store), [uncovered.item_id], 'before the move');

  const moved = { ...member, input: { ...member.input, conversation_id: newRoom.id } };
  const receipt = await store.upsertItem(moved.input);
  assert.equal(receipt.item_id, moved.item_id);
  const saved = await store.getItem(high, moved.item_id);
  assert.equal(saved?.conversation_id, newRoom.id);
  assert.equal(saved?.body_hash, moved.body_hash);

  const owedAtV1 = [originalAnchor.item_id, moved.item_id, uncovered.item_id].sort();
  const owedAtV2 = [...owedAtV1, neighbour.item_id, covered.item_id].sort();
  assert.deepEqual(
    await pending(store),
    owedAtV1,
    'move records debt despite complete v1 coverage',
  );
  return { moved, neighbour, owedAtV1, owedAtV2 };
}

type Fixture = Awaited<ReturnType<typeof seed>>;
type Check = (write: string) => Promise<void>;
type Door = (store: Store, fixture: Fixture, check: Check) => Promise<void>;

async function writeMissingVector(store: Store, fixture: Fixture, check: Check) {
  const { moved, neighbour } = fixture;
  const shared = vectorChunk('new stretch', neighbour, moved);
  await writeChunks(store, neighbour, { ...shared, embedding: null, embedding_dim: null });
  await check('replaceChunks(neighbour, missing vector): member owes both kinds of work');
  return shared;
}

const doors = {
  'index version round trip': async (store, _fixture, check) => {
    for (const version of [v2, v1]) {
      const receipt = await store.setActiveIndexVersion(version);
      assert.equal(receipt.changed, true);
      await check(`setActiveIndexVersion(${version})`);
    }
  },
  'vector for another anchor': async (store, fixture, check) => {
    const shared = await writeMissingVector(store, fixture, check);
    await writeChunks(store, fixture.neighbour, shared);
    await check('replaceChunks(neighbour, vector for shared stretch)');
  },
  'neighbour re-chunks its stretch': async (store, fixture, check) => {
    await writeMissingVector(store, fixture, check);
    const { neighbour } = fixture;
    await writeChunks(store, neighbour, vectorChunk('neighbour only', neighbour));
    await check('replaceChunks(neighbour, drops shared stretch)');
  },
  'edit member': async (store, { moved }, check) => {
    const edited = {
      ...moved.input,
      message_kind: 'edit',
      body_text: 'Edited synthetic member',
      body_hash: 'edited-member-hash',
    } as const;
    const receipt = await store.upsertItem(edited);
    assert.equal(receipt.item_id, moved.item_id);
    moved.input = edited;
    moved.body_hash = edited.body_hash;
    assert.equal((await store.getItem(high, moved.item_id))?.body_hash, edited.body_hash);
    await check('upsertItem(edit member)');
  },
  're-extract member': async (store, { moved }, check) => {
    const extracted = {
      body_text: 'Re-extracted synthetic member',
      body_hash: 'extracted-member-hash',
    };
    const receipt = await store.recordExtractResult({
      item_id: moved.item_id,
      extract_status: 'ready',
      ...extracted,
    });
    assert.equal(receipt.item_id, moved.item_id);
    moved.input = { ...moved.input, ...extracted };
    moved.body_hash = extracted.body_hash;
    assert.equal((await store.getItem(high, moved.item_id))?.body_hash, extracted.body_hash);
    await check('recordExtractResult(member)');
  },
  're-screen member': async (store, { moved }, check) => {
    const receipt = await store.rescreenItem(moved.item_id);
    assert.equal(receipt.applied, true);
    assert.equal(receipt.screened_hash, moved.body_hash);
    await check('rescreenItem(member)');
  },
  'level round trip': async (store, { moved }, check) => {
    const original = (await store.getItem(high, moved.item_id))?.tier;
    assert.ok(original === LEVEL_PRIVATE || original === LEVEL_SECURE);
    const changed = original === LEVEL_PRIVATE ? LEVEL_SECURE : LEVEL_PRIVATE;
    for (const tier of [changed, original]) {
      await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: moved.item_id,
        rule_kind: 'tier',
        tier,
        source_origin: 'dashboard',
      });
      assert.equal((await store.getItem(high, moved.item_id))?.tier, tier);
      await check(`upsertOwnerRule(member, tier ${tier})`);
    }
  },
} satisfies Record<string, Door>;

async function checkSequence(store: Store, sequence: readonly Door[]) {
  const fixture = await seed(store);
  const failures: string[] = [];
  async function check(write: string, expected = 1) {
    const rows = await pending(store);
    const actual = rows.filter((id) => id === fixture.moved.item_id).length;
    if (actual !== expected) {
      failures.push(`${write}: expected ${expected} pending member row(s), got ${actual}`);
    }
  }

  for (const write of sequence) {
    // Collect failures so a first write cannot hide what the second write does.
    await write(store, fixture, check);
  }
  const { moved } = fixture;
  await writeChunks(store, moved, vectorChunk('rewritten member', moved));
  await check('replaceChunks(member, own rewritten chunks)', 0);
  assert.deepEqual(failures, [], failures.join('\n'));
}

describe('recorded re-chunk debt', () => {
  for (const [firstName, first] of Object.entries(doors)) {
    storeTest(firstName, (store) => checkSequence(store, [first]));
    for (const [secondName, second] of Object.entries(doors)) {
      if (first === second) continue;
      storeTest(`${firstName} then ${secondName}`, (store) =>
        checkSequence(store, [first, second]),
      );
    }
  }

  storeTest(
    'index version receipts count both kinds once and restore the exact v1 backlog',
    async (store) => {
      const { owedAtV1, owedAtV2 } = await seed(store);
      const before = await pending(store);
      const failures: string[] = [];

      for (const [version, expected] of [
        [v2, owedAtV2],
        [v1, owedAtV1],
      ] as const) {
        const receipt = await store.setActiveIndexVersion(version);
        assert.equal(receipt.changed, true);
        const actual = await pending(store);
        if (receipt.embed_owed !== expected.length || actual.length !== expected.length) {
          failures.push(
            `setActiveIndexVersion(${version}): expected ${expected.length} owed, ` +
              `receipt ${receipt.embed_owed}, nextPendingWork ${actual.length}`,
          );
        }
        const missing = expected.filter((id) => !actual.includes(id));
        const extra = actual.filter((id) => !expected.includes(id));
        if (missing.length || extra.length || new Set(actual).size !== actual.length) {
          failures.push(
            `nextPendingWork(${version}): ${missing.length} missing, ${extra.length} extra, ` +
              `${actual.length - new Set(actual).size} duplicate row(s)`,
          );
        }
      }

      const after = await pending(store);
      if (before.length !== after.length) {
        failures.push(`v1 round trip: before ${before.length}, after ${after.length}`);
      }
      assert.deepEqual(failures, [], failures.join('\n'));
    },
  );
});
