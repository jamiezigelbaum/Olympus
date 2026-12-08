// Fix 1: the child's own governing level and all raising ancestor item rules apply.
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { test, withTempDir } from '../../../../testkit.ts';
import type { Store, UpsertItemInput, UpsertOwnerRuleInput } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_PRIVATE, LEVEL_RESERVED_LOCAL, LEVEL_SECURE } from '../../src/types.ts';
import { deps, low } from './stepback-fixtures.ts';

const casesPerSeed = 64;
for (let batch = 0; batch < 4; batch++) {
  test(`seed batch ${batch}: bulk raises and fresh writes respect ancestor rules`, async () => {
    await withTempDir('l1-precedence-', async (dir) => {
      const bulk = await openStore(join(dir, 'bulk'), deps);
      const fresh = await openStore(join(dir, 'fresh'), deps);
      try {
        const seed = 0x4c315230 + batch;
        let state = seed;
        const random = (bound: number) => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          return Math.floor((state / 0x1_0000_0000) * bound);
        };
        const tiers = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_RESERVED_LOCAL] as const;
        const mismatches: object[] = [];
        for (let index = 0; index < casesPerSeed; index++) {
          const accountId = `account-${index}`;
          const root = `root-${index}`;
          const branch = `branch-${index}`;
          const leaf = `leaf-${index}`;
          const sibling = `sibling-${index}`;
          const rule = (
            target_kind: UpsertOwnerRuleInput['target_kind'],
            target_id: string,
            tier: (typeof tiers)[number],
          ): UpsertOwnerRuleInput => ({
            target_kind,
            target_id,
            tier,
            rule_kind: 'tier',
            source_origin: 'dashboard',
          });
          const setup = async (store: Store) => {
            await store.upsertAccount({
              id: accountId,
              source: 'synthetic',
              external_account_id: accountId,
              display_name: accountId,
            });
            const folders = [
              [root, null],
              [branch, root],
              [leaf, branch],
              [sibling, root],
            ] as const;
            for (const [id, parent_folder_id] of folders) {
              await store.upsertFolder({
                id,
                account_id: accountId,
                external_id: id,
                name: id,
                parent_folder_id,
              });
            }
          };
          await setup(bulk);
          await setup(fresh);

          const target = [accountId, root, branch][random(3)]!;
          const kind = target === accountId ? 'account' : 'folder';
          const raise = rule(kind, target, tiers[1 + random(2)]!);
          const initialRules = [
            rule('account', accountId, tiers[random(3)]!),
            rule('folder', root, tiers[random(3)]!),
            rule('folder', branch, tiers[random(3)]!),
            rule('folder', leaf, tiers[random(3)]!),
            rule('folder', sibling, tiers[random(3)]!),
          ].filter((entry) => entry.target_id !== target && random(2) === 1);
          for (const entry of initialRules) {
            await bulk.upsertOwnerRule(entry);
          }

          const memberships = [[leaf], [branch], [sibling, leaf], [root, branch], []];
          const parentIndexes = [null, 0, random(2), null, 3];
          const inputs: UpsertItemInput[] = [];
          const existing = [];
          for (const [n, folders] of memberships.entries()) {
            const parentIndex = parentIndexes[n];
            const input: UpsertItemInput = {
              account_id: accountId,
              source: 'synthetic',
              external_id: `item-${n}`,
              media_kind: 'text',
              body_text: `Synthetic payload ${n}`,
              body_hash: `hash-${n}`,
              extract_status: 'ready',
              folder_ids: folders,
              parent_item_id: parentIndex == null ? null : existing[parentIndex]!.item_id,
            };
            inputs.push(input);
            existing.push(await bulk.upsertItem(input));
          }

          // Every case exercises conflicting item rules. The last two items also exercise
          // inherited raises with no explicit rule on the child.
          const itemTiers = Array.from({ length: 4 }, () => tiers[random(3)]!);
          for (const [n, tier] of itemTiers.entries()) {
            const itemRule = rule('item', existing[n]!.item_id, tier);
            initialRules.push(itemRule);
            await bulk.upsertOwnerRule(itemRule);
          }
          await bulk.upsertOwnerRule(raise);

          // Account, folder and item IDs are stable across the two stores.
          for (const entry of [...initialRules, raise]) {
            await fresh.upsertOwnerRule(entry);
          }
          for (const [n, input] of inputs.entries()) {
            const newlyWritten = await fresh.upsertItem(input);
            assert.equal(newlyWritten.item_id, existing[n]!.item_id);
            const actual = (await bulk.getItem(low, existing[n]!.item_id))?.tier;

            // For explicit item rules, the oracle starts at the child's own rule, then
            // takes the maximum of the item rules along its generated ancestor chain.
            let expected: number | undefined = itemTiers[n];
            if (expected !== undefined) {
              for (let p = parentIndexes[n]; p != null; p = parentIndexes[p]) {
                expected = Math.max(expected, itemTiers[p]!);
              }
            }
            if (actual !== newlyWritten.tier || (expected !== undefined && actual !== expected)) {
              mismatches.push({
                case: index,
                item: input.external_id,
                parentIndexes,
                itemTiers,
                initialRules,
                raise,
                expected,
                bulk: actual,
                fresh: newlyWritten.tier,
              });
            }
          }
        }
        const first = JSON.stringify(mismatches[0]);
        const details = `seed 0x${seed.toString(16)}: first mismatch ${first}`;
        assert.equal(mismatches.length, 0, details);
      } finally {
        await fresh.close();
        await bulk.close();
      }
    });
  });
}
