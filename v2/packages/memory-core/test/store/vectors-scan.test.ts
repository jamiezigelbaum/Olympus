import { strict as assert } from 'node:assert';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
// @ts-ignore Bun built-in, with no @types/bun in this package.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, makeTempDir, test } from '../../../../testkit.ts';
import { SCRIPTED_SECRET_CANARY } from '../fixtures/secret-screen.ts';
import type { Store, UpsertChunkInput, UpsertItemInput } from '../../src/contracts/store.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { type ItemFilter, LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '../../src/types.ts';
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

function embedded(id: string, item: Message, values: Float32Array, members?: readonly Message[]) {
  return {
    ...chunk(id, item.input.body_text!, members),
    embedding: new Uint8Array(values.buffer, values.byteOffset, values.byteLength),
    embedding_dim: values.length,
  };
}

async function makeSecret(store: Store, item: Message) {
  const receipt = await store.upsertItem({
    ...item.input,
    body_text: `Synthetic promotion ${SCRIPTED_SECRET_CANARY}`,
    body_hash: `secret-${item.body_hash}`,
  });
  assert.equal(receipt.tier, LEVEL_SECRET);
}

storeTest(
  '(a) searchVectors fills the limit under each item filter and withholds content',
  async (store) => {
    await store.setActiveIndexVersion(indexVersion);
    const includedSource = 'synthetic-included';
    const excludedSource = 'synthetic-excluded';
    const included = await store.upsertAccount({
      source: includedSource,
      external_account_id: 'included',
      display_name: 'Included',
    });
    const excluded = await store.upsertAccount({
      source: excludedSource,
      external_account_id: 'excluded',
      display_name: 'Excluded',
    });
    const room = await chat(store, included.id, 'harbor room');
    const folder = await store.upsertFolder({
      account_id: included.id,
      external_id: 'harbor',
      name: 'Harbor notes',
    });
    const person = await store.upsertPerson({ display_name: 'Harbor participant' });
    const author = await store.upsertPerson({ display_name: 'Harbor author' });
    const sender = await store.upsertIdentity({
      person_id: author.id,
      kind: 'handle',
      value_norm: 'harbor-author',
      source: includedSource,
      link_reason: 'explicit_link',
    });
    const parent = await message(store, included.id, 'harbor parent', { source: includedSource });
    const matchingFields: Partial<UpsertItemInput> = {
      source: includedSource,
      conversation_id: room.id,
      folder_ids: [folder.id],
      people: [{ person_id: person.id, role: 'owner_tagged' }],
      sender_identity_id: sender.id,
      is_from_me: true,
      parent_item_id: parent.item_id,
      media_kind: 'document',
      authored_at: 300,
      saved_at: 900,
    };
    const limit = 2;
    async function addCandidates(
      prefix: string,
      accountId: string,
      fields: Partial<UpsertItemInput>,
      attachments = false,
    ) {
      for (const [label, values] of [
        ['kept-private', new Float32Array([0.75, 1])],
        ['kept-secure', new Float32Array([0.5, 1])],
        ...Array.from({ length: 3 }, (_, i) => [`secret-${i}`, vector] as const),
        ...Array.from({ length: 3 }, (_, i) => [`removed-${i}`, vector] as const),
      ] as const) {
        const id = `${prefix}-${label}`;
        const item = await message(
          store,
          accountId,
          id,
          fields,
          label === 'kept-secure' ? LEVEL_SECURE : LEVEL_PRIVATE,
        );
        if (attachments) {
          await store.upsertItem({
            source: includedSource,
            account_id: accountId,
            external_id: `attachment-${id}`,
            parent_item_id: item.item_id,
            media_kind: 'image',
          });
        }
        assert.equal((await replace(store, item, embedded(id, item, values))).applied, true);
        if (label.startsWith('secret-')) await makeSecret(store, item);
        if (label.startsWith('removed-')) {
          await store.upsertItem({ ...item.input, status: 'deleted', deleted_at: 2_000 });
        }
      }
    }

    async function addExcluded(
      accountId: string,
      prefix: string,
      fields: Partial<UpsertItemInput>,
    ) {
      for (let i = 0; i <= limit; i++) {
        const id = `${prefix}-outside-${i}`;
        const item = await message(store, accountId, id, fields);
        assert.equal((await replace(store, item, embedded(id, item, vector))).applied, true);
      }
    }

    async function check(field: string, prefix: string, filter: ItemFilter) {
      const { hits } = await store.searchVectors(low, { vector, limit, filter });
      assert.deepEqual(
        hits.map((hit) => hit.chunk_id),
        [`${prefix}-kept-private`, `${prefix}-kept-secure`],
        field,
      );
      assert.ok(hits[0]?.snippet?.includes('kept-private'), field);
      const withheld = hits[1]!;
      assert.equal(withheld.tier, LEVEL_SECURE, field);
      assert.equal(withheld.content_withheld, true, field);
      assert.equal(withheld.heading, null, field);
      assert.equal(withheld.snippet, null, field);
      assert.equal('text' in withheld, false, field);
    }

    // Check all fields independently. For the date comparisons, isolate each
    // population by account so the better-scored rows differ only on the date.
    const filters = {
      source: { source: [includedSource, 'synthetic-absent'] },
      account_id: { account_id: included.id },
      conversation_id: { conversation_id: room.id },
      conversation_query: { conversation_query: 'harbor room' },
      folder: { folder: folder.name },
      person: { person: person.id },
      author: { author: author.id },
      from_me: { from_me: true },
      parent_item_id: { parent_item_id: parent.item_id },
      has_attachment: { has_attachment: true },
      media_kind: { media_kind: ['document', 'image'] },
    } satisfies Record<
      Exclude<keyof ItemFilter, 'date_field' | 'after' | 'before' | 'top_level_only'>,
      ItemFilter
    >;
    await addCandidates('base', included.id, matchingFields, true);
    await addExcluded(excluded.id, 'base', { source: excludedSource });
    for (const [field, filter] of Object.entries(filters)) {
      await check(field, 'base', filter);
    }

    for (const [field, filter, outside] of [
      ['after', { after: 250 }, { authored_at: 100, saved_at: 900 }],
      ['before', { before: 350 }, { authored_at: 500, saved_at: 900 }],
      [
        'date_field',
        { date_field: 'saved_at', after: 850, before: 950 },
        { authored_at: 900, saved_at: 300 },
      ],
    ] as const) {
      const partition = await account(store, `date-${field}`);
      await addCandidates(field, partition.id, { authored_at: 300, saved_at: 900 });
      await addExcluded(partition.id, field, outside);
      await check(field, field, { account_id: partition.id, ...filter });
    }

    const topLevelPartition = await account(store, 'top-level-only');
    await addCandidates('top-level', topLevelPartition.id, { parent_item_id: null });
    await addExcluded(topLevelPartition.id, 'top-level', { parent_item_id: parent.item_id });
    await check('top_level_only', 'top-level', {
      account_id: topLevelPartition.id,
      top_level_only: true,
    });
  },
);

