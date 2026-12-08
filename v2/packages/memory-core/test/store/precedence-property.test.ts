// Holds L1 fix 1 §1.3 and §1b.5: bulk raises resolve the same rule precedence as a fresh item write.
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import type { Store, UpsertItemInput, UpsertOwnerRuleInput } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_PRIVATE, LEVEL_RESERVED_LOCAL, LEVEL_SECURE, createPrivateReadScope } from '../../src/types.ts';

test('256 seeded rule sets give bulk-raised and freshly written items the same tier', async () => {
  await withTempDir('l1-precedence-', async (dir) => {
    const options = { secretScreen: createScriptedSecretScreen() };
    const bulk = await openStore(join(dir, 'bulk'), options);
    const fresh = await openStore(join(dir, 'fresh'), options);
    try {
      const seed = 0x4c315230;
      let state = seed;
      const random = (bound: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 0x1_0000_0000 * bound);
      };
      const tiers = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_RESERVED_LOCAL] as const;
      const scope = createPrivateReadScope('rule-property');
      const mismatches: object[] = [];
      for (let index = 0; index < 256; index++) {
        const accountId = `account-${index}`;
        const root = `root-${index}`;
        const branch = `branch-${index}`;
        const leaf = `leaf-${index}`;
        const sibling = `sibling-${index}`;
        const rule = (target_kind: UpsertOwnerRuleInput['target_kind'], target_id: string, tier: typeof tiers[number]): UpsertOwnerRuleInput =>
          ({ target_kind, target_id, tier, rule_kind: 'tier', source_origin: 'dashboard' });
        const setup = async (store: Store) => {
          await store.upsertAccount({ id: accountId, source: 'synthetic', external_account_id: accountId, display_name: accountId });
          for (const [id, parent_folder_id] of [[root, null], [branch, root], [leaf, branch], [sibling, root]] as const) {
            await store.upsertFolder({ id, account_id: accountId, external_id: id, name: id, parent_folder_id });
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
        for (const entry of initialRules) await bulk.upsertOwnerRule(entry);

        const memberships = [[leaf], [branch], [sibling, leaf], [root, branch], []];
        const inputs: UpsertItemInput[] = memberships.map((folders, n) => ({
          account_id: accountId, source: 'synthetic', external_id: `item-${n}`,
          media_kind: 'text', body_text: `Synthetic payload ${n}`, body_hash: `hash-${n}`,
          extract_status: 'ready', folder_ids: folders,
        }));
        const existing = [];
        for (const input of inputs) existing.push(await bulk.upsertItem(input));
        for (const item of existing) {
          if (random(4) !== 0) continue;
          const itemRule = rule('item', item.item_id, tiers[random(3)]!);
          initialRules.push(itemRule);
          await bulk.upsertOwnerRule(itemRule);
        }
        await bulk.upsertOwnerRule(raise);

        // Account and folder IDs match across stores. Item-targeted rules use the ID
        // returned by the first write and are installed before the matching fresh write.
        for (const entry of [...initialRules, raise]) await fresh.upsertOwnerRule(entry);
        for (const [n, input] of inputs.entries()) {
          const newlyWritten = await fresh.upsertItem(input);
          assert.equal(newlyWritten.item_id, existing[n]!.item_id);
          const actual = (await bulk.getItem(scope, existing[n]!.item_id))?.tier;
          if (actual !== newlyWritten.tier) {
            mismatches.push({
              case: index, item: input.external_id, folders: input.folder_ids,
              initialRules, raise, bulk: actual, fresh: newlyWritten.tier,
            });
          }
        }
      }
      assert.equal(mismatches.length, 0,
        `seed 0x${seed.toString(16)}: ${mismatches.length} tier mismatches; first: ${JSON.stringify(mismatches[0])}`);
    } finally {
      await fresh.close();
      await bulk.close();
    }
  });
});
