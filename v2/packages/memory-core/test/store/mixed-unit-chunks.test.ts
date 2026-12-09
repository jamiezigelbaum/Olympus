import { strict as assert } from 'node:assert';
import { test, withTempDir } from '../../../../testkit.ts';
import { SCRIPTED_SECRET_CANARY } from '../../conformance/store.ts';
import type { Store } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import {
  createElevatedReadScope,
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ReadScope,
  secureUnitKey,
} from '../../src/types.ts';
import {
  account,
  chat,
  chunk,
  deps,
  high,
  indexVersion,
  low,
  type Message,
  message,
  replace,
  storeTest,
  vector,
} from './stepback-fixtures.ts';

const roomNames = ['A', 'B', 'C'] as const;
type Room = (typeof roomNames)[number];
type MemberLevel = typeof LEVEL_PRIVATE | typeof LEVEL_SECURE | typeof LEVEL_RESERVED_LOCAL;
type Member = readonly [room: Room, level: MemberLevel];
type Layout = readonly [anchor: Member, ...members: Member[]];

const layouts = {
  'one conversation': [
    ['A', LEVEL_PRIVATE],
    ['A', LEVEL_SECURE],
    ['A', LEVEL_PRIVATE],
  ],
  'audit: anchor in A, Secure member moved to B with unchanged text': [
    ['A', LEVEL_PRIVATE],
    ['B', LEVEL_SECURE],
    ['A', LEVEL_PRIVATE],
  ],
  'two required units with a Private anchor in a third': [
    ['A', LEVEL_PRIVATE],
    ['B', LEVEL_SECURE],
    ['C', LEVEL_SECURE],
  ],
  'Secure anchor and moved Secure member beside a moved Private member': [
    ['A', LEVEL_SECURE],
    ['B', LEVEL_SECURE],
    ['C', LEVEL_PRIVATE],
  ],
  'only Private members in three conversations': [
    ['A', LEVEL_PRIVATE],
    ['B', LEVEL_PRIVATE],
    ['C', LEVEL_PRIVATE],
  ],
  'moved member above the Secure scope ceiling': [
    ['A', LEVEL_SECURE],
    ['B', LEVEL_RESERVED_LOCAL],
    ['C', LEVEL_PRIVATE],
  ],
} satisfies Record<string, Layout>;

const auditLayout = layouts['audit: anchor in A, Secure member moved to B with unchanged text'];
const tokens = ['mixedunitopeningcanary', 'mixedunitmiddlecanary', 'mixedunittailcanary'];
const query = { query: tokens[1]!, limit: 10 };
const vectorQuery = { vector, limit: 10 };

async function ingestStretch(store: Store, layout: Layout) {
  const owner = await account(store);
  const a = await chat(store, owner.id, 'A');
  const rooms = { A: a, B: await chat(store, owner.id, 'B'), C: await chat(store, owner.id, 'C') };
  const members: Message[] = [];
  for (const [index, [, level]] of layout.entries()) {
    const member = await message(
      store,
      owner.id,
      tokens[index]!,
      { conversation_id: a.id, body_text: tokens[index], authored_at: 1_000 + index },
      level === LEVEL_RESERVED_LOCAL ? LEVEL_SECURE : level,
    );
    if (level === LEVEL_RESERVED_LOCAL) {
      const imported = await store.importSettledItem({
        ...member.input,
        settled_tier: level,
        settled_tier_source: 'manual',
      });
      assert.equal(imported.tier, level);
    }
    members.push(member);
  }
  // Today's store predates the setter and indexes embeddings without an active version.
  await store.setActiveIndexVersion?.(indexVersion);
  const anchor = members[0]!;
  const data = chunk(
    'mixed-unit-stretch',
    members.map(({ input }) => input.body_text).join('\n'),
    members,
  );
  assert.equal((await replace(store, anchor, data)).applied, true);
  return { owner, rooms, members, anchor, data };
}

type Stretch = Awaited<ReturnType<typeof ingestStretch>>;

