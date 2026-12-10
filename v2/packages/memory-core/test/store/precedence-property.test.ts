import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { test, withTempDir } from '../../../../testkit.ts';
import { SCRIPTED_SECRET_CANARY } from '../fixtures/secret-screen.ts';
import type {
  ImportKeptByRule,
  Store,
  UpsertItemInput,
  UpsertOwnerRuleInput,
} from '../../src/contracts/store.ts';
import { openDatabase, type SqliteDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { walkResolvedCandidates, type ResolvedItemRow } from '../../src/store/rule-resolver.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Level,
  type OwnerRule,
} from '../../src/types.ts';
import { resolverInputWrites } from './resolver-input-writes.ts';
import {
  drawSequence,
  folderFixture,
  generatedWrites,
  generatorNames,
  type ImportDraw,
  importDrawBatches,
  type Operation,
  prepareImportDraw,
  propertyFixture,
} from './resolver-property-draws.ts';
import { account, chat, deps, high, low, message, storeTest } from './stepback-fixtures.ts';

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

storeTest(
  'upsertFolder moves items under a Secure parent and names the parent rule',
  async (store) => {
    const owner = await account(store);
    const { ruled, moved, descendant, rule, folder } = await folderFixture(store, owner.id);
    const direct = await message(store, owner.id, 'direct', { folder_ids: [moved.id] });
    const nested = await message(store, owner.id, 'nested', { folder_ids: [descendant.id] });
    for (const { item_id, input } of [direct, nested]) {
      assert.equal((await store.getItem(low, item_id))?.body_text, input.body_text);
    }

    await folder(moved.external_id, ruled.id);
    const problems: string[] = [];
    for (const { item_id, input } of [direct, nested]) {
      const secure = await store.getItem(high, item_id);
      const privateRead = await store.getItem(low, item_id);
      const explanation = await store.explainItemLevel(high, item_id);
      if (secure?.tier !== LEVEL_SECURE || secure.body_text !== input.body_text) {
        problems.push(`Secure read did not return the item at Secure: ${secure?.tier}`);
      }
      if (privateRead?.body_text !== null || privateRead.content_withheld !== true) {
        problems.push('Private read did not withhold the body');
      }
      if (explanation?.tier_source !== 'owner_rule' || explanation.rule?.id !== rule.id) {
        problems.push('explainItemLevel did not name the parent rule');
      }
    }
    assert.deepEqual(problems, []);

    await folder(moved.external_id);
    for (const { item_id, input } of [direct, nested]) {
      const item = await store.getItem(low, item_id);
      assert.equal(item?.tier, LEVEL_PRIVATE);
      assert.equal(item.body_text, input.body_text);
      assert.equal((await store.explainItemLevel(low, item_id))?.rule, null);
    }
  },
);

type StoredRow = {
  id: string;
  external_id: string;
  status: string;
  tier: number;
  tier_source: string;
};

test('resolver input classification and property generators cover the same writes', () => {
  const classified = Object.entries(resolverInputWrites)
    .filter(([, changesResolverInput]) => changesResolverInput)
    .map(([write]) => write);
  assert.deepEqual([...generatorNames].sort(), classified.sort());
});

