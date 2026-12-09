import { expect, test, withTempDir } from '../../../../testkit.ts';
import {
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  LEVEL_SECURE,
  type ReadScope,
  secureUnitKey,
} from '../../src/types.ts';
import type { ReadInput } from '../../src/verb-types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore } from './helpers.ts';
import { done, makeArchive, observeStore } from './observed-store.ts';

const privateScope = createPrivateReadScope('selection-reader');
const metadataScope = createMetadataReadScope(privateScope.callerId);
const secureScope = elevate();
const marker = 'bodycanary';

function elevate(secureUnits?: ReadonlySet<string>) {
  return createElevatedReadScope({
    callerId: privateScope.callerId,
    maxLevel: LEVEL_SECURE,
    reason: 'Synthetic unit grant',
    secureUnits,
  });
}

async function withSelectionFixture(
  run: (fixture: Awaited<ReturnType<typeof selectionFixture>>) => Promise<void>,
) {
  await withTempDir('olympus-read-selection-', async (dir) => {
    const { store, limits } = await openTestStore(dir, { TOOL_RESULT_VERBATIM_MAX_CHARS: 40 });
    try {
      await run(await selectionFixture(store, limits));
    } finally {
      await store.close();
    }
  });
}

async function selectionFixture(
  store: Awaited<ReturnType<typeof openTestStore>>['store'],
  limits: Awaited<ReturnType<typeof openTestStore>>['limits'],
) {
  const archive = await makeArchive(store);
  const room = await store.upsertConversation({
    account_id: archive.account.id,
    external_id: 'marker-room',
    kind: 'group',
    title: 'Quarry room',
  });
  const rows = [];
  for (const [index, tier] of [undefined, LEVEL_SECURE, undefined, LEVEL_SECURE].entries()) {
    // At 40 chars, the first two fit. The third only fits if the Secure body costs zero.
    const body = marker + '🪨'.repeat(tier ? 7 : 1);
    rows.push(
      await archive.add({
        body,
        tier,
        title: `Quarry record ${index}`,
        item: { conversation_id: room.id, media_kind: 'text' },
      }),
    );
  }
  const documentBody = marker + '🪨'.repeat(7);
  const doc = await archive.add({
    body: documentBody,
    tier: LEVEL_SECURE,
    title: 'Quarry folio',
    item: {
      chunks: [
        {
          chunk_index: 0,
          start_char: 0,
          end_char: documentBody.length,
          heading: `${marker} heading`,
          text: documentBody,
          text_hash: 'quarry-folio-chunk',
          index_version: 'fixture-v1',
        },
      ],
    },
  });
  const ids = rows.map((row) => row.id);
  const inputs = {
    filter: {
      filter: { conversation_id: room.id },
      order: 'oldest_first',
      last_n: rows.length,
    },
    conversation_id: { conversation_id: room.id, last_n: rows.length },
    item_ids: { item_ids: [...ids, doc.id] },
    span: { span: { item_id: doc.id, start_char: 1, end_char: 4, widen: 'section' } },
  } satisfies Record<string, ReadInput>;
  const units = new Map(
    [...rows.filter((row) => row.tier === LEVEL_SECURE), doc].map((row) => [
      row.id,
      row === doc
        ? { unit: secureUnitKey({ id: doc.id, conversation_id: null }), title: doc.title }
        : { unit: secureUnitKey({ id: row.id, conversation_id: room.id }), title: room.title },
    ]),
  );
  const observed = observeStore(store);
  const models = createFakeModelRouter({ enableEmbed: false });
  const verbs = createVerbs({ store: observed.store, models: models.router, limits });
  return { verbs, observed, models, inputs, units, ids, doc, limits };
}

type Fixture = Awaited<ReturnType<typeof selectionFixture>>;
type NamingField = keyof Fixture['inputs'];

function formInput(fixture: Fixture, fields: readonly NamingField[]): ReadInput {
  const { inputs } = fixture;
  return Object.assign({}, ...fields.map((field) => inputs[field]));
}

function combinations<T>(values: readonly T[]): T[][] {
  return values.reduce<T[][]>(
    (subsets, value) => [...subsets, ...subsets.map((subset) => [...subset, value])],
    [[]],
  );
}