const totalVectors = 50_000;
const decoys = [
  'filtered',
  'retired-version',
  'removed',
  'secret',
  'removed-member',
  'secret-member',
] as const;
const matchingVectors = totalVectors - decoys.length;
const chunksPerItem = 24;
const matchingItems = Math.ceil(matchingVectors / chunksPerItem);
const chunkId = (tag: number) => `scale-chunk-${String(tag).padStart(5, '0')}`;

async function seedLargeStore(dir: string) {
  const store = await openStore(dir, deps);
  try {
    const owner = await account(store);
    const room = await chat(store, owner.id, 'included in scan');
    const outside = await chat(store, owner.id, 'excluded from scan');
    let readItemId = '';
    for (let first = 0; first < matchingVectors; first += chunksPerItem) {
      const key = `scale-${first}`;
      const body = `Synthetic vector batch ${first}`;
      const chunks: UpsertChunkInput[] = [];
      for (let tag = first; tag < Math.min(first + chunksPerItem, matchingVectors); tag++) {
        const values = new Float32Array([tag, 1]);
        chunks.push({
          ...chunk(chunkId(tag), body),
          embedding: new Uint8Array(values.buffer),
          embedding_dim: values.length,
          chunk_index: tag - first,
        });
      }
      const row = await store.importSettledItem({
        source: 'synthetic',
        account_id: owner.id,
        external_id: key,
        conversation_id: room.id,
        media_kind: 'text',
        body_text: body,
        body_hash: key,
        screened_hash: key,
        extract_status: 'ready',
        settled_tier: LEVEL_PRIVATE,
        settled_tier_source: 'judge',
        chunks,
      });
      assert.equal(row.chunks_replaced, true);
      if (first === 0) readItemId = row.item_id;
    }
    await store.setActiveIndexVersion(indexVersion);

    const excludeRemoved: string[] = [];
    const excludeSecret: string[] = [];
    for (const [index, kind] of decoys.entries()) {
      const row = await message(store, owner.id, kind, {
        conversation_id: kind === 'filtered' ? outside.id : room.id,
        authored_at: 1_000,
      });
      const member = kind.endsWith('-member')
        ? await message(store, owner.id, `member-${kind}`, {
            conversation_id: room.id,
            authored_at: 2_000,
          })
        : undefined;
      const tag = matchingVectors + index;
      const members = member ? [row, member] : undefined;
      const write = await replace(store, row, {
        ...embedded(chunkId(tag), row, new Float32Array([tag, 1]), members),
        index_version: kind === 'retired-version' ? 'retired-fixture-version' : indexVersion,
      });
      assert.equal(write.applied, true);
      if (kind.startsWith('removed')) excludeRemoved.push((member ?? row).item_id);
      if (kind.startsWith('secret')) excludeSecret.push((member ?? row).item_id);
    }

    // Leave actual vector rows behind these anchors and members. Public writes
    // purge them, which would let missing live/level predicates pass by accident.
    const db = await openDatabase(join(dir, 'olympus.db'), deps);
    try {
      for (const id of excludeRemoved) {
        db.prepare("UPDATE items SET status = 'deleted' WHERE id = ?").run(id);
        assert.equal(
          db.prepare('SELECT status FROM items WHERE id = ?').get(id)?.status,
          'deleted',
        );
      }
      for (const id of excludeSecret) {
        db.prepare('UPDATE items SET tier = ? WHERE id = ?').run(LEVEL_SECRET, id);
        assert.equal(db.prepare('SELECT tier FROM items WHERE id = ?').get(id)?.tier, LEVEL_SECRET);
      }
    } finally {
      db.close();
    }
    return { readItemId, filter: { conversation_id: room.id } };
  } finally {
    await store.close();
  }
}

