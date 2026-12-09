import { strict as assert } from 'node:assert';
import { test, withTempDir } from '../../../../testkit.ts';
import type { Store, UpsertItemInput, UpsertOwnerRuleInput } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS, type Limits } from '../../src/limits.ts';
import { openStore } from '../../src/store/index.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Level,
  type TierSource,
} from '../../src/types.ts';
import { archiveSize, fixtureDb, smallLimits } from './fanout-archive.ts';
import { account, deps } from './stepback-fixtures.ts';

type Kind = UpsertOwnerRuleInput['target_kind'];
type RuleSet = Map<string, Level>;
type Parents = Map<string, string>;
type Decision = { tier: Level; tier_source: TierSource };
type ItemFacts = {
  source: string;
  account: string;
  parent?: string;
  chat?: string;
  folders?: readonly string[];
  people?: readonly string[];
  sender?: string;
  verdict?: Level;
  secret?: boolean;
};

const key = (kind: Kind, id: string) => `${kind}:${id}`;
const kinds = [
  'item',
  'conversation',
  'folder',
  'label',
  'tag',
  'notebook',
  'person',
  'account',
  'source',
] as const;
const groups = ['folder', 'label', 'tag', 'notebook'] as const;

function* lineage(start: string | undefined, parents: Parents) {
  const visited = new Set<string>();
  for (let id = start; id !== undefined && !visited.has(id); id = parents.get(id)) {
    visited.add(id);
    yield id;
  }
}

function highest(levels: Iterable<Level | undefined>): Level | undefined {
  let answer: Level | undefined;
  for (const level of levels) {
    if (level !== undefined && (answer === undefined || level > answer)) answer = level;
  }
  return answer;
}

function nearestRule(parents: Parents, rule: (id: string) => Level | undefined) {
  const cache = new Map<string, Level | undefined>();
  return (start: string | undefined) => {
    const path: string[] = [];
    let answer: Level | undefined;
    for (const id of lineage(start, parents)) {
      if (cache.has(id)) {
        answer = cache.get(id);
        break;
      }
      path.push(id);
      answer = rule(id);
      if (answer !== undefined) break;
    }
    for (const id of path) cache.set(id, answer);
    return answer;
  };
}

function resolver(rules: RuleSet, chats: Parents, folders: Parents, parents: Parents) {
  const chatRule = nearestRule(chats, (id) => rules.get(key('conversation', id)));
  const folderRule = nearestRule(folders, (id) =>
    highest(groups.map((kind) => rules.get(key(kind, id)))),
  );

  // Apply each ancestor rule to its descendants in the fixture graph.
  const children = new Map<string, string[]>();
  for (const [child, parent] of parents) {
    const siblings = children.get(parent) ?? [];
    siblings.push(child);
    children.set(parent, siblings);
  }
  const ancestorLevels = new Map<string, Level>();
  for (const root of children.keys()) {
    const level = rules.get(key('item', root));
    if (level === undefined) continue;
    const visited = new Set([root]);
    const queue = [...children.get(root)!];
    for (const id of queue) {
      if (visited.has(id)) continue;
      visited.add(id);
      ancestorLevels.set(id, highest([ancestorLevels.get(id), level])!);
      for (const child of children.get(id) ?? []) queue.push(child);
    }
  }

  return (id: string, item: ItemFacts): Decision => {
    // rulings-1213 §5, in precedence order.
    const direct = rules.get(key('item', id));
    let decision: Decision;
    if (direct !== undefined) {
      decision = { tier: direct, tier_source: 'manual' };
    } else {
      const conversation = chatRule(item.chat);
      const groupLevels = (item.folders ?? []).map(folderRule);
      const personLevels = [...(item.people ?? []), ...(item.sender ? [item.sender] : [])].map(
        (person) => rules.get(key('person', person)),
      );
      const tier =
        highest([conversation, ...groupLevels, ...personLevels]) ??
        rules.get(key('account', item.account)) ??
        rules.get(key('source', item.source));
      if (tier !== undefined) decision = { tier, tier_source: 'owner_rule' };
      else if (item.verdict !== undefined) decision = { tier: item.verdict, tier_source: 'judge' };
      else decision = { tier: LEVEL_SECURE, tier_source: 'pending' };
    }

    const ancestor = ancestorLevels.get(id);
    if (
      ancestor !== undefined &&
      (ancestor > decision.tier ||
        (decision.tier_source === 'pending' && ancestor === decision.tier))
    ) {
      decision = { tier: ancestor, tier_source: 'owner_rule' };
    }
    return item.secret ? { tier: LEVEL_SECRET, tier_source: 'manual' } : decision;
  };
}

