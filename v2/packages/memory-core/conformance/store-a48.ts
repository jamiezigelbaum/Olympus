import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import type { UpsertItemInput } from '../src/contracts/store-types.ts';
import {
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type GroupingKind,
  type Level,
  type OwnerRule,
  type OwnerRuleTargetKind,
  type TierSource,
} from '../src/types.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';

const SOURCE = 'synthetic-source';
const FOLDER_KINDS = [
  'folder',
  'label',
  'tag',
  'notebook',
] as const satisfies readonly GroupingKind[];
const PRIVATE_SCOPE = createPrivateReadScope('a48-private');
const SCOPES = [
  PRIVATE_SCOPE,
  createMetadataReadScope('a48-metadata'),
  createElevatedReadScope({
    maxLevel: LEVEL_SECURE,
    callerId: 'a48-secure',
    reason: 'Compare the explanation with the scoped item read',
  }),
];

function itemInput(accountId: string, key: string): UpsertItemInput {
  return {
    account_id: accountId,
    source: SOURCE,
    external_id: key,
    media_kind: 'text',
    body_text: 'Synthetic item body.',
    body_hash: `hash-${key}`,
    extract_status: 'ready',
    saved_at: 1,
  };
}

async function setRule(
  store: Store,
  kind: OwnerRuleTargetKind,
  id: string,
  tier: Level,
  ruleId?: string,
): Promise<OwnerRule> {
  const { rule } = await store.upsertOwnerRule({
    id: ruleId,
    target_kind: kind,
    target_id: id,
    rule_kind: 'tier',
    tier,
    source_origin: 'dashboard',
  });
  return rule;
}

function sourceOf(rule: OwnerRule): TierSource {
  return rule.target_kind === 'item' ? 'manual' : 'owner_rule';
}

async function expectReason(
  store: Store,
  itemId: string,
  expected: { tier: Level; source: TierSource; rule: OwnerRule | null } | null,
  removedRuleId?: string,
): Promise<void> {
  for (const scope of SCOPES) {
    const item = await store.getItem(scope, itemId);
    if (expected === null || expected.tier === LEVEL_SECRET) {
      expect(item).toBeNull();
    } else {
      expect(item?.tier).toBe(expected.tier);
      expect(item?.tier_source).toBe(expected.source);
    }

    const reason = await store.explainItemLevel(scope, itemId);
    if (item === null) {
      expect(reason).toBeNull();
      continue;
    }
    if (expected === null) fail('Expected the item to be hidden');
    expect(reason).toEqual({
      item_id: item.id,
      status: item.status,
      tier: item.tier,
      tier_source: item.tier_source,
      rule: expected.rule,
      tier_model: item.tier_model,
      judge_version: item.judge_version,
    });
    if (reason?.rule) expect(reason.rule.tier).toBe(item.tier);
    if (removedRuleId) expect(reason?.rule?.id).not.toBe(removedRuleId);
  }
}

async function expectRule(
  store: Store,
  itemId: string,
  rule: OwnerRule,
  source = sourceOf(rule),
): Promise<void> {
  if (rule.tier === null) fail('Expected a tier rule');
  await expectReason(store, itemId, { tier: rule.tier, source, rule });
}

async function removeRule(store: Store, rule: OwnerRule): Promise<void> {
  expect((await store.deleteOwnerRule(rule.id)).deleted).toBe(true);
}

const PENDING = { tier: LEVEL_SECURE, source: 'pending', rule: null } as const;

async function matrixFixture(store: Store, accountId: string) {
  const conversation = await store.upsertConversation({
    account_id: accountId,
    external_id: 'matrix-conversation',
    kind: 'thread',
    title: 'Synthetic conversation',
  });
  const person = await store.upsertPerson({ display_name: 'Synthetic participant' });
  const folderIds = new Map(
    await Promise.all(
      FOLDER_KINDS.map(async (kind) => {
        const folder = await store.upsertFolder({
          account_id: accountId,
          external_id: `matrix-${kind}`,
          grouping_kind: kind,
          name: kind,
        });
        return [kind, folder.id] as const;
      }),
    ),
  );
  return {
    input: {
      ...itemInput(accountId, 'matrix-item'),
      conversation_id: conversation.id,
      folder_ids: [...folderIds.values()],
      people: [{ person_id: person.id, role: 'participant' }],
    } satisfies UpsertItemInput,
    targets: new Map<OwnerRuleTargetKind, string>([
      ...folderIds,
      ['conversation', conversation.id],
      ['person', person.id],
      ['account', accountId],
      ['source', SOURCE],
    ]),
  };
}

