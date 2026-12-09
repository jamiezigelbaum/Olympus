import { expect, test, withTempDir } from '../../../../testkit.ts';
import { ModelCallError, type ModelCallErrorKind } from '../../src/contracts/model-provider.ts';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import type { Limits } from '../../src/limits.ts';
import { createFakeModelRouter, openTestStore } from './helpers.ts';
import { collections, done, makeArchive, observeStore } from './observed-store.ts';

const privateScope = createPrivateReadScope('selection-private');
const secureScope = createElevatedReadScope({
  maxLevel: LEVEL_SECURE,
  callerId: 'selection-secure',
  reason: 'Synthetic selection tests',
});

async function withArchive<T>(
  run: (fixture: Awaited<ReturnType<typeof openTestStore>>) => Promise<T>,
  overrides?: Partial<Limits>,
) {
  return withTempDir('olympus-verb-selection-', async (dir) => {
    const fixture = await openTestStore(dir, overrides);
    try {
      return await run(fixture);
    } finally {
      await fixture.store.close();
    }
  });
}

test('(a) all verb selections honor generated filter combinations at both scopes', async () => {
  await withArchive(async ({ store, limits }) => {
    const archive = await makeArchive(store);
    const room = await store.upsertConversation({
      account_id: archive.account.id,
      external_id: 'field-room',
      kind: 'group',
      title: 'Field room',
    });
    const data = [];
    for (let n = 0; n < 18; n += 1) {
      const fromMe = n % 2 === 0;
      const mediaKind = n % 3 === 0 ? 'text' : 'document';
      const word = n % 4 < 2 ? 'basalt' : 'quartz';
      const row = await archive.add({
        body: word,
        tier: n % 7 === 0 ? LEVEL_SECRET : n % 4 === 1 ? LEVEL_SECURE : undefined,
        item: { is_from_me: fromMe, media_kind: mediaKind, conversation_id: room.id },
      });
      data.push({ ...row, fromMe, mediaKind, word });
    }
    const observed = observeStore(store);
    const models = createFakeModelRouter({ enableEmbed: false });
    const verbs = createVerbs({ store: observed.store, models: models.router, limits });
    for (const scope of [privateScope, secureScope]) {
      for (const [fromMe, word] of [
        [true, 'basalt'],
        [false, 'quartz'],
      ] as const) {
        const after = data[1]!.date;
        const filter = {
          conversation_id: room.id,
          from_me: fromMe,
          media_kind: 'document' as const,
          after,
        };
        const matching = data.filter(
          (row) =>
            row.tier !== LEVEL_SECRET &&
            row.fromMe === fromMe &&
            row.mediaKind === 'document' &&
            row.date >= after,
        );
        const textMatches = matching.filter((row) => row.word === word).map((row) => row.id);
        const list = done(await verbs.list(scope, filter));
        const read = done(await verbs.read(scope, { filter }));
        const search = done(await verbs.search(scope, { filter, query: word }));
        const answer = done(await verbs.answer(scope, { filter, question: word }));
        expect(list.items?.map((row) => row.item_id).sort()).toEqual(
          matching.map((row) => row.id).sort(),
        );
        expect(read.messages?.map((row) => row.item_id).sort()).toEqual(
          matching.map((row) => row.id).sort(),
        );
        expect(search.hits.map((hit) => hit.item_id).sort()).toEqual(textMatches.sort());
        const readable = matching.filter((row) => row.word === word && row.tier <= scope.maxLevel);
        expect([...new Set(models.getLastAnswerChunks().map((row) => row.item_id))].sort()).toEqual(
          readable.map((row) => row.id).sort(),
        );
        expect(
          answer.citations.every((citation) => readable.some((row) => row.id === citation.item_id)),
        ).toBe(true);
      }
    }
  });
});

test('(a) search applies all query words and the filter to title matches at both scopes', async () => {
  await withArchive(async ({ store, limits }) => {
    const archive = await makeArchive(store);
    const match = await archive.add({ title: 'Café basalt folio', tier: LEVEL_SECURE });
    await archive.add({ title: 'Basalt folio' });
    await archive.add({ title: 'Cafe basalt folio', item: { media_kind: 'text' } });
    await archive.add({ title: 'Cafe basalt folio', body: 'sample', tier: LEVEL_SECRET });
    const observed = observeStore(store);
    const models = createFakeModelRouter({ enableEmbed: false });
    const verbs = createVerbs({ store: observed.store, models: models.router, limits });
    for (const scope of [privateScope, secureScope]) {
      const result = done(
        await verbs.search(scope, { query: 'cafe basalt', filter: { media_kind: 'document' } }),
      );
      expect(result.hits.map((hit) => hit.item_id)).toEqual([match.id]);
    }
  });
});