async function generatedArchive(store: Store, dir: string, limits: Limits, cyclic: boolean) {
  const owner = await account(store);
  const size = archiveSize(limits);
  const rules: RuleSet = new Map();
  const items = new Map<string, ItemFacts>();
  const chats: Parents = new Map();
  const folders: Parents = new Map();
  const parents: Parents = new Map();
  const people: string[] = [];
  const allFolders: string[] = [];
  const common = { account: owner.id, source: owner.source };
  const db = await fixtureDb(dir, limits);
  const end = size - 1;
  const leaf = {
    chat: `chat-${end}`,
    folder: `folder-${end}`,
    parent: `parent-${end}`,
    person: `person-${end}`,
  };
  try {
    db.transaction(() => {
      const room = db.prepare(
        `INSERT INTO conversations(id,account_id,external_id,kind,title,parent_conversation_id)
          VALUES (?,?,?,'group',?,?)`,
      );
      const folder = db.prepare(
        'INSERT INTO folders(id,account_id,external_id,name,parent_folder_id) VALUES (?,?,?,?,?)',
      );
      const parent = db.prepare(
        `INSERT INTO items(id,account_id,source,external_id,media_kind,parent_item_id,
          saved_at,updated_at) VALUES (?,?,?,?,'document',?,1,1)`,
      );
      const person = db.prepare(
        'INSERT INTO people(id,display_name,created_at,updated_at) VALUES (?,?,1,1)',
      );
      const rule = db.prepare(
        `INSERT INTO owner_rules(id,target_kind,target_id,rule_kind,tier,source_origin,
          created_at,updated_at) VALUES (?,?,?,?,?,'dashboard',1,1)`,
      );
      for (let i = 0; i < size; i++) {
        const c = `chat-${i}`;
        const f = `folder-${i}`;
        const p = `parent-${i}`;
        const who = `person-${i}`;
        const previous = i - 1;
        if (i > 0) {
          chats.set(c, `chat-${previous}`);
          folders.set(f, `folder-${previous}`);
          parents.set(p, `parent-${previous}`);
        }
        room.run(c, owner.id, c, c, chats.get(c) ?? null);
        folder.run(f, owner.id, f, f, folders.get(f) ?? null);
        parent.run(p, owner.id, owner.source, p, parents.get(p) ?? null);
        items.set(p, { ...common, parent: parents.get(p) });
        person.run(who, who);
        people.push(who);
        allFolders.push(f);
        for (const kind of kinds) {
          const unused = `unmatched-${i}`;
          rule.run(key(kind, unused), kind, unused, 'tier', 0);
          rules.set(key(kind, unused), LEVEL_PRIVATE);
        }
        for (const kind of ['person_about', 'person_correction']) {
          rule.run(`${kind}-${i}`, 'person', who, kind, null);
        }
      }
      if (cyclic) {
        // A deep cycle on each chain. A separate acyclic root remains available for probes.
        for (const [table, column, links, root, tail] of [
          ['conversations', 'parent_conversation_id', chats, 'chat-0', leaf.chat],
          ['folders', 'parent_folder_id', folders, 'folder-0', leaf.folder],
          ['items', 'parent_item_id', parents, 'parent-0', leaf.parent],
        ] as const) {
          db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(tail, root);
          links.set(root, tail);
        }
        items.set('parent-0', { ...common, parent: leaf.parent });
      }
      for (const suffix of ['root', 'leaf']) {
        const atRoot = suffix === 'root';
        const id = `acyclic-${suffix}`;
        const prior = atRoot ? null : 'acyclic-root';
        room.run(id, owner.id, id, id, prior);
        folder.run(id, owner.id, id, id, prior);
        parent.run(id, owner.id, owner.source, id, prior);
        items.set(id, { ...common, parent: prior ?? undefined });
        if (prior) {
          chats.set(id, prior);
          folders.set(id, prior);
          parents.set(id, prior);
        }
      }
      db.prepare(
        `INSERT INTO identities(id,person_id,kind,value_norm,link_reason,source,
          created_at,updated_at) VALUES ('sender',?,'handle','sender','fixture',?,1,1)`,
      ).run(leaf.person, owner.source);
    })();
  } finally {
    db.close();
  }

  const decideWith = (levels = rules) => resolver(levels, chats, folders, parents);
  async function check(step: string) {
    const decide = decideWith();
    const read = await fixtureDb(dir, limits, true);
    try {
      const rows = read
        .prepare('SELECT id,tier,tier_source FROM items ORDER BY id')
        .all<{ id: string } & Decision>(items.size);
      assert.equal(rows.length, items.size, step);
      for (const { id, ...actual } of rows) {
        const facts = items.get(id);
        assert.ok(facts, `${step}: unexpected ${id}`);
        assert.deepEqual(actual, decide(id, facts), `${step}: ${id}`);
      }
    } finally {
      read.close();
    }
  }

  async function write(name: string, item: Omit<ItemFacts, 'account' | 'source'>) {
    const facts = { ...common, ...item };
    const input = {
      account_id: owner.id,
      source: owner.source,
      external_id: name,
      media_kind: 'document',
      parent_item_id: item.parent,
      conversation_id: item.chat,
      folder_ids: item.folders,
      people: item.people?.map((person_id) => ({ person_id, role: 'participant' as const })),
      sender_identity_id: item.sender ? 'sender' : undefined,
      body_text: 'synthetic body',
      body_hash: `body-${name}`,
      extract_status: 'ready',
    } satisfies UpsertItemInput;
    const result = await store.upsertItem(input);
    items.set(result.item_id, facts);
    if (item.parent) parents.set(result.item_id, item.parent);
    assert.deepEqual(
      { tier: result.tier, tier_source: result.tier_source },
      decideWith()(result.item_id, facts),
      `item write: ${name}`,
    );
    await check(`item write: ${name}`);
    return { input, id: result.item_id };
  }

  const writtenRules = new Map<string, string>();
  async function setRule(kind: Kind, target: string, tier?: Level) {
    const changedKey = key(kind, target);
    const proposed = new Map(rules);
    if (tier === undefined) proposed.delete(changedKey);
    else proposed.set(changedKey, tier);
    const previous = rules.get(changedKey);
    const rank = (level: Level | undefined) =>
      level === undefined ? 1 : level === 0 ? 0 : level === LEVEL_SECURE ? 2 : 3;
    const decideBefore = decideWith();
    const before = new Map([...items].map(([id, facts]) => [id, decideBefore(id, facts)]));
    const after = decideWith(proposed);
    const lowers =
      rank(tier) < rank(previous) ||
      [...items].some(([id, facts]) => after(id, facts).tier < before.get(id)!.tier);
    const ruleId = writtenRules.get(changedKey);
    if (tier === undefined) assert.ok(ruleId, `missing rule to delete: ${changedKey}`);
    const change =
      tier === undefined
        ? ({ kind: 'delete_rule', rule_id: ruleId! } as const)
        : ({
            kind: 'set_rule',
            rule: {
              target_kind: kind,
              target_id: target,
              rule_kind: 'tier',
              source_origin: 'dashboard',
              tier,
            },
          } as const);
    const label = `${kind} ${target} → ${tier ?? 'deleted'}`;
    assert.deepEqual(await store.checkOwnerRuleChange(change), { found: true, lowers }, label);
    await check(`check ${label}`);
    const opts = { actor: 'owner_dashboard', op: 'fixture rule', nowMs: 123 } as const;
    let receipt = await store.applyOwnerRuleChange(change, { ...opts, tap: 'none' });
    if (lowers) {
      assert.equal(receipt.status, 'needs_tap', label);
      await check(`refused ${label}`);
      receipt = await store.applyOwnerRuleChange(change, { ...opts, tap: 'given' });
    }
    assert.equal(receipt.status, 'applied', label);
    if (tier === undefined) {
      rules.delete(changedKey);
      writtenRules.delete(changedKey);
    } else {
      assert.ok(receipt.rule, label);
      writtenRules.set(changedKey, receipt.rule.id);
      rules.set(changedKey, tier);
    }
    for (const [id, facts] of items) {
      if (after(id, facts).tier === LEVEL_SECRET && before.get(id)!.tier !== LEVEL_SECRET) {
        facts.secret = true;
      }
    }
    await check(`applied ${label}`);
  }
  return { owner, leaf, people, allFolders, items, write, setRule, check };
}

