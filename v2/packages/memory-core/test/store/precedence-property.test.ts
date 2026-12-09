import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import type { UpsertItemInput, UpsertOwnerRuleInput } from '../../src/contracts/store.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE, type Level } from '../../src/types.ts';
import { account, chat, deps, message, storeTest } from './stepback-fixtures.ts';

type RuleKind = 'account' | 'item' | 'folder' | 'conversation';
type Placement = Pick<UpsertItemInput, 'parent_item_id' | 'conversation_id' | 'folder_ids'>;
type Node = {
  name: string;
  id: string;
  input: UpsertItemInput;
  placement: Placement;
  judged: Level;
};

function firstRule(start: string, parents: Map<string, string>, rules: Map<string, Level>) {
  for (let id: string | undefined = start; id !== undefined; id = parents.get(id)) {
    const level = rules.get(id);
    if (level !== undefined) return [level];
  }
  return [];
}

for (let batch = 0; batch < 4; batch++) {
  storeTest(
    `seed batch ${batch}: stored levels agree with the resolver after every move and rule`,
    async (store, dir) => {
      const db = await openDatabase(join(dir, 'olympus.db'), { ...deps, readonly: true });
      const mismatches: object[] = [];
      let state = 0x4c315230 + batch;
      const random = (bound: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor((state / 0x1_0000_0000) * bound);
      };
      try {
        for (let run = 0; run < 16; run++) {
          const owner = await account(store, `account-${run}`);
          const rooms = [
            (await chat(store, owner.id, 'ordinary')).id,
            (await chat(store, owner.id, 'ruled')).id,
          ] as const;
          const makeFolder = async (name: string, parent_folder_id?: string) =>
            (
              await store.upsertFolder({
                account_id: owner.id,
                external_id: name,
                name,
                parent_folder_id,
              })
            ).id;
          const root = await makeFolder('root');
          const branch = await makeFolder('branch', root);
          const leaf = await makeFolder('leaf', branch);
          const sibling = await makeFolder('sibling', root);
          const folderParents = new Map([
            [branch, root],
            [leaf, branch],
            [sibling, root],
          ]);
          const rules: Record<RuleKind, Map<string, Level>> = {
            account: new Map(),
            item: new Map(),
            folder: new Map(),
            conversation: new Map(),
          };
          const items = new Map<string, Node>();
          const lineage = (item: Node): Node[] => {
            const parent = item.placement.parent_item_id;
            return parent ? [item, ...lineage(items.get(parent)!)] : [item];
          };
          const resolve = (item: Node) => {
            const [current, ...ancestors] = lineage(item);
            const chain = [current!, ...ancestors];
            const groups =
              chain.find(({ placement }) => placement.folder_ids?.length)?.placement.folder_ids ??
              [];
            const room = chain.find(({ placement }) => placement.conversation_id != null)?.placement
              .conversation_id;
            const groupRules = groups.flatMap((id) => firstRule(id, folderParents, rules.folder));
            const roomRule = room ? rules.conversation.get(room) : undefined;
            if (roomRule !== undefined) groupRules.push(roomRule);
            const base =
              rules.item.get(item.id) ??
              (groupRules.length
                ? Math.max(...groupRules)
                : (rules.account.get(owner.id) ?? item.judged));
            return Math.max(
              base,
              ...ancestors.map(({ id }) => rules.item.get(id) ?? LEVEL_PRIVATE),
            );
          };
          const check = (step: string) => {
            const rows = db
              .prepare("SELECT id, tier FROM items WHERE account_id = ? AND status = 'live'")
              .all<{ id: string; tier: number }>(1_000, owner.id);
            assert.equal(rows.length, items.size, step);
            for (const { id, tier } of rows) {
              const item = items.get(id);
              assert.ok(item, `Unexpected live item ${id}`);
              const expected = resolve(item);
              if (tier !== expected) {
                mismatches.push({
                  run,
                  step,
                  item: item.name,
                  expected,
                  actual: tier,
                });
              }
            }
          };
          const add = async (name: string, placement: Placement, judged = LEVEL_PRIVATE) => {
            const added = await message(store, owner.id, name, placement, judged);
            const item = { name, id: added.item_id, input: added.input, placement, judged };
            items.set(item.id, item);
            check(`add ${name}`);
            return item;
          };
          const move = async (item: Node, placement: Placement, step: string) => {
            await store.upsertItem({ ...item.input, ...placement });
            item.placement = placement;
            check(step);
          };
          const setRule = async (kind: RuleKind, id: string, tier: Level) => {
            const input: UpsertOwnerRuleInput = {
              target_kind: kind,
              target_id: id,
              rule_kind: 'tier',
              source_origin: 'dashboard',
              tier,
            };
            const result = await store.upsertOwnerRule(input);
            rules[kind].set(id, tier);
            check(`set ${kind} rule at level ${tier}`);
            return result.rule.id;
          };

          const parent = await add('parent', { conversation_id: rooms[0], folder_ids: [leaf] });
          const alternate = await add('alternate', {
            conversation_id: rooms[0],
            folder_ids: [sibling],
          });
          const child = await add('child', {
            parent_item_id: parent.id,
            conversation_id: random(2) ? rooms[0] : null,
            folder_ids: random(2) ? [leaf, sibling] : [],
          });
          const grandchild = await add('grandchild', {
            parent_item_id: child.id,
            conversation_id: rooms[0],
            folder_ids: [leaf],
          });
          await add('great-grandchild', { parent_item_id: grandchild.id });
          const follower = await add('follower', { parent_item_id: parent.id });

          const alternateRule = await setRule('item', alternate.id, LEVEL_SECURE);
          await move(child, { ...child.placement, parent_item_id: alternate.id }, 'reparent child');
          await move(child, { ...child.placement, parent_item_id: parent.id }, 'move child back');
          await store.deleteOwnerRule(alternateRule);
          rules.item.delete(alternate.id);
          check('remove ancestor rule');
          await setRule('folder', sibling, LEVEL_SECURE);
          await move(parent, { ...parent.placement, folder_ids: [sibling] }, 'move parent folder');
          await move(parent, { ...parent.placement, folder_ids: [leaf] }, 'restore parent folder');
          await setRule('conversation', rooms[1]!, LEVEL_SECURE);
          await move(
            parent,
            { ...parent.placement, conversation_id: rooms[1] },
            'move parent chat',
          );
          await move(
            parent,
            { ...parent.placement, conversation_id: rooms[0] },
            'restore parent chat',
          );
          const choose = <T>(values: readonly T[]) => values[random(values.length)]!;
          const tier = () => choose([LEVEL_PRIVATE, LEVEL_SECURE]);
          const candidates = [
            ['item', choose([child, grandchild, follower]).id],
            ['account', owner.id],
            ['folder', choose([root, branch, leaf, sibling])],
            ['conversation', choose(rooms)],
          ] as const;
          for (const [kind, id] of candidates) {
            await setRule(kind, id, tier());
          }
        }
        assert.equal(mismatches.length, 0, JSON.stringify(mismatches.slice(0, 3)));
      } finally {
        db.close();
      }
    },
  );
}