type SqlRow = Record<string, unknown>;
interface SqlRead {
  readonly sql: string;
  readonly rowCount: number;
  readonly vectorProjection: boolean;
  readonly vectorTags: readonly number[];
}

async function openRecordedStore(dir: string, readonly = true) {
  const reads: SqlRead[] = [];
  const original = Database.prototype.prepare;
  let attached = false;
  const path = join(dir, 'olympus.db');
  // Instrument only the connection openStore actually uses. SQLite still executes every
  // statement and returns its real rows; no Store or database calls are substituted.
  Database.prototype.prepare = function (this: InstanceType<typeof Database>, sql: string) {
    if (this.filename !== path) return original.call(this, sql);
    Database.prototype.prepare = original;
    attached = true;
    this.prepare = (query: string) => {
      const stmt = original.call(this, query);
      const record = (rows: readonly SqlRow[]) => {
        const vectorTags = rows.flatMap((row) =>
          Object.values(row)
            .filter((value): value is Uint8Array => value instanceof Uint8Array)
            .map((blob) =>
              new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getFloat32(0, true),
            ),
        );
        reads.push({
          sql: String(stmt),
          rowCount: rows.length,
          vectorProjection:
            vectorTags.length > 0 ||
            stmt.columnNames.some((name: string) => /\b(?:embedding|vector)\b/i.test(name)),
          vectorTags,
        });
      };
      const all = stmt.all.bind(stmt);
      const get = stmt.get.bind(stmt);
      const iterate = stmt.iterate?.bind(stmt);
      stmt.all = (...params: unknown[]) => {
        const rows = all(...params) as SqlRow[];
        record(rows);
        return rows;
      };
      stmt.get = (...params: unknown[]) => {
        const row = get(...params) as SqlRow | undefined;
        record(row ? [row] : []);
        return row;
      };
      if (iterate) {
        stmt.iterate = function* (...params: unknown[]) {
          const seen: SqlRow[] = [];
          try {
            for (const row of iterate(...params) as IterableIterator<SqlRow>) {
              seen.push(row);
              yield row;
            }
          } finally {
            record(seen);
          }
        };
      }
      return stmt;
    };
    return this.prepare(sql);
  };

  try {
    const store = await openStore(dir, { ...deps, readonly });
    if (!attached) {
      await store.close();
      assert.fail('SQLite recorder did not attach to the openStore connection');
    }
    return { store, reads };
  } finally {
    Database.prototype.prepare = original;
  }
}