async function moveMembers(store: Store, stretch: Stretch, layout: Layout) {
  for (const [index, [room, level]] of layout.entries()) {
    if (room === 'A') continue;
    const member = stretch.members[index]!;
    const moved = await store.upsertItem({
      ...member.input,
      conversation_id: stretch.rooms[room].id,
    });
    assert.equal(moved.item_id, member.item_id);
    assert.equal(moved.tier, level);
    const saved = await store.getItem(high, member.item_id);
    assert.equal(saved?.conversation_id, stretch.rooms[room].id);
    assert.equal(saved?.body_hash, member.body_hash);
  }
}

function* subsets(rooms: readonly Room[]) {
  for (let mask = 0; mask < 2 ** rooms.length; mask++) {
    yield rooms.filter((_, index) => (mask & (1 << index)) !== 0);
  }
}

function approving(stretch: Stretch, rooms: readonly Room[]) {
  return createElevatedReadScope({
    callerId: 'mixed-unit-fixture',
    reason: 'Read approved synthetic conversations',
    maxLevel: LEVEL_SECURE,
    secureUnits: new Set(
      rooms.map((room) =>
        secureUnitKey({ id: stretch.anchor.item_id, conversation_id: stretch.rooms[room].id }),
      ),
    ),
  });
}

const doors = {
  getChunksForItem: (store: Store, scope: ReadScope, stretch: Stretch) =>
    store.getChunksForItem(scope, stretch.anchor.item_id, { limit: 20 }),
  searchFts: (store: Store, scope: ReadScope) => store.searchFts(scope, query),
  searchVectors: (store: Store, scope: ReadScope) => store.searchVectors(scope, vectorQuery),
};

async function checkLayout(read: (typeof doors)[keyof typeof doors], name: string, layout: Layout) {
  return withTempDir('l1-mixed-units-', async (dir) => {
    const store = await openStore(dir, deps);
    try {
      const stretch = await ingestStretch(store, layout);
      const secureResult = await read(store, high, stretch);
      if (layout.every(([, level]) => level <= LEVEL_SECURE)) {
        const hits = 'hits' in secureResult ? secureResult.hits : secureResult;
        assert.equal(hits.length, 1, `${name}: fixture must be indexed before the move`);
      }
      const placements = layout.map(([, level]) => ['A', level] as const);
      const mismatches: string[] = [];
      for (const [phase, current] of [
        ['at ingest', placements],
        ['after move', layout],
      ] as const) {
        if (phase === 'after move') await moveMembers(store, stretch, layout);
        const privateResult = await read(store, low, stretch);
        const units = [...new Set(current.map(([room]) => room))];
        for (const allowed of subsets(units)) {
          const canRead = current.every(
            ([room, level]) =>
              level === LEVEL_PRIVATE || (level === LEVEL_SECURE && allowed.includes(room)),
          );
          const expected = JSON.stringify(canRead ? secureResult : privateResult);
          const actual = JSON.stringify(await read(store, approving(stretch, allowed), stretch));
          if (actual !== expected) {
            mismatches.push(
              `${name}, ${phase}, approves [${allowed}]: expected ${expected}, got ${actual}`,
            );
          }
        }
      }
      return mismatches;
    } finally {
      await store.close();
    }
  });
}

for (const [door, read] of Object.entries(doors)) {
  test(`mixed-unit chunks: ${door} checks every member across one to three conversations`, async () => {
    const mismatches: string[] = [];
    for (const [name, layout] of Object.entries(layouts)) {
      mismatches.push(...(await checkLayout(read, name, layout)));
    }
    assert.ok(mismatches.length === 0, mismatches.join('\n'));
  });
}

