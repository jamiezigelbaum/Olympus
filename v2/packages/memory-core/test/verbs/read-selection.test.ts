import { isDeepStrictEqual } from 'node:util';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import type { ReadInput, SearchInput } from '../../src/verb-types.ts';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  secureUnitKey,
} from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore } from './helpers.ts';
import { done, makeArchive, observeStore } from './observed-store.ts';

const scope = createPrivateReadScope('selection-reader');

for (const verb of ['read', 'search', 'answer'] as const) {
  test(`${verb}: explicit ids narrow scope and filter before returning items or sending evidence`, async () => {
    await withTempDir('olympus-explicit-selection-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const archive = await makeArchive(store);
        const rows = [];
        for (const [mediaKind, tier, requested] of [
          ['document', undefined, true],
          ['document', undefined, false],
          ['text', undefined, true],
          ['document', LEVEL_SECURE, true],
          ['document', LEVEL_SECRET, true],
        ] as const) {
          const row = await archive.add({
            body: `basalt sample ${rows.length}`,
            tier,
            item: { media_kind: mediaKind },
          });
          rows.push({ ...row, requested, mediaKind });
        }
        const item_ids = rows.filter((row) => row.requested).map((row) => row.id);
        const secure = rows.find((row) => row.tier === LEVEL_SECURE)!;
        // A unit-restricted Secure scope distinguishes withheld metadata from readable evidence.
        const unitScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'selection-restricted',
          reason: 'Synthetic unit restriction',
          secureUnits: new Set<string>(),
        });
        const observed = observeStore(store);
        for (const caller of [scope, unitScope]) {
          const rerankInputs: { id: string; text: string }[] = [];
          const fake = createFakeModelRouter({
            enableEmbed: false,
            enableRerank: true,
            rerankScorer(_query, doc) {
              rerankInputs.push(doc);
              return 1;
            },
          });
          const verbs = createVerbs({ store: observed.store, models: fake.router, limits });
          const filter = { media_kind: 'document' as const };
          const expected = rows
            .filter(
              (row) => row.requested && row.mediaKind === 'document' && row.tier !== LEVEL_SECRET,
            )
            .map((row) => row.id)
            .sort();
          const readable = expected.filter((id) => id !== secure.id);
          if (verb === 'read') {
            const result = done(await verbs.read(caller, { filter, item_ids }));
            const returned = [...result.items, ...(result.messages ?? [])];
            expect(returned.map((row) => row.item_id).sort()).toEqual(expected);
            expect(returned.find((row) => row.item_id === secure.id)?.text).toBeNull();
          } else if (verb === 'search') {
            // SearchInput has no item_ids yet. Exercise the requested wire shape without mutating it.
            const input: SearchInput & Pick<ReadInput, 'item_ids'> = {
              query: 'basalt',
              filter,
              item_ids,
            };
            const result = done(await verbs.search(caller, input));
            expect(result.hits.map((hit) => hit.item_id).sort()).toEqual(expected);
            expect(result.hits.find((hit) => hit.item_id === secure.id)?.snippet).toBeNull();
            expect(result.total_matching).toBe(expected.length);
          } else {
            const result = done(
              await verbs.answer(caller, { question: 'basalt', filter, item_ids }),
            );
            expect(
              fake
                .getLastAnswerChunks()
                .map((row) => row.item_id)
                .sort(),
            ).toEqual(readable);
            expect(result.citations.map((row) => row.item_id).sort()).toEqual(readable);
            expect(result.coverage.items_considered).toBe(expected.length);
          }
          for (const doc of rerankInputs) {
            expect(expected).toContain(doc.id);
            expect(doc.text).not.toContain(secure.body!);
          }
        }
      } finally {
        await store.close();
      }
    });
  });
}

