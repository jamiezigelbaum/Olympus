import { expect, test } from '../../../../../testkit.ts';
import {
  createPrivateReadScope,
  type Level,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Store,
} from '../../../../memory-core/src/index.ts';
import type { ManageOperation } from '../../../src/engine/api-types.ts';
import { readFixtureRules, done, owner, required, withGate } from './fixture.ts';

function setRule(itemId: string, level: Level): ManageOperation {
  return {
    action: 'privacy',
    op: 'set_rule',
    target_kind: 'item',
    target_id: itemId,
    level,
  };
}

function pauseAtStoreWait(store: Store, position: number) {
  const reached = Promise.withResolvers<boolean>();
  const resume = Promise.withResolvers<void>();
  let waits = 0;
  async function pause() {
    waits += 1;
    if (waits !== position) return;
    reached.resolve(true);
    await resume.promise;
  }
  // Wrap a copy because the real Store object is frozen. Every operation still uses that Store.
  const observed = new Proxy(
    { ...store },
    {
      get(target, key, receiver) {
        const method = Reflect.get(target, key, receiver);
        if (typeof method !== 'function') return method;
        return async (...args: unknown[]) => {
          await pause();
          const result = await Reflect.apply(method, store, args);
          await pause();
          return result;
        };
      },
    },
  );
  return { observed, reached, resume };
}

test('must-hold: interleaved rule changes cannot lower an item without a tap', async () => {
  const failures: string[] = [];
  await withGate({}, async ({ store, makeGate, put, judge }) => {
    const caller = owner();
    const scope = createPrivateReadScope('rule test observer');
    for (const operation of ['set rule', 'remove rule', 'undo rule'] as const) {
      for (const level of [LEVEL_SECURE, LEVEL_SECRET]) {
        for (const otherLevel of [LEVEL_SECURE, LEVEL_SECRET]) {
          let position = 1;
          let reached = true;
          while (reached) {
            const label = `${operation}/${level}/${otherLevel}/wait ${position}`;
            const item = await put(label, 'Stored orchard notes');
            await judge(item, LEVEL_PRIVATE);
            const observe = async () => {
              const row = await store.getItem(scope, item.item_id);
              const rules = await readFixtureRules(store, {
                target_kind: 'item',
                target_id: item.item_id,
                rule_kind: 'tier',
              });
              return {
                item: row?.tier ?? LEVEL_SECRET,
                rule: rules[0]?.tier ?? LEVEL_PRIVATE + 1,
              };
            };
            const compare = (
              before: Awaited<ReturnType<typeof observe>>,
              after: Awaited<ReturnType<typeof observe>>,
              actor: string,
            ) => {
              if (after.item < before.item) failures.push(`${label}: ${actor} lowered the item`);
              if (after.rule < before.rule) failures.push(`${label}: ${actor} lowered the rule`);
            };
            expect((await observe()).item).toBe(LEVEL_PRIVATE);
            let change = setRule(item.item_id, level);
            if (operation !== 'set rule') {
              const seed = await store.applyOwnerRuleChange(
                {
                  kind: 'set_rule',
                  rule: {
                    target_kind: 'item',
                    target_id: item.item_id,
                    rule_kind: 'tier',
                    tier: level,
                    source_origin: 'dashboard',
                  },
                },
                { tap: 'given', actor: 'owner_dashboard', op: 'fixture', nowMs: 1 },
              );
              if (seed.status !== 'applied') throw new Error('Expected the fixture rule to apply');
              change =
                operation === 'remove rule'
                  ? { action: 'privacy', op: 'remove_rule', rule_id: required(seed.rule).id }
                  : { action: 'undo', change_id: seed.change_id };
              expect(await observe()).toEqual({ item: level, rule: level });
            }

            const initial = await observe();
            const pause = pauseAtStoreWait(store, position);
            const left = makeGate(pause.observed);
            const right = makeGate();
            const first = left.manage(caller, change);
            const firstSettled = first.finally(() => pause.reached.resolve(false));
            try {
              reached = await pause.reached.promise;
              if (reached) {
                const beforeRight = await observe();
                compare(initial, beforeRight, 'first');
                done(await right.manage(caller, setRule(item.item_id, otherLevel)));
                const afterRight = await observe();
                compare(beforeRight, afterRight, 'second');
                pause.resume.resolve();
                done(await firstSettled);
                compare(afterRight, await observe(), 'first after second completed');
              } else {
                done(await firstSettled);
                compare(initial, await observe(), 'first');
              }
            } finally {
              pause.resume.resolve();
              await firstSettled;
            }
            position += 1;
          }
        }
      }
    }
  });
  expect(failures).toEqual([]);
});