storeTest(
  'mixed-unit chunks: an unrestricted Secure scope still reads the moved stretch',
  async (store) => {
    const stretch = await ingestStretch(store, auditLayout);
    await moveMembers(store, stretch, auditLayout);

    assert.equal(high.secureUnits, undefined);
    const chunks = await store.getChunksForItem(high, stretch.anchor.item_id, { limit: 20 });
    assert.deepEqual(
      chunks.map(({ id, text, heading }) => ({ id, text, heading })),
      [{ id: stretch.data.id, text: stretch.data.text, heading: stretch.data.heading }],
    );
    const fts = await store.searchFts(high, query);
    assert.equal(fts.hits.length, 1);
    assert.equal(fts.hits[0]?.chunk_id, stretch.data.id);
    assert.equal(fts.hits[0]?.content_withheld, false);
    assert.equal(fts.hits[0]?.heading, stretch.data.heading);
    assert.ok(fts.hits[0]?.snippet?.includes(tokens[1]!));
    const vectors = await store.searchVectors(high, vectorQuery);
    assert.equal(vectors.hits.length, 1);
    assert.equal(vectors.hits[0]?.chunk_id, stretch.data.id);
    assert.equal(vectors.hits[0]?.content_withheld, false);
  },
);

storeTest(
  'mixed-unit chunks: a moved member becoming Secret removes the stretch from every door',
  async (store) => {
    const stretch = await ingestStretch(store, auditLayout);
    await moveMembers(store, stretch, auditLayout);
    const middle = stretch.members[1]!;
    const result = await store.upsertItem({
      ...middle.input,
      conversation_id: stretch.rooms.B.id,
      body_text: `${middle.input.body_text} ${SCRIPTED_SECRET_CANARY}`,
      body_hash: 'secret-promotion',
    });
    assert.equal(result.tier, LEVEL_SECRET);

    for (const scope of [low, high, approving(stretch, ['A']), approving(stretch, ['A', 'B'])]) {
      assert.deepEqual(
        await store.getChunksForItem(scope, stretch.anchor.item_id, { limit: 20 }),
        [],
      );
      assert.deepEqual((await store.searchFts(scope, query)).hits, []);
      assert.deepEqual((await store.searchVectors(scope, vectorQuery)).hits, []);
    }
  },
);

storeTest(
  'mixed-unit chunks: countSearchMatches keeps withheld matches and facets',
  async (store) => {
    const stretch = await ingestStretch(store, auditLayout);
    await moveMembers(store, stretch, auditLayout);

    const baseline = await store.countSearchMatches(low, { query: query.query });
    assert.equal(baseline.total_matching, 1);
    for (const allowed of subsets(['A', 'B'])) {
      const counts = await store.countSearchMatches(approving(stretch, allowed), {
        query: query.query,
      });
      assert.equal(JSON.stringify(counts), JSON.stringify(baseline), `approved [${allowed}]`);
    }
  },
);

storeTest(
  'mixed-unit chunks: moving a member owes re-chunk work for every containing chunk',
  async (store, dir) => {
    const stretch = await ingestStretch(store, auditLayout);
    const [first, middle, last] = stretch.members as [Message, Message, Message];
    const second = chunk('second-stretch', `${middle.input.body_text}\n${last.input.body_text}`, [
      last,
      middle,
    ]);
    assert.equal((await replace(store, last, second)).applied, true);
    assert.equal(
      (await replace(store, middle, chunk('own-chunk', middle.input.body_text!))).applied,
      true,
    );
    const unrelated = await message(store, stretch.owner.id, 'unrelated', {
      conversation_id: stretch.rooms.A.id,
    });
    assert.equal(
      (await replace(store, unrelated, chunk('unrelated-chunk', unrelated.input.body_text!)))
        .applied,
      true,
    );

    const observer = await openStore(dir, { ...deps, readonly: true });
    const pending = () => observer.nextPendingWork('embed', { limit: 10, now_ms: Date.now() });
    try {
      assert.deepEqual(await pending(), []);
      await store.upsertItem({ ...middle.input, conversation_id: stretch.rooms.B.id });
      const owed = await pending();
      const moved = await observer.getItem(high, middle.item_id);
      assert.equal(moved?.conversation_id, stretch.rooms.B.id);
      assert.equal(moved?.body_hash, middle.body_hash);
      const labels = new Map([
        [first.item_id, 'first stretch'],
        [last.item_id, 'second stretch'],
        [middle.item_id, 'moved member’s own chunk'],
      ]);
      assert.deepEqual(
        owed.map(({ item_id }) => labels.get(item_id) ?? 'unrelated item').sort(),
        [...labels.values()].sort(),
      );
    } finally {
      await observer.close();
    }
  },
);