describe('50,000-vector Store', () => {
  let temp: Awaited<ReturnType<typeof makeTempDir>> | undefined;
  let fixture: Awaited<ReturnType<typeof seedLargeStore>>;
  beforeAll(async () => {
    temp = await makeTempDir('l1-vectors-scan-');
    fixture = await seedLargeStore(temp.dir);
  });
  afterAll(async () => {
    await temp?.cleanup();
  });

  test('(b) openStore reads no vector until searchVectors', async () => {
    const startup: Record<string, number[]> = {};
    const noSearchRead: string[] = [];
    for (const [handle, readonly] of [
      ['writer', false],
      ['reader', true],
    ] as const) {
      const { store, reads } = await openRecordedStore(temp!.dir, readonly);
      try {
        startup[handle] = reads
          .filter((read) => read.vectorProjection)
          .map((read) => read.rowCount);
        reads.length = 0;
        await store.searchVectors(low, { vector, limit: 3 });
        if (!reads.some((read) => read.vectorTags.length > 0)) noSearchRead.push(handle);
      } finally {
        await store.close();
      }
    }
    assert.deepEqual(startup, { writer: [], reader: [] }, 'openStore selected vector rows');
    assert.deepEqual(noSearchRead, [], 'search selected no vectors on these handles');
  });

  test('(c) searchVectors bounds every SQLite page and applies all eligibility before reading blobs', async () => {
    const { store, reads } = await openRecordedStore(temp!.dir);
    try {
      reads.length = 0;
      const result = await store.searchVectors(low, { vector, filter: fixture.filter, limit: 3 });
      const pages = reads.filter((read) => read.vectorProjection);
      const pageLimit = deps.limits.STORE_PAGE_ROWS;
      const tags = pages.flatMap((page) => page.vectorTags);
      const violations: string[] = [];
      const wholeItemReads = reads.filter(
        (read) => !read.vectorProjection && read.rowCount >= matchingItems,
      );
      if (wholeItemReads.length > 0) {
        violations.push(
          `non-vector statements returned ${wholeItemReads.map((read) => read.rowCount)} rows (${matchingItems} matching items)`,
        );
      }
      if (pages.length === 0) violations.push('search selected zero SQLite vector pages');
      for (const page of pages) {
        const limit = Number(/\bLIMIT\s+(\d+)\b/i.exec(page.sql)?.[1]);
        if (!(limit > 0 && limit <= pageLimit) || page.rowCount > pageLimit) {
          violations.push(
            `unbounded vector statement returned ${page.rowCount} rows (LIMIT ${limit})`,
          );
        }
      }
      const wrong = tags.filter(
        (tag) => !Number.isInteger(tag) || tag < 0 || tag >= matchingVectors,
      );
      if (wrong.length > 0) {
        violations.push(
          `ineligible vector rows reached JS: ${wrong.map((tag) => decoys[tag - matchingVectors] ?? tag)}`,
        );
      }
      if (tags.length !== matchingVectors || new Set(tags).size !== matchingVectors) {
        violations.push(
          `read ${tags.length} vector rows (${new Set(tags).size} distinct), expected ${matchingVectors} distinct eligible rows`,
        );
      }
      assert.deepEqual(violations, []);
      assert.deepEqual(
        result.hits.map((hit) => hit.chunk_id),
        [chunkId(matchingVectors - 1), chunkId(matchingVectors - 2), chunkId(matchingVectors - 3)],
      );
    } finally {
      await store.close();
    }
  });

  test('(d) getItem settles before an in-flight search over everything', async () => {
    const store = await openStore(temp!.dir, { ...deps, readonly: true });
    try {
      const settled: string[] = [];
      // Queue a separate turn, as an incoming request would be. A microtask yield
      // alone would let promise callbacks run while keeping the request blocked.
      const read = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
        assert.equal((await store.getItem(low, fixture.readItemId))?.id, fixture.readItemId);
        settled.push('getItem');
      });
      const search = store.searchVectors(low, { vector, limit: 3 }).then(({ hits }) => {
        assert.equal(hits.length, 3);
        settled.push('searchVectors');
      });
      await Promise.all([search, read]);
      assert.deepEqual(settled, ['getItem', 'searchVectors']);
    } finally {
      await store.close();
    }
  });
});