async function expectInvalid(
  fixture: Fixture,
  invoke: () => Promise<unknown>,
  fields: readonly string[],
) {
  const failure = await invoke().then(
    () => 'resolved successfully',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  const calls = fixture.observed.calls.map(({ method }) => method);
  if (
    !/invalid|exactly one|at most one|only one|one of|too many|max|limit|specify|must provide/i.test(
      failure,
    ) ||
    fields.some((field) => !failure.includes(field)) ||
    calls.length
  ) {
    throw new Error(
      `Expected invalid input naming [${fields.join(', ')}] with zero store calls, got "${failure}"; calls: [${calls.join(', ')}]`,
    );
  }
}

for (const verb of ['read', 'answer'] as const) {
  const fields: readonly NamingField[] =
    verb === 'read'
      ? ['span', 'item_ids', 'conversation_id', 'filter']
      : ['item_ids', 'conversation_id', 'filter'];
  for (const selected of combinations(fields).filter(
    (set) => set.length > 1 || (verb === 'read' && set.length === 0),
  )) {
    test(`${verb} rejects naming by ${selected.join(' + ') || 'no field'} before the store`, async () => {
      await withSelectionFixture(async (fixture) => {
        const input = formInput(fixture, selected);
        await expectInvalid(
          fixture,
          () =>
            verb === 'read'
              ? fixture.verbs.read(privateScope, input)
              : fixture.verbs.answer(privateScope, {
                  ...input,
                  question: 'Summarize the synthetic records',
                }),
          selected,
        );
      });
    });
  }

  test(`${verb} rejects READ_MAX_ITEMS + 1 before the store`, async () => {
    await withSelectionFixture(async (fixture) => {
      const item_ids = [
        fixture.doc.id,
        ...Array.from(
          { length: fixture.limits.READ_MAX_ITEMS },
          (_, index) => `synthetic-missing-${index}`,
        ),
      ];
      await expectInvalid(
        fixture,
        () =>
          fixture.verbs[verb](privateScope, {
            question: 'Summarize the synthetic records',
            item_ids,
          }),
        ['item_ids'],
      );
    });
  });

  test(`${verb} treats an empty item_ids array as a naming form`, async () => {
    await withSelectionFixture(async (fixture) => {
      await expectInvalid(
        fixture,
        () =>
          fixture.verbs[verb](privateScope, {
            question: 'Summarize the synthetic records',
            item_ids: [],
            filter: fixture.inputs.filter.filter,
          }),
        ['item_ids', 'filter'],
      );
    });
  });
}

const forms = ['filter', 'conversation_id', 'item_ids', 'span'] as const;
type Page = ReturnType<typeof done<Awaited<ReturnType<Fixture['verbs']['read']>>>>;

function selectedRows(page: Page) {
  return [...page.items, ...(page.messages ?? [])];
}

function signature(fixture: Fixture, page: Page) {
  return {
    rows: selectedRows(page).map(({ item_id }) =>
      item_id === fixture.doc.id ? 'folio' : fixture.ids.indexOf(item_id),
    ),
    cursor: page.next_cursor ?? null,
  };
}

for (const form of forms) {
  test(`read(${form}) returns the same ordered page and cursor at every scope`, async () => {
    await withSelectionFixture(async (fixture) => {
      const input = fixture.inputs[form];
      const read = async (scope: ReadScope, page: ReadInput) =>
        done(await fixture.verbs.read(scope, page));
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = { ...input, cursor };
        const full = await read(secureScope, page);
        const expected = signature(fixture, full);
        expect(expected.rows.length).toBeGreaterThan(0);
        if (!cursor && form === 'filter') {
          expect(expected.rows).toEqual([0, 1]);
          expect(expected.cursor).toBeTruthy();
        }
        if (!cursor && form === 'conversation_id') expect(expected.rows).toHaveLength(2);
        for (const scope of [
          privateScope,
          metadataScope,
          elevate(new Set()),
          elevate(new Set([fixture.units.get(fixture.doc.id)!.unit])),
        ]) {
          expect(signature(fixture, await read(scope, page))).toEqual(expected);
        }
        cursor = full.next_cursor;
        if (!cursor) break;
        expect(seen.has(cursor)).toBe(false);
        seen.add(cursor);
      } while (cursor);
    });
  });

  test(`read(${form}) refuses non-metadata probes before any store call`, async () => {
    await withSelectionFixture(async ({ verbs, inputs, observed }) => {
      const failures = [];
      for (const [label, scope] of [
        ['Private', privateScope],
        ['Secure', secureScope],
      ] as const) {
        observed.calls.length = 0;
        const failure = await verbs.read(scope, inputs[form], { probe: true }).then(
          () => 'resolved successfully',
          (error: unknown) => String(error),
        );
        const methods = observed.calls.map(({ method }) => method);
        if (!/metadata/i.test(failure) || methods.length) {
          failures.push(`${label}: ${failure}; calls: [${methods.join(', ')}]`);
        }
      }
      expect(failures).toEqual([]);
    });
  });

  test(`read(${form}) probe returns only the selected Secure units and metadata`, async () => {
    await withSelectionFixture(async ({ verbs, observed, inputs, models, units, ids }) => {
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = { ...inputs[form], cursor };
        const full = done(await verbs.read(secureScope, page));
        const expected = [
          ...new Map(
            selectedRows(full).flatMap(({ item_id, secure }) => {
              const ref = units.get(item_id);
              expect(secure).toBe(ref !== undefined);
              return ref ? [[ref.unit, ref] as const] : [];
            }),
          ).values(),
        ];
        observed.calls.length = 0;
        observed.reads.length = 0;
        const probe = done(await verbs.read(metadataScope, page, { probe: true }));
        expect(observed.calls.length).toBeGreaterThan(0);
        expect(JSON.stringify(probe)).not.toContain(marker);
        const violations = [
          ...observed.calls
            .filter(({ args }) => args[0] !== metadataScope)
            .map(({ method }) => `${method} used a different scope`),
          ...observed.reads
            .filter(({ result }) =>
              JSON.stringify(result, (_, value) =>
                value instanceof Map ? [...value] : value,
              )?.includes(marker),
            )
            .map(({ method }) => `${method} returned a text marker`),
        ];
        expect({
          violations,
          units: probe.secure_units ?? [],
          omitted: probe.omitted_secure_count,
          items: probe.items,
          messages: probe.messages,
        }).toEqual({
          violations: [],
          units: expected,
          omitted: selectedRows(full).filter((row) => row.secure).length,
          items: [],
          messages: undefined,
        });
        const granted = done(
          await verbs.read(elevate(new Set(expected.map(({ unit }) => unit))), page),
        );
        expect(selectedRows(granted).map((row) => row.item_id)).toEqual(
          selectedRows(full).map((row) => row.item_id),
        );
        cursor = full.next_cursor;
        if (cursor) {
          expect(seen.has(cursor)).toBe(false);
          seen.add(cursor);
        }
      } while (cursor);
      if (form === 'span') {
        observed.calls.length = 0;
        observed.reads.length = 0;
        const probe = done(
          await verbs.read(
            metadataScope,
            {
              span: { ...inputs.span.span, item_id: ids[0]! },
            },
            { probe: true },
          ),
        );
        expect(probe.secure_units ?? []).toEqual([]);
        expect(observed.calls.length).toBeGreaterThan(0);
        expect(observed.calls.every(({ args }) => args[0] === metadataScope)).toBe(true);
        expect(JSON.stringify(observed.reads)).not.toContain(marker);
      }
      expect(models.getCalls()).toHaveLength(0);
    });
  });
}

test('read withholds text length from explicit-id and span payloads', async () => {
  await withSelectionFixture(async ({ verbs, inputs, doc }) => {
    for (const input of [{ item_ids: [doc.id] }, inputs.span]) {
      const result = done(await verbs.read(privateScope, input));
      expect(
        result.items.map(({ item_id, text, total_chars }) => ({ item_id, text, total_chars })),
      ).toEqual([{ item_id: doc.id, text: null, total_chars: 0 }]);
    }
  });
});
