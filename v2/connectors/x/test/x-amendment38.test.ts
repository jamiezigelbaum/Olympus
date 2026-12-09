import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ConnectorHttpResponse,
  DEFAULT_LIMITS,
  type NormalizedBatch,
  type NormalizedFolderMembers,
  type NormalizedItem,
} from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE, PLANTED_FACTS, X_FOLDERS } from '../../../proving-ground/archive/world.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createXConnector, X_COST_MICROUSD_BY_CALL } from '../src/index.ts';

type Archive = {
  bookmarks: string[];
  folders: Record<string, string[]>;
};
type Cursor = NonNullable<NormalizedBatch['cursor']>;
type Fault = 'payload error' | 'HTTP 400' | 'kill';
const part = 'bookmarks';
const owner = PEOPLE[0]!;
const primary = X_FOLDERS[0]!.id;
const secondary = X_FOLDERS[1]!.id;
const retired = X_FOLDERS[2]!.id;
const bookmarksPath = `/2/users/${owner.id}/bookmarks`;
const foldersPath = `${bookmarksPath}/folders`;
const pageSize = 3;
const killed = new Error('test worker killed between membership pages');
const daily = DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS;
const start = Date.UTC(2026, 0, 10);

function ok(body: unknown): ConnectorHttpResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText: JSON.stringify(body) };
}

function page<T>(rows: readonly T[], size: number, token: string | null) {
  const offset = token === null ? 0 : Number(token);
  const end = offset + size;
  return {
    data: rows.slice(offset, end),
    meta: end < rows.length ? { next_token: String(end).padStart(6, '0') } : {},
  };
}

function model() {
  const dates = new Map<string, number>();
  const folders = new Map<string, Map<string, string>>();
  const knownIds = new Set<string>();
  const writeItem = ({ external_id, saved_at, saved_at_estimated }: NormalizedItem) => {
    if (saved_at !== undefined && (!dates.has(external_id) || saved_at_estimated !== true)) {
      dates.set(external_id, saved_at);
    }
    knownIds.add(external_id);
  };
  const applyMembers = (entry: NormalizedFolderMembers) => {
    expect(entry.part).toBe(part);
    expect(entry.item_external_ids.length).toBeLessThanOrEqual(DEFAULT_LIMITS.PUSH_BATCH_MAX_ITEMS);
    const stamps = folders.get(entry.folder_external_id);
    if (!stamps) throw new Error(`Unknown folder ${entry.folder_external_id}`);
    for (const id of entry.item_external_ids) {
      if (knownIds.has(id)) stamps.set(id, entry.listing);
    }
    if (entry.last) {
      for (const [id, listing] of stamps) {
        if (listing !== entry.listing) stamps.delete(id);
      }
    }
  };
  return {
    dates,
    knownIds,
    members: (folder: string) => [...(folders.get(folder)?.keys() ?? [])].sort(),
    apply(batch: NormalizedBatch) {
      for (const folder of batch.folders ?? []) {
        if (!folders.has(folder.external_id)) folders.set(folder.external_id, new Map());
      }
      batch.items.forEach(writeItem);
      batch.folder_members?.forEach(applyMembers);
    },
  };
}