for (const [label, limits] of [
  ['page 2', smallLimits],
  ['defaults', DEFAULT_LIMITS],
] as const) {
  for (const road of ['item writes', 'rule changes'] as const) {
    test(`resolver (${label}): ${road} agree with precedence and lowering oracle`, async () => {
      await withTempDir('l1-resolver-archive-', async (dir) => {
        const store = await openStore(dir, { ...deps, limits });
        try {
          const a = await generatedArchive(store, dir, limits, road === 'rule changes');
          const { leaf, write, setRule } = a;
          if (road === 'rule changes') await setRule('conversation', 'chat-0', LEVEL_SECURE);
          const plain = await write('judge fallback', {});
          assert.equal(
            (
              await store.recordJudgeVerdict({
                item_id: plain.id,
                judged_hash: plain.input.body_hash,
                level: LEVEL_PRIVATE,
                judge_version: 'fixture',
                model: 'synthetic',
              })
            ).applied,
            true,
          );
          a.items.get(plain.id)!.verdict = LEVEL_PRIVATE;
          await a.check('current judge verdict');
          const linked = await write('fan-out item', {
            chat: leaf.chat,
            folders: a.allFolders,
            people: a.people,
          });
          await write('chat alone', { chat: leaf.chat });
          await write('folder alone', { folders: [leaf.folder] });
          await write('sender alone', { sender: leaf.person });
          await write('parent alone', { parent: leaf.parent });
          await write('acyclic chains', {
            parent: 'acyclic-leaf',
            chat: 'acyclic-leaf',
            folders: ['acyclic-leaf'],
          });
          await setRule('item', 'acyclic-root', LEVEL_SECURE);
          await write('pending tie with ancestor', { parent: 'acyclic-leaf' });
          await setRule('source', a.owner.source, LEVEL_PRIVATE);
          await setRule('account', a.owner.id, LEVEL_SECURE);
          await setRule('account', a.owner.id, LEVEL_PRIVATE);
          await setRule('conversation', 'chat-0', LEVEL_SECURE);
          await setRule('conversation', leaf.chat, LEVEL_PRIVATE);
          await setRule('folder', 'folder-0', LEVEL_SECURE);
          await setRule('label', leaf.folder, LEVEL_PRIVATE);
          await setRule('tag', 'acyclic-root', LEVEL_SECURE);
          await setRule('notebook', 'acyclic-leaf', LEVEL_PRIVATE);
          await setRule('person', leaf.person, LEVEL_SECURE);
          await setRule('item', linked.id, LEVEL_PRIVATE);
          await setRule('item', 'parent-0', LEVEL_SECURE);
          await write('after rules exist', {
            chat: leaf.chat,
            folders: a.allFolders,
            people: a.people,
            parent: leaf.parent,
          });
          await setRule('item', linked.id, LEVEL_SECRET);
          await setRule('item', linked.id, LEVEL_PRIVATE);
          await setRule('item', linked.id);
          await setRule('account', a.owner.id);
          await setRule('source', a.owner.source);
        } finally {
          await store.close();
        }
      });
    });
  }
}