storeTest(
  '(e) open writer and reader see the next committed vector write, deletion, and Secret promotion',
  async (writer, dir) => {
    await writer.setActiveIndexVersion(indexVersion);
    const owner = await account(writer);
    const dropped = await message(writer, owner.id, 'delete chunk');
    const purged = await message(writer, owner.id, 'promote item');
    const reader = await openStore(dir, { ...deps, readonly: true });
    try {
      const snapshots: { writer: string[]; reader: string[] }[] = [];
      async function snapshot() {
        const hits = async (store: Store) =>
          (await store.searchVectors(high, { vector, limit: 5 })).hits.map((hit) => hit.chunk_id);
        snapshots.push({ writer: await hits(writer), reader: await hits(reader) });
      }
      await snapshot();
      assert.equal(
        (await replace(writer, dropped, embedded('dropped', dropped, vector))).applied,
        true,
      );
      assert.equal(
        (await replace(writer, purged, embedded('purged', purged, vector))).applied,
        true,
      );
      await snapshot();
      assert.equal((await replace(writer, dropped)).applied, true);
      await snapshot();
      await makeSecret(writer, purged);
      await snapshot();
      assert.deepEqual(snapshots, [
        { writer: [], reader: [] },
        { writer: ['dropped', 'purged'], reader: ['dropped', 'purged'] },
        { writer: ['purged'], reader: ['purged'] },
        { writer: [], reader: [] },
      ]);
    } finally {
      await reader.close();
    }
  },
);

function cosine(a: Float32Array, b: Float32Array) {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (const [i, x] of a.entries()) {
    const y = b[i]!;
    dot += x * y;
    aa += x * x;
    bb += y * y;
  }
  return aa && bb ? dot / (Math.sqrt(aa) * Math.sqrt(bb)) : 0;
}

storeTest(
  '(f) searchVectors agrees with an exhaustive float32 reference for seeded queries and filters',
  async (store) => {
    await store.setActiveIndexVersion(indexVersion);
    let seed = 0x197e6baf;
    const random = () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed / 2 ** 32;
    };
    const randomVector = () => Float32Array.from({ length: 11 }, () => 2 * random() - 1);
    const owner = await account(store);
    const rooms = await Promise.all(
      ['cedar', 'elm', 'yew'].map((name) => chat(store, owner.id, name)),
    );
    const repeated = randomVector();
    const rows = [];
    for (let i = 0; i < 72; i++) {
      const room = rooms[i % rooms.length]!;
      const isFromMe = random() < 0.5;
      const row = await message(store, owner.id, `reference-${i}`, {
        conversation_id: room.id,
        is_from_me: isFromMe,
      });
      const values = i % 12 === 0 ? repeated : i % 12 === 1 ? new Float32Array(11) : randomVector();
      const id = `reference-chunk-${String(72 - i).padStart(2, '0')}`;
      assert.equal((await replace(store, row, embedded(id, row, values))).applied, true);
      rows.push({ id, itemId: row.item_id, room: room.id, isFromMe, values });
    }

    for (let i = 0; i < 32; i++) {
      const query = i === 0 ? new Float32Array(11) : i === 1 ? repeated : randomVector();
      const room =
        i < 2 || random() < 0.5 ? undefined : rooms[Math.floor(random() * rooms.length)]!.id;
      const fromMe = i < 2 || random() < 0.5 ? undefined : random() < 0.5;
      const limit = i < 2 ? 9 : 1 + Math.floor(random() * 12);
      const expected = rows
        .filter((row) => room === undefined || row.room === room)
        .filter((row) => fromMe === undefined || row.isFromMe === fromMe)
        .map((row) => ({ ...row, score: cosine(query, row.values) }))
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
        .slice(0, limit);
      const { hits } = await store.searchVectors(low, {
        vector: query,
        limit,
        filter: { conversation_id: room, from_me: fromMe },
      });
      assert.deepEqual(
        hits.map((hit) => [hit.chunk_id, hit.item_id]),
        expected.map((row) => [row.id, row.itemId]),
        `query ${i} ranked IDs`,
      );
      for (const [rank, hit] of hits.entries()) {
        assert.ok(
          Math.abs(hit.score - expected[rank]!.score) < 1e-12,
          `query ${i}, rank ${rank} score`,
        );
      }
    }
  },
);

test('structure: the old vector index, startup loader, and post-commit updater are gone', async () => {
  const path = new URL('../../src/store/', import.meta.url);
  const files = (await readdir(path, { recursive: true })).filter((name) => name.endsWith('.ts'));
  const retired = /\b(ExactFloat32VectorIndex|loadFromDatabase|applyPostCommit|onVec|VectorOps)\b/g;
  const remaining = await Promise.all(
    files.map(async (file) => {
      const source = await readFile(new URL(file, path), 'utf8');
      const matches = [...new Set(source.match(retired))];
      return matches.length ? `${file}: ${matches.join(', ')}` : null;
    }),
  );
  assert.deepEqual(remaining.filter(Boolean).sort(), []);
});