async function checkState(store: Store, db: SqliteDatabase, secretBefore: ReadonlySet<string>) {
  const rows = db
    .prepare('SELECT id, external_id, status, tier, tier_source FROM items ORDER BY external_id')
    .all<StoredRow>(deps.limits.STORE_PAGE_ROWS);
  const fresh = new Map<string, ResolvedItemRow>();
  const issues: string[] = [];
  walkResolvedCandidates(db, deps.limits, '1', [], 'property_resolve_live', (resolved) => {
    for (const row of resolved) fresh.set(row.id, row);
  });

  const stillSecret = new Set(rows.filter(({ tier }) => tier === LEVEL_SECRET).map(({ id }) => id));
  for (const id of secretBefore) {
    if (!stillSecret.has(id)) issues.push('an item that was Secret is no longer Secret');
  }
  for (const row of rows) {
    const label = row.external_id;
    if (row.tier === LEVEL_SECRET) {
      // Secret is terminal. Scoped reads, including explanations, omit the tombstone.
      for (const scope of [low, high]) {
        if ((await store.getItem(scope, row.id)) !== null) issues.push(`${label}: visible Secret`);
        if ((await store.explainItemLevel(scope, row.id)) !== null) {
          issues.push(`${label}: visible Secret explanation`);
        }
      }
      continue;
    }
    if (row.status !== 'live') continue;

    const expected = fresh.get(row.id);
    assert.ok(expected, `${label}: resolver omitted a live, non-Secret item`);
    if (row.tier !== expected.eff_tier || row.tier_source !== expected.eff_source) {
      issues.push(
        `${label}: stored ${row.tier}/${row.tier_source}, fresh ${expected.eff_tier}/${expected.eff_source}`,
      );
    }
    for (const scope of [low, high]) {
      const explanation = await store.explainItemLevel(scope, row.id);
      if (
        explanation?.tier !== expected.eff_tier ||
        explanation.tier_source !== expected.eff_source
      ) {
        issues.push(`${label}: explanation disagrees with fresh level or source`);
      }
      const noRule = ['judge', 'pending', 'secret_screen'].includes(expected.eff_source);
      if (
        noRule
          ? explanation?.rule !== null
          : explanation?.rule?.tier !== expected.eff_tier ||
            explanation.rule.id !== expected.eff_rule_id
      ) {
        issues.push(`${label}: explanation disagrees with the deciding rule`);
      }
      // Check against the fresh level so a stale Private row cannot evade the read assertion.
      if (scope.maxLevel < Math.max(row.tier, expected.eff_tier)) {
        const item = await store.getItem(scope, row.id);
        if (item?.body_text !== null || item.content_withheld !== true) {
          issues.push(`${label}: reader below level received an unwithheld item`);
        }
      }
    }
  }
  return { issues, stillSecret };
}

async function replay(sequence: readonly Operation[]) {
  return withTempDir('l1-resolver-property-', async (dir) => {
    const store = await openStore(dir, deps);
    try {
      const fixture = await propertyFixture(store);
      const db = await openDatabase(join(dir, 'olympus.db'), { ...deps, readonly: true });
      try {
        let { issues, stillSecret } = await checkState(
          store,
          db,
          new Set([fixture.secret.item_id]),
        );
        assert.deepEqual(issues, [], 'property fixture');
        for (const [step, { write, draw }] of sequence.entries()) {
          await generatedWrites[write](store, fixture, draw);
          ({ issues, stillSecret } = await checkState(store, db, stillSecret));
          if (issues.length) return { step, write, issues };
        }
        return null;
      } finally {
        db.close();
      }
    } finally {
      await store.close();
    }
  });
}

test('every generated resolver-input write leaves levels, explanations and scoped reads current', async () => {
  for (const seed of [0x4c315230, 0x4c315231, 0x4c315232, 0x4c315233]) {
    let sequence = drawSequence(seed);
    let failure = await replay(sequence);
    if (!failure) continue;
    sequence = sequence.slice(0, failure.step + 1);
    // Drop blocks of earlier operations, then single operations. Keep the failing
    // operation and its draw fixed, and replay each candidate against a fresh store.
    for (let width = sequence.length - 1; width >= 1; width = Math.floor(width / 2)) {
      for (let start = 0; start + width < sequence.length; ) {
        const reduced = [...sequence.slice(0, start), ...sequence.slice(start + width)];
        const candidate = await replay(reduced);
        if (candidate?.write === failure.write && candidate.step === reduced.length - 1) {
          sequence = reduced;
          failure = candidate;
          start = 0;
        } else {
          start += width;
        }
      }
    }
    assert.fail(
      `seed ${seed}; shrunk draw ${JSON.stringify(sequence)}\n${failure.issues.join('\n')}`,
    );
  }
});

function ownerRules(db: SqliteDatabase) {
  return db
    .prepare('SELECT * FROM owner_rules ORDER BY id')
    .all<OwnerRule>(deps.limits.STORE_PAGE_ROWS);
}

function storedClassification(db: SqliteDatabase, itemId: string) {
  return db
    .prepare('SELECT tier, tier_source FROM items WHERE id = ?')
    .get<Pick<StoredRow, 'tier' | 'tier_source'>>(itemId);
}

function resolveFresh(db: SqliteDatabase, itemId: string) {
  let answer: ResolvedItemRow | undefined;
  walkResolvedCandidates(
    db,
    deps.limits,
    'items.id = ?',
    [itemId],
    'property_resolve_one',
    (rows) => {
      [answer] = rows;
    },
  );
  return answer;
}

