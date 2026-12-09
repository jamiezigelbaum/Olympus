// Fix 4: a rule and its change row are written and undone atomically.
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
// @ts-ignore Bun built-in, with no @types/bun in this package.
import { Database } from 'bun:sqlite';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../../src/types.ts';
import { account, high, message, storeTest } from './stepback-fixtures.ts';

const change = { actor: 'owner_dashboard', op: 'upsert_owner_rule' } as const;

function rule(id: string) {
  return {
    target_kind: 'item',
    target_id: id,
    rule_kind: 'tier',
    source_origin: 'dashboard',
  } as const;
}

storeTest('a rule and one change row are committed, restored and marked', async (store) => {
  const owner = await account(store);
  const item = await message(store, owner.id, 'undo-rule');
  const input = rule(item.item_id);
  const before = await store.upsertOwnerRule({ ...input, tier: LEVEL_PRIVATE });
  assert.deepEqual(await store.listChanges(), []);
  const after = await store.upsertOwnerRule({ ...input, tier: LEVEL_SECURE, change });
  assert.equal(after.rule.id, before.rule.id);
  assert.equal((await store.getItem(high, item.item_id))?.tier, LEVEL_SECURE);
  assert.equal((await store.listOwnerRules(null, { limit: 10 })).rules[0]?.tier, LEVEL_SECURE);

  const changes = await store.listChanges();
  assert.equal(changes.length, 1);
  const saved = changes[0]!;
  assert.equal(after.change_id, saved.id);
  assert.equal(saved.actor, change.actor);
  assert.equal(saved.op, change.op);
  assert.equal(saved.undone_at, null);

  const now = saved.created_at + 1;
  assert.equal((await store.undoOwnerRuleChange(saved.id, now)).undone, true);
  const { rules: restored } = await store.listOwnerRules(null, { limit: 10 });
  assert.deepEqual(
    restored.map(({ id, tier }) => ({ id, tier })),
    [{ id: before.rule.id, tier: LEVEL_PRIVATE }],
  );
  assert.equal((await store.getItem(high, item.item_id))?.tier, LEVEL_PRIVATE);
  assert.equal((await store.getChange(saved.id))?.undone_at, now);
  assert.equal((await store.undoOwnerRuleChange(saved.id, now + 1)).undone, false);
  assert.equal((await store.getChange(saved.id))?.undone_at, now);
  assert.equal((await store.listChanges()).length, 1);
});

storeTest('a failed change insert rolls back the rule and its effect', async (store, dir) => {
  const owner = await account(store);
  const item = await message(store, owner.id, 'rollback-rule');
  const db = new Database(join(dir, 'olympus.db'));
  try {
    db.exec(`
      CREATE TRIGGER reject_fixture_change BEFORE INSERT ON changes
      BEGIN
        SELECT RAISE(ABORT, 'fixture change insert failed');
      END
    `);
  } finally {
    db.close();
  }
  await assert.rejects(
    () =>
      store.upsertOwnerRule({
        ...rule(item.item_id),
        tier: LEVEL_SECURE,
        change,
      }),
    /fixture change insert failed/,
  );
  assert.deepEqual((await store.listOwnerRules(null, { limit: 10 })).rules, []);
  assert.deepEqual(await store.listChanges(), []);
  assert.equal((await store.getItem(high, item.item_id))?.tier, LEVEL_PRIVATE);
});
