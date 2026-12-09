import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store, UpsertChunkInput } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_SECRET } from '../../src/types.ts';
import { account, chunk, deps, message, replace, storeTest } from './stepback-fixtures.ts';

const versions = ['fixture-a', 'fixture-b', 'fixture-c'] as const;
type Version = (typeof versions)[number];

function orders<T>(values: readonly T[]): T[][] {
  if (values.length === 0) return [[]];
  return values.flatMap((value) =>
    orders(values.filter((other) => other !== value)).map((tail) => [value, ...tail]),
  );
}

interface ItemState {
  live: boolean;
  secret: boolean;
  chunks: Set<Version>[];
}

function expectedPending(items: ReadonlyMap<string, ItemState>, active: Version) {
  return [...items]
    .filter(
      ([, state]) =>
        state.live &&
        !state.secret &&
        (state.chunks.length === 0 || state.chunks.some((vectors) => !vectors.has(active))),
    )
    .map(([id]) => id)
    .sort();
}

async function pending(store: Store, fixtureCount: number, priority?: readonly string[]) {
  // The door has a limit but no cursor. Widen it until the complete result fits.
  for (let limit = 1; limit <= 2 * (fixtureCount + 1); limit *= 2) {
    const rows = await store.nextPendingWork('embed', {
      limit,
      now_ms: 10_000,
      priority_item_ids: priority,
    });
    if (rows.length < limit) return rows.map(({ item_id }) => item_id).sort();
  }
  assert.fail('pending work returned more items than the fixture contains');
}

storeTest(
  'embed work matches an independent resolver after each generated write',
  async (store) => {
    const owner = await account(store);
    const items = new Map<string, ItemState>();
    const mismatches: object[] = [];
    let active: Version = 'fixture-b';
    const unconfigured = await message(store, owner.id, 'index version not configured');
    assert.deepEqual(await pending(store, 1, [unconfigured.item_id]), []);
    await store.setActiveIndexVersion(active);
    // Keep this item in the resolver after activating the first version.
    items.set(unconfigured.item_id, { live: true, secret: false, chunks: [] });

    const check = async (step: string, priorityId: string) => {
      const expected = expectedPending(items, active);
      for (const priority of [undefined, [priorityId]]) {
        const actual = await pending(store, items.size, priority);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          mismatches.push({ step, active, priority, expected, actual });
        }
      }
    };

    for (const [sequence, order] of orders(versions).entries()) {
      const input = {
        account_id: owner.id,
        source: 'synthetic',
        external_id: `embed-sequence-${sequence}`,
        media_kind: 'text',
        body_text: 'Alpha Bravo',
        body_hash: `initial-${sequence}`,
        extract_status: 'ready',
      } as const;
      const { item_id } = await store.upsertItem(input);
      const state: ItemState = { live: true, secret: false, chunks: [] };
      items.set(item_id, state);
      const step = (name: string) =>
        check(`sequence ${sequence} (${order.join(', ')}): ${name}`, item_id);
      await step('write');

      const payload = (text: string, slot: number, version: Version, embedded: boolean) => {
        const data = chunk(`${item_id}-${slot}-${version}`, text);
        return {
          ...data,
          chunk_index: slot * versions.length + versions.indexOf(version),
          start_char: slot * 6,
          end_char: slot * 6 + text.length,
          index_version: version,
          embedding: embedded ? data.embedding : null,
          embedding_dim: embedded ? data.embedding_dim : null,
        };
      };

      const body = ['Alpha', 'Bravo'];
      const bodies = body.map(
        (text, slot) =>
          new Map<Version, UpsertChunkInput>([[active, payload(text, slot, active, false)]]),
      );
      const writeChunks = async () => {
        const receipt = await store.replaceChunks({
          item_id,
          expected_body_hash: input.body_hash,
          chunks: bodies.flatMap((rows) => [...rows.values()]),
        });
        assert.equal(receipt.applied, true);
      };
      await writeChunks();
      state.chunks = body.map(() => new Set<Version>());
      await step('replace chunks');

      for (const version of order) {
        for (const slot of [0, 1]) {
          bodies[slot]!.set(version, payload(body[slot]!, slot, version, true));
          await writeChunks();
          state.chunks[slot]!.add(version);
          await step(`write ${version} vector for chunk ${slot}`);
        }
        active = version;
        await store.setActiveIndexVersion(active);
        await step('switch active version');
        active = 'fixture-b';
        await store.setActiveIndexVersion(active);
        await step('switch back');
      }

      const edit = {
        ...input,
        message_kind: 'edit',
        body_text: 'Delta Echo',
        body_hash: `edited-${sequence}`,
      } as const;
      await store.upsertItem(edit);
      state.chunks = [];
      await step('edit clears prior chunks');

      if (sequence % 2 === 0) {
        await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: item_id,
          tier: LEVEL_SECRET,
          rule_kind: 'tier',
          source_origin: 'dashboard',
        });
        state.secret = true;
        await step('make Secret while work is owed');
      }
      await store.upsertItem({
        ...edit,
        message_kind: 'message',
        status: 'deleted',
        deleted_at: 20,
      });
      state.live = false;
      await step('delete');
    }

    assert.equal(mismatches.length, 0, JSON.stringify(mismatches.slice(0, 8), null, 2));
  },
);

async function pendingSnapshot(store: Store, priorityItemId: string) {
  const options = { limit: 10, now_ms: 10_000 };
  const rows = [];
  for (const stage of ['extract', 'screen', 'judge', 'embed'] as const) {
    for (const priority_item_ids of [undefined, [priorityItemId]]) {
      const pending = await store.nextPendingWork(stage, { ...options, priority_item_ids });
      rows.push(pending.map(({ item_id }) => item_id).sort());
    }
  }
  return rows;
}

async function databaseBytes(dir: string) {
  const database = join(dir, 'olympus.db');
  const wal = await readFile(`${database}-wal`).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return { database: await readFile(database), wal };
}

storeTest(
  'nextPendingWork observes each writer version change and never writes',
  async (writer, dir) => {
    const owner = await account(writer);
    const fixture = await message(writer, owner.id, 'version visibility');
    const data = chunk('first-version-only', fixture.input.body_text!);
    assert.equal(
      (await replace(writer, fixture, { ...data, index_version: versions[0] })).applied,
      true,
    );

    const reader = await openStore(dir, { ...deps, readonly: true });
    try {
      const secondWriter = await openStore(dir, deps);
      try {
        const handles = [reader, secondWriter, writer];
        for (const handle of handles) {
          assert.deepEqual(
            await pendingSnapshot(handle, fixture.item_id),
            Array.from({ length: 8 }, () => []),
          );
        }
        for (const [version, expected] of [
          [versions[0], []],
          [versions[1], [fixture.item_id]],
          [versions[0], []],
        ] as const) {
          await writer.setActiveIndexVersion(version);
          const before = await databaseBytes(dir);
          for (const handle of handles) {
            const snapshots = await pendingSnapshot(handle, fixture.item_id);
            assert.deepEqual(snapshots, [[], [], [], [], [], [], expected, expected], version);
          }
          for (let iteration = 0; iteration < 1_000 / 8; iteration++) {
            for (const handle of handles) await pendingSnapshot(handle, fixture.item_id);
          }
          const after = await databaseBytes(dir);
          assert.ok(
            after.database.equals(before.database),
            'nextPendingWork changed database bytes',
          );
          assert.ok(
            before.wal === null ? after.wal === null : after.wal?.equals(before.wal),
            'nextPendingWork changed WAL bytes',
          );
        }
      } finally {
        await secondWriter.close();
      }
    } finally {
      await reader.close();
    }
  },
);