function scriptedSync(
  archive: Archive,
  options: {
    size?: number;
    at?: number;
    cursor?: Cursor;
    knownIds?: ReadonlySet<string>;
    fault?: Fault;
    onBatch?: (batch: NormalizedBatch) => void;
  } = {},
) {
  const size = options.size ?? pageSize;
  const connector = createXConnector({ pageSize: size });
  const memberPages: { folder: string; ids: string[]; last: boolean }[] = [];
  const post = (id: string) => ({ id, text: PLANTED_FACTS.xFresh1MinFact, author_id: owner.id });
  const run = createScriptedConnectorContext('x', {
    partId: part,
    http: connector.descriptor.http,
    initialCursor: options.cursor,
    knownExternalIds: options.knownIds,
    httpHandler(req) {
      const { pathname, searchParams } = new URL(req.url);
      const token = searchParams.get('pagination_token');
      if (pathname === '/2/users/me') return ok({ data: { id: owner.id, name: owner.name } });
      if (pathname === bookmarksPath) {
        const reply = page(archive.bookmarks, size, token);
        return ok({ ...reply, data: reply.data.map(post) });
      }
      if (pathname === foldersPath) {
        const folders = Object.keys(archive.folders).map((id) => ({ id, name: id }));
        return ok(page(folders, size, token));
      }
      if (pathname.startsWith(`${foldersPath}/`)) {
        const folder = pathname.slice(foldersPath.length + 1);
        if (folder === primary && token !== null) {
          if (options.fault === 'kill') throw killed;
          if (options.fault === 'payload error') {
            return ok({ data: [], errors: [{ title: 'Fixture membership page failed' }] });
          }
          if (options.fault === 'HTTP 400') {
            return { outcome: 'item_bad', status: 400, message: 'Fixture membership page failed' };
          }
        }
        // A removed folder is authoritative in the catalog. If queried by ID, X cannot find it.
        const members = archive.folders[folder];
        if (!members) return { outcome: 'item_bad', status: 404, message: 'Folder not found' };
        const reply = page(members, size, token);
        memberPages.push({ folder, ids: reply.data, last: reply.meta.next_token === undefined });
        return ok({ ...reply, data: reply.data.map((id) => ({ id })) });
      }
      // Let the pre-amendment connector finish its lookups so assertions see its output.
      if (pathname === '/2/tweets')
        return ok({ data: searchParams.get('ids')!.split(',').map(post) });
      throw new Error(`Unexpected fixture request ${req.url}`);
    },
  });
  return {
    ...run,
    memberPages,
    sync: () =>
      connector.sync({
        ...run.ctx,
        nowMs: () => options.at ?? start,
        async emit(batch) {
          const result = await run.ctx.emit(batch);
          options.onBatch?.(batch);
          return result;
        },
      }),
  };
}