const MATRIX = [
  { target: 'item', wider: 'account', grouping: 'conversation', winsGrouping: true },
  { target: 'conversation', wider: 'account', grouping: 'folder', winsGrouping: true },
  ...FOLDER_KINDS.map(
    (target) =>
      ({
        target,
        wider: 'account',
        grouping: 'person',
        winsGrouping: true,
      }) as const,
  ),
  { target: 'person', wider: 'account', grouping: 'label', winsGrouping: false },
  { target: 'account', wider: 'source', grouping: 'person', winsGrouping: false },
  // A source has no wider target. The matching account tests the other side of that precedence.
  { target: 'source', wider: 'account', grouping: 'conversation', winsGrouping: false },
] as const satisfies readonly {
  target: OwnerRuleTargetKind;
  wider: OwnerRuleTargetKind;
  grouping: OwnerRuleTargetKind;
  winsGrouping: boolean;
}[];

export function registerStoreA48Conformance(helpers: StoreCoreHelpers): void {
  function caseTest(name: string, run: (store: Store, accountId: string) => Promise<void>): void {
    test(`A48: ${name}`, () =>
      withTempDir('olympus-store-a48-', async (dir) => {
        const store = await helpers.makeStore(dir, helpers.makeOptions());
        try {
          await run(store, await helpers.seedAccount(store));
        } finally {
          await store.close();
        }
      }));
  }

  for (const { target, wider, grouping, winsGrouping } of MATRIX) {
    for (const tier of [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET]) {
      const otherTier = tier === LEVEL_PRIVATE ? LEVEL_SECURE : LEVEL_PRIVATE;
      const scenarios = [
        { name: 'alone', competitor: null, level: null, targetWins: true },
        { name: 'same level', competitor: wider, level: tier, targetWins: target !== 'source' },
        {
          name: 'different level',
          competitor: wider,
          level: otherTier,
          targetWins: target !== 'source',
        },
        {
          name: 'equal grouping level',
          competitor: grouping,
          level: tier,
          targetWins: winsGrouping,
        },
      ] as const;

      for (const { name, competitor, level, targetWins } of scenarios) {
        caseTest(
          `${target} at ${tier}, ${name}${competitor ? ` (${competitor})` : ''}`,
          async (store, accountId) => {
            const { input, targets } = await matrixFixture(store, accountId);
            const setCompetitor = () =>
              competitor === null
                ? null
                : setRule(store, competitor, targets.get(competitor)!, level);
            let competingRule: OwnerRule | null;
            let rule: OwnerRule;
            let receipt: Awaited<ReturnType<Store['upsertItem']>>;

            if (target === 'item') {
              // Setting a competing Secret rule first would permanently end the item.
              competingRule = level === LEVEL_SECRET ? null : await setCompetitor();
              const seeded = await store.upsertItem(input);
              rule = await setRule(store, target, seeded.item_id, tier);
              if (level === LEVEL_SECRET) competingRule = await setCompetitor();
              receipt = tier === LEVEL_SECRET ? await store.upsertItem(input) : seeded;
            } else {
              competingRule = await setCompetitor();
              rule = await setRule(store, target, targets.get(target)!, tier);
              receipt = await store.upsertItem(input);
            }

            const winner = targetWins ? rule : competingRule;
            if (!winner) fail('Expected a deciding rule');
            const fallback = targetWins ? competingRule : rule;
            if (winner.tier === LEVEL_SECRET) {
              // An ended row stays hidden, including after the deciding rule is removed.
              expect(receipt.tier).toBe(LEVEL_SECRET);
              expect(receipt.tier_source).toBe(sourceOf(winner));
            }
            await expectRule(store, receipt.item_id, winner);
            await removeRule(store, winner);
            const next =
              winner.tier === LEVEL_SECRET || fallback?.tier === LEVEL_SECRET
                ? null
                : fallback?.tier != null
                  ? { tier: fallback.tier, source: sourceOf(fallback), rule: fallback }
                  : PENDING;
            await expectReason(store, receipt.item_id, next, winner.id);
          },
        );
      }
    }
  }

  for (const kind of ['conversation', ...FOLDER_KINDS] as const) {
    caseTest(
      `${kind} inherits its nearest ancestor rule before a more restrictive distant rule`,
      async (store, accountId) => {
        async function group(key: string, parentId?: string): Promise<string> {
          if (kind === 'conversation') {
            return (
              await store.upsertConversation({
                account_id: accountId,
                external_id: key,
                parent_conversation_id: parentId,
                kind: 'thread',
                title: key,
              })
            ).id;
          }
          return (
            await store.upsertFolder({
              account_id: accountId,
              external_id: key,
              parent_folder_id: parentId,
              grouping_kind: kind,
              name: key,
            })
          ).id;
        }

        const root = await group('root');
        const parent = await group('parent', root);
        const leaf = await group('leaf', parent);
        const far = await setRule(store, kind, root, LEVEL_SECURE);
        const near = await setRule(store, kind, parent, LEVEL_PRIVATE);
        const { item_id: id } = await store.upsertItem({
          ...itemInput(accountId, 'leaf-item'),
          ...(kind === 'conversation' ? { conversation_id: leaf } : { folder_ids: [leaf] }),
        });

        await expectRule(store, id, near);
        await removeRule(store, near);
        await expectReason(
          store,
          id,
          { tier: LEVEL_SECURE, source: 'owner_rule', rule: far },
          near.id,
        );
      },
    );
  }

  caseTest('a higher grouping level beats the grouping tie order', async (store, accountId) => {
    const { input, targets } = await matrixFixture(store, accountId);
    const conversation = await setRule(
      store,
      'conversation',
      targets.get('conversation')!,
      LEVEL_PRIVATE,
    );
    const person = await setRule(store, 'person', targets.get('person')!, LEVEL_SECURE);
    const { item_id: id } = await store.upsertItem(input);

    await expectRule(store, id, person);
    await removeRule(store, person);
    await expectReason(
      store,
      id,
      { tier: LEVEL_PRIVATE, source: 'owner_rule', rule: conversation },
      person.id,
    );
  });

  caseTest(
    'equal folder-group rules are ordered by rule id across folder kinds',
    async (store, accountId) => {
      const { input, targets } = await matrixFixture(store, accountId);
      const folder = await setRule(store, 'folder', targets.get('folder')!, LEVEL_SECURE, 'rule-z');
      const tag = await setRule(store, 'tag', targets.get('tag')!, LEVEL_SECURE, 'rule-a');
      const { item_id: id } = await store.upsertItem(input);

      await expectRule(store, id, tag);
      await removeRule(store, tag);
      await expectReason(
        store,
        id,
        { tier: LEVEL_SECURE, source: 'owner_rule', rule: folder },
        tag.id,
      );
    },
  );

  caseTest(
    'the sender identity contributes its person rule without an explicit people link',
    async (store, accountId) => {
      const person = await store.upsertPerson({ display_name: 'Synthetic sender' });
      const identity = await store.upsertIdentity({
        person_id: person.id,
        kind: 'handle',
        value_norm: 'synthetic-sender',
        link_reason: 'explicit_link',
        source: SOURCE,
      });
      const rule = await setRule(store, 'person', person.id, LEVEL_PRIVATE);
      const { item_id: id } = await store.upsertItem({
        ...itemInput(accountId, 'sender-item'),
        sender_identity_id: identity.id,
      });

      await expectRule(store, id, rule);
      await removeRule(store, rule);
      await expectReason(store, id, PENDING, rule.id);
    },
  );

  caseTest(
    'a parent item rule can override an attachment item rule and decide a pending tie',
    async (store, accountId) => {
      const parent = await store.upsertItem({
        ...itemInput(accountId, 'parent'),
        media_kind: 'email',
      });
      const child = await store.upsertItem({
        ...itemInput(accountId, 'attachment'),
        media_kind: 'document',
        parent_item_id: parent.item_id,
      });
      const parentRule = await setRule(store, 'item', parent.item_id, LEVEL_SECURE);
      await expectRule(store, child.item_id, parentRule, 'owner_rule');

      const childRule = await setRule(store, 'item', child.item_id, LEVEL_PRIVATE);
      await expectRule(store, child.item_id, parentRule, 'owner_rule');
      await removeRule(store, parentRule);
      await expectReason(
        store,
        child.item_id,
        { tier: LEVEL_PRIVATE, source: 'manual', rule: childRule },
        parentRule.id,
      );
    },
  );

  caseTest(
    'a parent item rule at the attachment own level does not decide it',
    async (store, accountId) => {
      const parent = await store.upsertItem({
        ...itemInput(accountId, 'parent'),
        media_kind: 'email',
      });
      const child = await store.upsertItem({
        ...itemInput(accountId, 'attachment'),
        media_kind: 'document',
        parent_item_id: parent.item_id,
      });
      const parentRule = await setRule(store, 'item', parent.item_id, LEVEL_SECURE);
      const childRule = await setRule(store, 'item', child.item_id, LEVEL_SECURE);

      await expectRule(store, child.item_id, childRule);
      await removeRule(store, childRule);
      await expectReason(
        store,
        child.item_id,
        { tier: LEVEL_SECURE, source: 'owner_rule', rule: parentRule },
        childRule.id,
      );
    },
  );

  caseTest(
    'ancestor item rules use the highest level, then the nearest rule',
    async (store, accountId) => {
      const root = await store.upsertItem(itemInput(accountId, 'root-item'));
      const parent = await store.upsertItem({
        ...itemInput(accountId, 'parent-item'),
        parent_item_id: root.item_id,
      });
      const child = await store.upsertItem({
        ...itemInput(accountId, 'leaf-item'),
        parent_item_id: parent.item_id,
      });
      const far = await setRule(store, 'item', root.item_id, LEVEL_SECURE);
      const lower = await setRule(store, 'item', parent.item_id, LEVEL_PRIVATE);
      await expectRule(store, child.item_id, far, 'owner_rule');
      await removeRule(store, lower);
      const near = await setRule(store, 'item', parent.item_id, LEVEL_SECURE);
      await expectRule(store, child.item_id, near, 'owner_rule');
      await removeRule(store, near);
      await expectReason(
        store,
        child.item_id,
        { tier: LEVEL_SECURE, source: 'owner_rule', rule: far },
        near.id,
      );
    },
  );

  caseTest('a judged item has judge metadata and no deciding rule', async (store, accountId) => {
    const input = itemInput(accountId, 'judged');
    const { item_id: id } = await store.upsertItem(input);
    await helpers.settlePrivateViaJudge(store, id, input.body_hash!);
    await expectReason(store, id, { tier: LEVEL_PRIVATE, source: 'judge', rule: null });
    const item = await store.getItem(PRIVATE_SCOPE, id);
    expect(item?.tier_model).toBe('synthetic-judge');
    expect(item?.judge_version).toBe('conformance-v1');
  });

  caseTest('an item with no verdict has no deciding rule', async (store, accountId) => {
    const { item_id: id } = await store.upsertItem(itemInput(accountId, 'pending'));
    await expectReason(store, id, PENDING);
  });

  caseTest(
    'a screened Secret is hidden even when an owner rule matches it',
    async (store, accountId) => {
      const rule = await setRule(store, 'account', accountId, LEVEL_PRIVATE);
      const result = await store.upsertItem({
        ...itemInput(accountId, 'screened'),
        body_text: SCRIPTED_SECRET_CANARY,
      });
      expect(result.tier).toBe(LEVEL_SECRET);
      expect(result.tier_source).toBe('secret_screen');
      await expectReason(store, result.item_id, null);
      await removeRule(store, rule);
      await expectReason(store, result.item_id, null, rule.id);
    },
  );

  caseTest(
    'missing and deleted rows are hidden under every read scope',
    async (store, accountId) => {
      const input = itemInput(accountId, 'deleted');
      const { item_id: id } = await store.upsertItem(input);
      await store.upsertItem({ ...input, status: 'deleted', deleted_at: 2 });
      await expectReason(store, id, null);
      await expectReason(store, 'missing-item-id', null);
    },
  );
}