test('(b) search total and all four facets count distinct word and title matches beyond the pool', async () => {
  await withArchive(
    async ({ store, limits }) => {
      const archive = await makeArchive(store);
      const folder = await store.upsertFolder({
        account_id: archive.account.id,
        grouping_kind: 'folder',
        external_id: 'rocks',
        name: 'Rocks',
      });
      const person = await store.upsertPerson({ display_name: 'Sam Reed' });
      const item = {
        folder_ids: [folder.id],
        people: [{ person_id: person.id, role: 'recipient' as const }],
      };
      const fixtures = [];
      for (let n = 0; n < 8; n += 1) {
        fixtures.push(
          await archive.add({
            title: n % 2 === 0 ? 'Basalt folio' : 'Sample folio',
            body: n < 6 ? 'Basalt sample' : 'Quartz sample',
            tier: n === 5 ? LEVEL_SECRET : n % 3 === 0 ? LEVEL_SECURE : undefined,
            item,
          }),
        );
      }
      const count = fixtures.filter(
        (row) =>
          row.tier !== LEVEL_SECRET &&
          [row.body, row.title].some((text) => text?.toLowerCase().includes('basalt')),
      ).length;
      const observed = observeStore(store);
      const models = createFakeModelRouter({ enableEmbed: false });
      const verbs = createVerbs({ store: observed.store, models: models.router, limits });
      for (const scope of [privateScope, secureScope]) {
        const result = done(await verbs.search(scope, { query: 'basalt', limit: 1 }));
        expect({ total: result.total_matching, ...result.facets }).toEqual({
          total: count,
          by_source: [{ key: archive.account.source, label: archive.account.source, count }],
          by_year: [{ key: '2025', label: '2025', count }],
          by_person: [{ key: person.id, label: 'Sam Reed', count }],
          by_folder: [{ key: folder.id, label: 'Rocks', count }],
        });
      }
      expect(observed.reads.filter((read) => read.method === 'countSearchMatches')).toHaveLength(2);
    },
    { SEARCH_FTS_CANDIDATES: 2 },
  );
});

test('(c) search row traffic is bounded as filter-only rows grow from N to 10N', async () => {
  await withArchive(
    async ({ store, limits }) => {
      const archive = await makeArchive(store);
      await archive.add({ title: 'Basalt folio' });
      await archive.add({ body: 'Basalt field note' });
      const observed = observeStore(store);
      const models = createFakeModelRouter({ enableEmbed: false });
      const verbs = createVerbs({ store: observed.store, models: models.router, limits });
      const capByMethod = new Map([
        ['searchFts', limits.SEARCH_FTS_CANDIDATES],
        ['searchTitles', limits.SEARCH_FTS_CANDIDATES],
        ['searchVectors', limits.SEARCH_VECTOR_CANDIDATES],
        ['countSearchMatches', limits.LIST_MAX_LIMIT],
        ['getItems', limits.SEARCH_FTS_CANDIDATES * 2 + limits.SEARCH_VECTOR_CANDIDATES],
        ['getItem', 1],
        ['getReplyEdges', limits.SEARCH_MAX_LIMIT],
        ['getItemAttachments', limits.SEARCH_MAX_LIMIT],
      ]);
      const n = 15;
      async function measure() {
        observed.reads.length = 0;
        const filter = { media_kind: 'document' } as const;
        const result = done(await verbs.search(privateScope, { query: 'basalt', filter }));
        for (const method of ['searchFts', 'searchTitles', 'countSearchMatches'] as const) {
          const call = observed.reads.find((read) => read.method === method);
          if (!call) throw new Error(`Search did not use ${method}`);
          const query = call.query as { query: string; filter: typeof filter };
          expect({ query: query.query, filter: query.filter }).toEqual({ query: 'basalt', filter });
        }
        expect(result.hits).toHaveLength(2);
        let totalRows = 0;
        for (const read of observed.reads) {
          const cap = capByMethod.get(read.method) ?? 0;
          for (const [, rows] of collections(read.result)) {
            if (rows > cap) throw new Error(`${read.method} returned ${rows} rows, limit ${cap}`);
          }
          totalRows += read.rows;
        }
        return totalRows;
      }
      for (let i = 0; i < n; i += 1) await archive.add({ body: 'Unrelated quartz' });
      const before = await measure();
      expect(before).toBeGreaterThan(0);
      for (let i = n; i < 10 * n; i += 1) await archive.add({ body: 'Unrelated quartz' });
      expect(await measure()).toBe(before);
    },
    { SEARCH_FTS_CANDIDATES: 4 },
  );
});