test('probe returns exactly the Secure units and titles on the corresponding read page at every budget', async () => {
  await withTempDir('olympus-probe-pages-', async (dir) => {
    const { store, limits } = await openTestStore(dir);
    try {
      const archive = await makeArchive(store);
      const conversations = await Promise.all(
        ['Harbor room', 'Hill room'].map((title, index) =>
          store.upsertConversation({
            account_id: archive.account.id,
            external_id: `room-${index}`,
            kind: 'group',
            title,
          }),
        ),
      );
      const fixtures = new Map<string, { unit: string; title: string | null }>();
      const rows = [];
      for (const [index, length] of [2, 5, 3, 8, 1, 6, 4, 9].entries()) {
        const tier = [undefined, LEVEL_SECURE, LEVEL_SECURE, LEVEL_SECRET][index % 4];
        const chat = index < 3 ? conversations[0] : index === 5 ? conversations[1] : undefined;
        const row = await archive.add({
          body: 'é'.repeat(length),
          title: `Folio ${index}`,
          tier,
          item: { conversation_id: chat?.id },
        });
        rows.push(row);
        fixtures.set(row.id, {
          unit: secureUnitKey({ id: row.id, conversation_id: chat?.id ?? null }),
          title: chat?.title ?? row.title ?? null,
        });
      }
      const observed = observeStore(store);
      const models = createFakeModelRouter({ enableEmbed: false });
      const inputs: ReadInput[] = [
        { filter: { account_id: archive.account.id }, order: 'oldest_first', last_n: 8 },
        { filter: { account_id: archive.account.id }, order: 'newest_first', last_n: 3 },
        { conversation_id: conversations[0]!.id, last_n: 3 },
        { item_ids: rows.map((row) => row.id) },
      ];
      const beyondTotal = rows.reduce((sum, row) => sum + (row.body?.length ?? 0), 0) + 1;
      const mismatches: string[] = [];
      for (let budget = 1; budget <= beyondTotal; budget += 1) {
        for (const [index, input] of inputs.entries()) {
          const verbs = createVerbs({
            store: observed.store,
            models: models.router,
            limits: { ...limits, TOOL_RESULT_VERBATIM_MAX_CHARS: budget },
          });
          let cursor: string | undefined;
          const seen = new Set<string>();
          do {
            const page = cursor ? { ...input, cursor } : input;
            const read = done(await verbs.read(scope, page));
            const probe = done(await verbs.read(scope, page, { probe: true }));
            const selected = [...(read.messages ?? []), ...read.items];
            // A page is homogeneous except when its first item is represented by a truncation link.
            const secure = selected.filter((row) => row.secure);
            const expected = [
              ...new Map(
                secure.map((row) => {
                  const ref = fixtures.get(row.item_id)!;
                  return [ref.unit, ref];
                }),
              ).values(),
            ];
            const actual = probe.secure_units;
            if (
              !isDeepStrictEqual(actual ?? [], expected) ||
              probe.omitted_secure_count !== secure.length ||
              probe.items.length ||
              probe.messages !== undefined
            ) {
              mismatches.push(
                `input ${index}, budget ${budget}, page ${seen.size + 1}: expected titles ${JSON.stringify(expected.map((ref) => ref.title))}, got ${JSON.stringify(actual?.map((ref) => ref.title))}; Secure rows ${secure.length} vs ${probe.omitted_secure_count}`,
              );
            }
            cursor = read.next_cursor;
            if (cursor) {
              expect(seen.has(cursor)).toBe(false);
              seen.add(cursor);
            }
          } while (cursor);
        }
      }
      expect(mismatches.slice(0, 5)).toEqual([]);
      expect(models.getCalls()).toHaveLength(0);
    } finally {
      await store.close();
    }
  });
});

test('probe transfers no raw item body, item title or chunk text across the store boundary', async () => {
  await withTempDir('olympus-probe-projection-', async (dir) => {
    const { store, limits } = await openTestStore(dir);
    try {
      const archive = await makeArchive(store);
      const room = await store.upsertConversation({
        account_id: archive.account.id,
        external_id: 'proj',
        kind: 'group',
        title: 'Projection room',
      });
      const privateRow = await archive.add({
        title: 'probe-title-marker',
        body: 'probe-body-and-chunk-marker',
        item: { conversation_id: room.id },
      });
      const secureRow = await archive.add({
        title: 'probe-secure-title-marker',
        body: 'probe-secure-body-marker',
        tier: LEVEL_SECURE,
        item: { conversation_id: room.id },
      });
      const observed = observeStore(store);
      const models = createFakeModelRouter();
      const verbs = createVerbs({ store: observed.store, models: models.router, limits });
      const inputs: ReadInput[] = [
        { item_ids: [privateRow.id, secureRow.id] },
        { filter: { conversation_id: room.id } },
        { conversation_id: room.id },
        { span: { item_id: privateRow.id, start_char: 0, end_char: 1, widen: 'section' } },
      ];
      const transfers = [];
      for (const [index, input] of inputs.entries()) {
        observed.reads.length = 0;
        done(await verbs.read(scope, input, { probe: true }));
        for (const { method, result } of observed.reads) {
          const data = JSON.stringify(result, (_, value) =>
            value instanceof Map ? [...value] : value,
          );
          for (const row of [privateRow, secureRow]) {
            for (const [field, marker] of [
              ['body/chunk', row.body],
              ['item title', row.title],
            ] as const) {
              if (marker && data?.includes(marker))
                transfers.push(`input ${index}: ${method} returned ${field}`);
            }
          }
        }
      }
      expect(transfers).toEqual([]);
      expect(models.getCalls()).toHaveLength(0);
    } finally {
      await store.close();
    }
  });
});