function counterfactual(draw: ImportDraw, rule: OwnerRule | null) {
  const hasVerdict = draw.settled_tier_source === 'judge';
  const base = hasVerdict ? draw.settled_tier : LEVEL_SECURE;
  // Each draw has at most one owner rule. Only a parent's rule is upward-only.
  const deciding =
    draw.rule?.placement === 'parent-item' &&
    (draw.rule.tier < base || (draw.rule.tier === base && hasVerdict))
      ? null
      : rule;
  return { deciding, tier: deciding?.tier ?? base };
}

for (const { settled_tier, settled_tier_source, draws } of importDrawBatches) {
  storeTest(
    `A58: settled ${settled_tier}/${settled_tier_source} imports agree with the resolver and write exactly the needed rule`,
    async (store, dir) => {
      const db = await openDatabase(join(dir, 'olympus.db'), { ...deps, readonly: true });
      const failures = new Map<string, object>();
      let neededCount = 0;
      let writtenCount = 0;
      try {
        const { input: sentinel } = await prepareImportDraw(
          store,
          { settled_tier, settled_tier_source, rule: null },
          'existing-secret',
        );
        const secret = await store.upsertItem({ ...sentinel, body_text: SCRIPTED_SECRET_CANARY });
        const secretBefore = storedClassification(db, secret.item_id);
        assert.equal(secretBefore?.tier, LEVEL_SECRET);
        for (const [index, draw] of draws.entries()) {
          const { input, existingRule } = await prepareImportDraw(store, draw, `matrix-${index}`);
          const before = ownerRules(db);
          const receipt = await store.importSettledItem(input);
          const after = ownerRules(db);
          const previous = new Map(before.map((rule) => [rule.id, rule]));
          const changed = after.filter((rule) => !isDeepStrictEqual(rule, previous.get(rule.id)));
          const currentIds = new Set(after.map((rule) => rule.id));
          const removed = before.filter((old) => !currentIds.has(old.id));
          const row = storedClassification(db, receipt.item_id);
          const fresh = resolveFresh(db, receipt.item_id);
          const explanation = await store.explainItemLevel(high, receipt.item_id);
          const check = (property: string, actual: unknown, expected: unknown) => {
            if (!isDeepStrictEqual(actual, expected) && !failures.has(property)) {
              failures.set(property, { draw, actual, expected });
            }
          };
          check(
            'existing Secret remains unchanged',
            storedClassification(db, secret.item_id),
            secretBefore,
          );
          const { deciding, tier } = counterfactual(draw, existingRule);
          const ownerDecision = ['manual', 'owner_rule'].includes(input.settled_tier_source);
          const terminal = input.settled_tier === LEVEL_SECRET || tier === LEVEL_SECRET;
          let expectedReceipt: ImportKeptByRule | null = null;
          if (!terminal) {
            if (tier < input.settled_tier && deciding) {
              expectedReceipt = { reason: 'would_lower', rule_id: deciding.id };
            } else if (ownerDecision && !deciding) {
              expectedReceipt = { reason: 'no_deciding_rule' };
            }
          }

          check(
            'P2 stored level is at least the settled level',
            (row?.tier ?? -1) >= input.settled_tier,
            true,
          );
          if (terminal) {
            // The resolver and the explanation both omit ended Secret rows.
            check('Secret level', row?.tier, LEVEL_SECRET);
            check('Secret omitted by resolver', fresh, undefined);
            check('Secret explanation', explanation, null);
            check('Secret scoped read', await store.getItem(high, receipt.item_id), null);
          } else {
            check('P1 fresh resolver found the live item', Boolean(fresh), true);
            const expectedSource =
              expectedReceipt || (deciding && draw.rule?.placement === 'item')
                ? 'manual'
                : deciding
                  ? 'owner_rule'
                  : input.settled_tier_source === 'judge'
                    ? 'judge'
                    : 'pending';
            check('classification with the expected rule', row, {
              tier: expectedReceipt ? input.settled_tier : tier,
              tier_source: expectedSource,
            });
            check('P1 stored classification', row, {
              tier: fresh?.eff_tier,
              tier_source: fresh?.eff_source,
            });
            check(
              'P1 explanation',
              {
                tier: explanation?.tier,
                tier_source: explanation?.tier_source,
                rule_id: explanation ? (explanation.rule?.id ?? null) : undefined,
              },
              {
                tier: fresh?.eff_tier,
                tier_source: fresh?.eff_source,
                rule_id: fresh?.eff_rule_id,
              },
            );
            if (ownerDecision) {
              check(
                'P3 a rule decides the owner settlement',
                (explanation?.rule?.tier ?? -1) >= input.settled_tier,
                true,
              );
            }
            check(
              'deciding rule after import',
              explanation?.rule?.id ?? null,
              expectedReceipt ? (changed[0]?.id ?? null) : (deciding?.id ?? null),
            );
          }

          neededCount += Number(expectedReceipt !== null);
          writtenCount += changed.length;
          check(
            'owner rule rows removed',
            removed.map(({ id }) => id),
            [],
          );
          check(
            'written rules',
            changed.map(({ target_kind, target_id, rule_kind, tier, source_origin }) => ({
              target_kind,
              target_id,
              rule_kind,
              tier,
              source_origin,
            })),
            expectedReceipt
              ? [
                  {
                    target_kind: 'item',
                    target_id: receipt.item_id,
                    rule_kind: 'tier',
                    tier: input.settled_tier,
                    source_origin: 'migrator',
                  },
                ]
              : [],
          );
          check('kept_by_rule matches the counterfactual', receipt.kept_by_rule, expectedReceipt);
          check(
            'kept_by_rule is present exactly for a rule write',
            receipt.kept_by_rule != null,
            changed.length > 0,
          );
        }
        const details = [...failures].map(([property, failure]) => {
          const draw = JSON.stringify(failure, (_key, value) =>
            value === undefined ? '<undefined>' : value,
          );
          return `${property}: ${draw}`;
        });
        assert.equal(
          failures.size,
          0,
          [
            `rules needed ${neededCount}, written ${writtenCount}; shrunk draws (one import each)`,
            ...details,
          ].join('\n'),
        );
        assert.equal(writtenCount, neededCount);
      } finally {
        db.close();
      }
    },
  );
}

