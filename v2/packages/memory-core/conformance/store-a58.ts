import { expect, test, withTempDir } from '../../../testkit.ts';
import type { ImportSettledItemInput, Store } from '../src/contracts/store.ts';
import {
  createElevatedReadScope,
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
} from '../src/types.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';

const low = createPrivateReadScope('a58-private');
const high = createElevatedReadScope({
  maxLevel: LEVEL_SECURE,
  callerId: 'a58-secure',
  reason: 'Read synthetic imported content',
});
const text = 'Synthetic imported body';
const hash = 'a58-body-hash';

export function registerStoreA58Conformance({
  makeStore,
  makeOptions,
  seedAccount,
}: StoreCoreHelpers): void {
  function caseTest(
    name: string,
    run: (store: Store, input: ImportSettledItemInput) => Promise<void>,
  ) {
    test(name, async () => {
      await withTempDir('olympus-store-a58-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          await run(store, {
            account_id: await seedAccount(store),
            source: 'synthetic-source',
            external_id: 'a58-import',
            media_kind: 'text',
            body_text: text,
            body_hash: hash,
            extract_status: 'ready',
            settled_tier: LEVEL_PRIVATE,
            settled_tier_source: 'manual',
          });
        } finally {
          await store.close();
        }
      });
    });
  }

  caseTest(
    'A58: a Private account rule cannot lower a settled Secure judge import',
    async (store, input) => {
      const { rule } = await store.upsertOwnerRule({
        target_kind: 'account',
        target_id: input.account_id,
        rule_kind: 'tier',
        tier: LEVEL_PRIVATE,
        source_origin: 'dashboard',
      });
      const receipt = await store.importSettledItem({
        ...input,
        settled_tier: LEVEL_SECURE,
        settled_tier_source: 'judge',
        judged_hash: hash,
      });
      const secureRead = await store.getItem(high, receipt.item_id);
      const privateRead = await store.getItem(low, receipt.item_id);
      expect({
        receiptTier: receipt.tier,
        storedTier: secureRead?.tier,
        secureBody: secureRead?.body_text,
        privateBody: privateRead?.body_text,
        withheld: privateRead?.content_withheld,
        keptByRule: receipt.kept_by_rule,
      }).toEqual({
        receiptTier: LEVEL_SECURE,
        storedTier: LEVEL_SECURE,
        secureBody: text,
        privateBody: null,
        withheld: true,
        keptByRule: { reason: 'would_lower', rule_id: rule.id },
      });
    },
  );

  caseTest(
    'A58: an unruled settled Private manual import names its migrator item rule',
    async (store, input) => {
      const receipt = await store.importSettledItem(input);
      const explanation = await store.explainItemLevel(low, receipt.item_id);
      expect({
        tier: explanation?.tier,
        source: explanation?.tier_source,
        rule: explanation?.rule && {
          target_kind: explanation.rule.target_kind,
          target_id: explanation.rule.target_id,
          rule_kind: explanation.rule.rule_kind,
          tier: explanation.rule.tier,
          origin: explanation.rule.source_origin,
        },
        keptByRule: receipt.kept_by_rule,
      }).toEqual({
        tier: LEVEL_PRIVATE,
        source: 'manual',
        rule: {
          target_kind: 'item',
          target_id: receipt.item_id,
          rule_kind: 'tier',
          tier: LEVEL_PRIVATE,
          origin: 'migrator',
        },
        keptByRule: { reason: 'no_deciding_rule' },
      });
    },
  );

  caseTest('A42 and A58: an import onto a Secret item writes no rule', async (store, input) => {
    const secret = await store.upsertItem({
      ...input,
      body_text: SCRIPTED_SECRET_CANARY,
      body_hash: 'screened-original',
    });
    expect(secret.tier).toBe(LEVEL_SECRET);
    const receipt = await store.importSettledItem(input);
    expect(await store.listOwnerRules(null, { limit: 2 })).toEqual({
      rules: [],
      next_cursor: null,
    });
    expect(await store.getItem(high, secret.item_id)).toBeNull();
    expect(await store.explainItemLevel(high, secret.item_id)).toBeNull();
    expect(receipt).toEqual({
      ...secret,
      secret_detected: false,
      created: false,
      purged_derived: false,
      kept_by_rule: null,
    });
  });
}