for (const arm of ['text', 'name'] as const) {
  test(`(d) search pages every ${arm} match below the pool and signals a full pool`, async () => {
    await withArchive(
      async ({ store, limits }) => {
        const archive = await makeArchive(store);
        const addMatch = () =>
          archive.add(arm === 'text' ? { body: 'Basalt note' } : { title: 'Basalt folio' });
        const ids = [(await addMatch()).id, (await addMatch()).id];
        const observed = observeStore(store);
        const models = createFakeModelRouter({ enableEmbed: false });
        const verbs = createVerbs({ store: observed.store, models: models.router, limits });
        const seen = [];
        let cursor: string | undefined;
        do {
          const page = done(
            await verbs.search(privateScope, { query: 'basalt', limit: 1, cursor }),
          );
          expect(page.pool_capped).toBe(false);
          expect(page.hits).toHaveLength(1);
          seen.push(page.hits[0]!.item_id);
          expect(seen.length).toBeLessThanOrEqual(ids.length);
          cursor = page.next_cursor;
        } while (cursor);
        expect(seen.sort()).toEqual(ids.sort());
        await addMatch();
        const full = done(await verbs.search(privateScope, { query: 'basalt' }));
        expect(full.pool_capped).toBe(true);
      },
      { SEARCH_FTS_CANDIDATES: 3 },
    );
  });
}

test('(d) a full meaning pool alone does not set pool_capped or inflate word counts', async () => {
  await withArchive(
    async ({ store, limits }) => {
      const archive = await makeArchive(store);
      await archive.activateVectors();
      await archive.add({ body: 'Basalt note', vector: true });
      await archive.add({ body: 'Quartz note', vector: true });
      const observed = observeStore(store);
      const models = createFakeModelRouter();
      const verbs = createVerbs({ store: observed.store, models: models.router, limits });
      const result = done(await verbs.search(privateScope, { query: 'basalt' }));
      expect(observed.reads.find((read) => read.method === 'searchVectors')?.rows).toBe(2);
      expect(result.pool_capped).toBe(false);
      expect(result.total_matching).toBe(1);
    },
    { SEARCH_FTS_CANDIDATES: 4, SEARCH_VECTOR_CANDIDATES: 2 },
  );
});

for (const job of ['embed', 'rerank'] as const) {
  for (const verb of ['search', 'answer'] as const) {
    test(`(f) ${verb} reports unavailable ${job}, keeps word matches, and propagates other failures`, async () => {
      await withArchive(async ({ store, limits }) => {
        const archive = await makeArchive(store);
        const ids = [
          (await archive.add({ body: 'Basalt note one' })).id,
          (await archive.add({ body: 'Basalt note two' })).id,
        ];
        const observed = observeStore(store);
        const fake = createFakeModelRouter({ enableRerank: true });
        let kind: ModelCallErrorKind = 'provider_error';
        const verbs = createVerbs({
          store: observed.store,
          limits,
          models: {
            ...fake.router,
            async run(selected, input, options) {
              if (selected === job)
                throw new ModelCallError(`Synthetic ${job} ${kind}`, {
                  kind,
                  provider: 'local',
                  model_short_name: 'fake-model',
                  retryable: false,
                });
              return fake.router.run(selected, input, options);
            },
          },
        });
        const call = () =>
          verb === 'search'
            ? verbs.search(privateScope, { query: 'basalt' })
            : verbs.answer(privateScope, { question: 'basalt' });
        await expect(call()).rejects.toThrow(`Synthetic ${job} provider_error`);
        kind = 'unavailable';
        const result = done(await call());
        const rows = 'hits' in result ? result.hits : result.citations;
        expect([...new Set(rows.map((row) => row.item_id))].sort()).toEqual(ids.sort());
        const degraded = 'hits' in result ? result.degraded : result.coverage.degraded;
        expect(degraded).toEqual([job === 'embed' ? 'meaning_unavailable' : 'rerank_unavailable']);
      });
    });
  }
}