for (const order of ['rule first', 'import first']) {
  for (const tier of [LEVEL_PRIVATE, LEVEL_SECURE]) {
    storeTest(
      `A58: carried item rule at ${tier}, ${order}, leaves one deciding row`,
      async (store, dir) => {
        const draw = {
          settled_tier: LEVEL_PRIVATE,
          settled_tier_source: 'manual',
          rule: null,
        } as const;
        const { input } = await prepareImportDraw(store, draw, 'carried');
        const setCarriedRule = (target_id: string) =>
          store.upsertOwnerRule({
            target_kind: 'item',
            target_id,
            rule_kind: 'tier',
            tier,
            source_origin: 'migrator',
            value_json: JSON.stringify({ fixture: 'carried' }),
          });
        const db = await openDatabase(join(dir, 'olympus.db'), { ...deps, readonly: true });
        try {
          const { item_id } = await store.upsertItem(input);
          const firstRule = order === 'rule first' ? (await setCarriedRule(item_id)).rule : null;
          const receipt = await store.importSettledItem(input);
          const afterImport = ownerRules(db);
          const earlier = firstRule ?? afterImport[0];
          const carried = firstRule ?? (await setCarriedRule(item_id)).rule;
          const fresh = resolveFresh(db, item_id);
          assert.deepEqual(
            {
              receipt: receipt.kept_by_rule,
              afterImport: afterImport.length,
              rows: ownerRules(db),
              sameRow: earlier?.id === carried.id,
              stored: storedClassification(db, item_id),
              fresh: fresh && {
                tier: fresh.eff_tier,
                tier_source: fresh.eff_source,
                rule: fresh.eff_rule_id,
              },
              explanation: (await store.explainItemLevel(high, item_id))?.rule,
            },
            {
              receipt: firstRule ? null : { reason: 'no_deciding_rule' },
              afterImport: 1,
              rows: [carried],
              sameRow: true,
              stored: { tier, tier_source: 'manual' },
              fresh: { tier, tier_source: 'manual', rule: carried.id },
              explanation: carried,
            },
          );
        } finally {
          db.close();
        }
      },
    );
  }
}