function generatedBookmarks(seed: number, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${seed}${String(i).padStart(8, '0')}`);
}

async function withArchive<T>(fixture: Archive, fn: (archive: Archive) => Promise<T>): Promise<T> {
  return withTempDir('olympus-x-a38-', async (dir) => {
    const path = join(dir, 'x-bookmarks.json');
    await writeFile(path, JSON.stringify(fixture));
    return fn(JSON.parse(await readFile(path, 'utf8')) as Archive);
  });
}

function assertPageEntries(run: ReturnType<typeof scriptedSync>) {
  const entries = run.emittedBatches.flatMap((batch) => batch.folder_members ?? []);
  for (const folder of new Set(run.memberPages.map((response) => response.folder))) {
    const listing = entries.filter((entry) => entry.folder_external_id === folder);
    expect(
      listing.map((entry) => ({ ids: [...entry.item_external_ids].sort(), last: entry.last })),
    ).toEqual(
      run.memberPages
        .filter((response) => response.folder === folder)
        .map(({ ids, last }) => ({ ids: [...ids].sort(), last })),
    );
    expect(new Set(listing.map((entry) => entry.listing)).size).toBe(1);
  }
}

async function complete(run: ReturnType<typeof scriptedSync>) {
  expect((await run.sync()).outcome).toBe('ok');
  expect(run.emittedBatches.at(-1)?.done).toBe(true);
  return run.ctx.getCursor();
}

test('A38: generated joins, leaves, empty and removed folders reconcile through membership pages', async () => {
  for (const seed of [41, 52, 63]) {
    const ids = generatedBookmarks(seed, 12 + (seed % 5));
    const store = model();
    const seedRun = scriptedSync({ bookmarks: ids, folders: {} }, { onBatch: store.apply });
    let cursor = await complete(seedRun);
    const listingByFolder = new Map<string, string>();
    const snapshots: Archive['folders'][] = [
      { [primary]: ids.slice(0, 7), [secondary]: ids.slice(7, 9), [retired]: ids.slice(9) },
      { [primary]: ids.slice(2, 9), [secondary]: [], [retired]: ids.slice(10) },
      { [primary]: ids.filter((_, i) => (i + seed) % 2 === 0), [secondary]: ids.slice(0, 4) },
    ];
    for (const [index, folders] of snapshots.entries()) {
      const newest = generatedBookmarks(seed + 100, index + 1);
      await withArchive({ bookmarks: [...newest, ...ids], folders }, async (archive) => {
        const knownIds = new Set(store.knownIds);
        const dates = new Map(store.dates);
        const run = scriptedSync(archive, {
          at: start + (index + 1) * daily,
          cursor,
          knownIds,
          onBatch: store.apply,
        });
        cursor = await complete(run);
        assertPageEntries(run);
        const entries = run.emittedBatches.flatMap((batch) => batch.folder_members ?? []);
        for (const entry of entries.filter((entry) => entry.last)) {
          expect(listingByFolder.get(entry.folder_external_id)).not.toBe(entry.listing);
          listingByFolder.set(entry.folder_external_id, entry.listing);
        }
        for (const folder of [primary, secondary, retired]) {
          expect(store.members(folder)).toEqual([...(archive.folders[folder] ?? [])].sort());
        }
        expect(
          run.emittedBatches
            .flatMap((batch) => batch.items)
            .filter((item) => knownIds.has(item.external_id)),
        ).toEqual([]);
        expect(run.httpCalls.some((req) => new URL(req.url).pathname === '/2/tweets')).toBe(false);
        for (const [id, date] of dates) expect(store.dates.get(id)).toBe(date);
      });
    }
  }
});

async function beforeInterruptedPass(archive: Archive) {
  const store = model();
  let cursor = await complete(scriptedSync({ ...archive, folders: {} }, { onBatch: store.apply }));
  const oldMembers = archive.bookmarks.slice(pageSize + 1);
  cursor = await complete(
    scriptedSync(
      { ...archive, folders: { [primary]: oldMembers } },
      {
        cursor,
        at: start + daily,
        knownIds: store.knownIds,
        onBatch: store.apply,
      },
    ),
  );
  return { store, cursor, oldMembers };
}

for (const [seed, name, fault] of [
  [71, 'N1: HTTP 200 with errors keeps membership after a successful page', 'payload error'],
  [72, 'B9: HTTP 400 keeps membership after a successful page', 'HTTP 400'],
] as const) {
  const bookmarks = generatedBookmarks(seed, 10);
  test(`A38 ${name}`, () =>
    withArchive({ bookmarks, folders: { [primary]: bookmarks.slice(0, 7) } }, async (archive) => {
      const { store, cursor, oldMembers } = await beforeInterruptedPass(archive);
      const run = scriptedSync(archive, {
        cursor,
        at: start + 2 * daily,
        knownIds: store.knownIds,
        onBatch: store.apply,
        fault,
      });
      const result = await run.sync();
      expect(result.outcome).toBe('item_bad');
      expect(result.message).toMatch('Fixture membership page failed');
      expect(run.emittedBatches.some((batch) => batch.done)).toBe(false);
      assertPageEntries(run);
      expect(store.members(primary)).toEqual(
        [...oldMembers, ...archive.folders[primary]!.slice(0, pageSize)].sort(),
      );
    }));
}

test('A38: a kill between membership pages keeps existing members and resumes to convergence', async () => {
  for (const seed of [81, 92, 103]) {
    const bookmarks = generatedBookmarks(seed, 10 + (seed % 4));
    await withArchive(
      { bookmarks, folders: { [primary]: bookmarks.slice(0, 7) } },
      async (archive) => {
        const { store, cursor, oldMembers } = await beforeInterruptedPass(archive);
        const at = start + 2 * daily;
        const run = scriptedSync(archive, {
          cursor,
          at,
          knownIds: store.knownIds,
          onBatch: store.apply,
          fault: 'kill',
        });
        await expect(run.sync()).rejects.toThrow(killed.message);
        expect(run.emittedBatches.some((batch) => batch.done)).toBe(false);
        assertPageEntries(run);
        expect(store.members(primary)).toEqual(
          [...oldMembers, ...archive.folders[primary]!.slice(0, pageSize)].sort(),
        );
        expect(run.committedCursors.length).toBeGreaterThan(0);
        const checkpoint = run.committedCursors.at(-1)!;
        // A replacement worker gets only the committed JSON cursor and the stored rows.
        const resumed = scriptedSync(archive, {
          cursor: JSON.parse(JSON.stringify(checkpoint)) as Cursor,
          at,
          knownIds: store.knownIds,
          onBatch: store.apply,
        });
        await complete(resumed);
        expect(store.members(primary)).toEqual([...archive.folders[primary]!].sort());
      },
    );
  }
});

test('A38 N2/B8: a known bookmark joins with no item write and keeps its older save date', async () => {
  const bookmarks = generatedBookmarks(111, 12);
  const newest = bookmarks[0]!;
  const older = bookmarks.at(-1)!;
  const store = model();
  await complete(scriptedSync({ bookmarks, folders: {} }, { onBatch: store.apply }));
  const originalDates = new Map(store.dates);
  expect(originalDates.get(older)!).toBeLessThan(originalDates.get(newest)!);
  // Recreate the connector without a cursor that could know the items' saved dates.
  await withArchive({ bookmarks, folders: { [primary]: [older] } }, async (archive) => {
    const run = scriptedSync(archive, {
      at: start + daily,
      knownIds: store.knownIds,
      onBatch: store.apply,
    });
    await complete(run);
    expect(run.emittedBatches.reduce((count, batch) => count + batch.items.length, 0)).toBe(0);
    expect(store.members(primary)).toEqual([older]);
    expect(store.dates).toEqual(originalDates);
    expect(store.dates.get(older)!).toBeLessThan(store.dates.get(newest)!);
  });
});

test('A38 N2/B8: X marks every emitted save date as estimated', async () => {
  const bookmarks = generatedBookmarks(121, 10);
  await withArchive({ bookmarks, folders: {} }, async (archive) => {
    const run = scriptedSync(archive);
    await complete(run);
    const items = run.emittedBatches.flatMap((batch) => batch.items);
    expect(items.map((item) => item.external_id)).toEqual(bookmarks);
    for (const item of items) {
      expect(Number.isFinite(item.saved_at)).toBe(true);
      expect(item.saved_at_estimated).toBe(true);
    }
  });
});

async function cursorBytes(count: number, baseline?: { first: number; final: number }) {
  const bookmarks = generatedBookmarks(131, count);
  return withArchive({ bookmarks, folders: { [primary]: bookmarks } }, async (archive) => {
    const emittedIds = new Set<string>();
    let memberCount = 0;
    let first: number | undefined;
    let final: number | undefined;
    const run = scriptedSync(archive, {
      size: 50,
      onBatch(batch) {
        for (const item of batch.items) emittedIds.add(item.external_id);
        for (const entry of batch.folder_members ?? [])
          memberCount += entry.item_external_ids.length;
        if (batch.cursor && (first === undefined || batch.done)) {
          const bytes = Buffer.byteLength(JSON.stringify(batch.cursor));
          if (batch.done) {
            final = bytes;
            if (baseline) expect(final).toBeLessThanOrEqual(baseline.final);
          } else {
            first = bytes;
            if (baseline) expect(first).toBeLessThanOrEqual(baseline.first);
          }
        }
        // The script records all commits by default. Keep only the current checkpoint here.
        run.committedCursors.splice(0, run.committedCursors.length - 1);
        run.emittedBatches.splice(0, run.emittedBatches.length - 1);
      },
    });
    await complete(run);
    expect(emittedIds.size).toBe(count);
    expect(run.memberPages.reduce((n, response) => n + response.ids.length, 0)).toBe(count);
    if (first === undefined || final === undefined) {
      throw new Error('Expected both an in-progress cursor and a completed cursor');
    }
    return { first, final, memberCount };
  });
}

test('A38 rule 8: cursor bytes stay bounded from 100 to 100,000 bookmarks and memberships', async () => {
  const small = await cursorBytes(100);
  const large = await cursorBytes(100_000, small);
  expect(small.memberCount).toBe(100);
  expect(large.memberCount).toBe(100_000);
});

test('A38 conductor fix: folder membership requests declare their page size and maximum cost', async () => {
  const bookmarks = generatedBookmarks(141, 7);
  await withArchive({ bookmarks, folders: { [primary]: bookmarks } }, async (archive) => {
    const run = scriptedSync(archive);
    await complete(run);
    const requests = run.httpCalls.filter(
      (req) => new URL(req.url).pathname === `${foldersPath}/${primary}`,
    );
    expect(requests).toHaveLength(Math.ceil(bookmarks.length / pageSize));
    for (const req of requests) {
      expect({
        max_results: new URL(req.url).searchParams.get('max_results'),
        max_cost_microusd: req.spend?.max_cost_microusd,
      }).toEqual({
        max_results: String(pageSize),
        max_cost_microusd: pageSize * X_COST_MICROUSD_BY_CALL.owned_read,
      });
    }
  });
});
