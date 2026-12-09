import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type { Store, UpsertOwnerRuleInput } from '../src/contracts/store.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../src/types.ts';
import type { StoreCoreHelpers } from './store.ts';

type RuleFilter = Parameters<Store['listOwnerRules']>[0];

async function walkRuleIds(
  store: Store,
  filter: RuleFilter,
  limit: number,
  rowBound: number,
  cursor?: string,
): Promise<string[]> {
  const ids: string[] = [];
  for (;;) {
    const page = await store.listOwnerRules(filter, { limit, ...(cursor ? { cursor } : {}) });
    expect(page.rules.length).toBeLessThanOrEqual(limit);
    ids.push(...page.rules.map((rule) => rule.id));
    expect(ids.length).toBeLessThanOrEqual(rowBound);
    if (page.next_cursor === null) return ids;
    expect(typeof page.next_cursor).toBe('string');
    expect(page.next_cursor.length).toBeGreaterThan(0);
    expect(page.rules.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(rowBound);
    cursor = page.next_cursor;
  }
}

async function addFolderRule(store: Store, accountId: string, index: number) {
  const folder = await store.upsertFolder({
    account_id: accountId,
    external_id: `folder-${index}`,
    grouping_kind: 'folder',
    name: `Synthetic folder ${index}`,
  });
  const input: UpsertOwnerRuleInput = {
    target_kind: 'folder',
    target_id: folder.id,
    rule_kind: 'tier',
    tier: LEVEL_SECURE,
    source_origin: 'dashboard',
  };
  const { rule } = await store.upsertOwnerRule(input);
  return { id: rule.id, input };
}

export function registerStoreA41Conformance({
  makeStore,
  makeOptions,
  seedAccount,
}: StoreCoreHelpers): void {
  for (const count of [0, 1, 4, 7]) {
    test(`A41: owner rule walks match the filter in a fixed order (${count} fixture groups)`, async () => {
      await withTempDir('olympus-store-a41-walk-', async (dir) => {
        const options = makeOptions();
        const limits = Object.freeze({ ...options.limits, STORE_PAGE_ROWS: 4 });
        const store = await makeStore(dir, { ...options, limits });
        try {
          const accountId = await seedAccount(store);
          const person = await store.upsertPerson({ display_name: 'Synthetic person' });
          const seeded: Array<{ id: string; input: UpsertOwnerRuleInput }> = [];
          for (let index = 0; index < count; index += 1) {
            seeded.push(await addFolderRule(store, accountId, index));
            const item = await store.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              external_id: `item-${index}`,
              media_kind: 'text',
              saved_at: index + 1,
              extract_status: 'pending',
            });
            const inputs: UpsertOwnerRuleInput[] = [
              {
                target_kind: 'item',
                target_id: item.item_id,
                rule_kind: 'tier',
                tier: LEVEL_SECURE,
                source_origin: 'dashboard',
              },
              {
                target_kind: 'item',
                target_id: item.item_id,
                rule_kind: 'person_about',
                value_json: JSON.stringify({ person_id: person.id }),
                source_origin: 'dashboard',
              },
            ];
            for (const input of inputs) {
              const { rule } = await store.upsertOwnerRule(input);
              seeded.push({ id: rule.id, input });
            }
          }

          const targetId = seeded.find(({ input }) => input.target_kind === 'item')?.input
            .target_id;
          const filters: RuleFilter[] = [
            null,
            { target_kind: 'folder' },
            { rule_kind: 'person_about' },
            { target_id: 'absent-target' },
          ];
          if (targetId !== undefined) {
            filters.push(
              { target_id: targetId },
              { target_kind: 'item', target_id: targetId, rule_kind: 'tier' },
              { target_kind: 'folder', target_id: targetId, rule_kind: 'tier' },
            );
          }
          for (const filter of filters) {
            const expected = seeded
              .filter(
                ({ input }) =>
                  (filter?.target_kind === undefined || input.target_kind === filter.target_kind) &&
                  (filter?.target_id === undefined || input.target_id === filter.target_id) &&
                  (filter?.rule_kind === undefined || input.rule_kind === filter.rule_kind),
              )
              .map(({ id }) => id)
              .sort();
            const first = await walkRuleIds(store, filter, 1, expected.length);
            expect([...first].sort()).toEqual(expected);
            for (let size = 1; size <= limits.STORE_PAGE_ROWS; size += 1) {
              expect(await walkRuleIds(store, filter, size, expected.length)).toEqual(first);
            }
          }
        } finally {
          await store.close();
        }
      });
    });
  }

  test('A41: a rule written between pages is seen at most once', async () => {
    await withTempDir('olympus-store-a41-write-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const initialCount = 4;
        const originalIds: string[] = [];
        for (let index = 0; index < initialCount; index += 1) {
          const rule = await addFolderRule(store, accountId, index);
          originalIds.push(rule.id);
        }
        const first = await store.listOwnerRules(null, { limit: 1 });
        expect(first.rules).toHaveLength(1);
        if (!first.next_cursor) fail('Expected another page before the write');
        const seen = first.rules[0];
        if (seen === undefined) fail('Expected a rule on the first page');
        await store.upsertOwnerRule({
          id: seen.id,
          target_kind: seen.target_kind,
          target_id: seen.target_id,
          rule_kind: seen.rule_kind,
          tier: LEVEL_PRIVATE,
          source_origin: 'dashboard',
        });
        await addFolderRule(store, accountId, initialCount);
        const rest = await walkRuleIds(store, null, 1, initialCount, first.next_cursor);
        const ids = [seen.id, ...rest];
        expect(new Set(ids).size).toBe(ids.length);
        for (const id of originalIds) {
          expect(ids).toContain(id);
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A41: owner rule pages refuse a limit above STORE_PAGE_ROWS with RangeError', async () => {
    await withTempDir('olympus-store-a41-limit-', async (dir) => {
      const options = makeOptions();
      const limits = Object.freeze({ ...options.limits, STORE_PAGE_ROWS: 2 });
      const store = await makeStore(dir, { ...options, limits });
      try {
        try {
          await store.listOwnerRules(null, { limit: limits.STORE_PAGE_ROWS + 1 });
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          return;
        }
        fail('Expected a RangeError above STORE_PAGE_ROWS');
      } finally {
        await store.close();
      }
    });
  });
}
