import { strict as assert } from 'node:assert';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, withTempDir } from '../../../../testkit.ts';
import { STORE_CONTRACT_METHODS } from '../../conformance/no-side-doors.ts';
import { accountHelperFolder, accountOriginalPath } from '../../src/account-files.ts';
import type { Store, UpsertOwnerRuleInput } from '../../src/contracts/store.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_SECURE } from '../../src/types.ts';
import {
  archiveSize,
  fixtureDb,
  type Hub,
  makeHub,
  plantFanout,
  smallLimits as limits,
  verifyFanout,
} from './fanout-archive.ts';
import { resolverInputWrites } from './resolver-input-writes.ts';
import { account, chat, chunk, deps, high, indexVersion, vector } from './stepback-fixtures.ts';

const size = archiveSize(limits);
const now = 123;
const actor = 'owner_dashboard';
const options = { tap: 'given', actor, op: 'fixture rule', nowMs: now } as const;

async function walkRules(store: Store, filter: Parameters<Store['listOwnerRules']>[0]) {
  const out = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await store.listOwnerRules(filter, {
      limit: limits.STORE_PAGE_ROWS,
      ...(cursor ? { cursor } : {}),
    });
    out.push(...page.rules);
    if (page.next_cursor === null) return out;
    cursor = page.next_cursor;
  }
}

function fixtureRule(hub: Hub): UpsertOwnerRuleInput {
  return {
    target_kind: 'folder',
    target_id: hub.folder.id,
    rule_kind: 'tier',
    source_origin: 'dashboard',
    tier: LEVEL_SECURE,
  };
}

type Case = (store: Store, hub: Hub, dir: string) => Promise<void>;
const writes = {
  settleJournal: async (store, hub, dir) => {
    const db = await fixtureDb(dir, limits);
    const originals = Array.from({ length: size }, (_, i) =>
      accountOriginalPath(dir, hub.owner.id, `fanout-${i}`),
    );
    try {
      db.prepare(`UPDATE items SET original = '{"kind":"local","mime_type":"text/plain"}'
        WHERE parent_item_id = ?`).run(hub.item_id);
      await mkdir(dirname(originals[0]!), { recursive: true });
      for (const original of originals) await writeFile(original, 'synthetic original');
      db.prepare('UPDATE items SET original = NULL WHERE parent_item_id = ?').run(hub.item_id);
      assert.equal(db.prepare('SELECT count(*) AS n FROM originals_owed').get()?.n, size);
    } finally {
      db.close();
    }
    const journal = await store.settleJournal();
    assert.equal(journal.clear_owed_since, null);
    assert.equal(journal.originals_owed, 0);
    for (const original of originals) await assert.rejects(stat(original), { code: 'ENOENT' });
    assert.equal(journal.media_owed, 0);
  },
  placeOriginal: async (store, hub, dir) => {
    const helper = accountHelperFolder(dir, hub.owner.id);
    await mkdir(helper, { recursive: true });
    await writeFile(join(helper, 'placed.bin'), 'synthetic original');
    const result = await store.placeOriginal({ item_id: hub.item_id, helper_rel: 'placed.bin' });
    assert.equal(result, 'placed');
  },
  applyFolderMembers: async (store, hub) => {
    const res = await store.applyFolderMembers({
      account_id: hub.owner.id,
      folder_external_id: hub.folder.external_id,
      part: 'default',
      item_external_ids: [hub.input.external_id],
      listing: 'fanout-listing',
      last: true,
    });
    assert.equal(res.stamped, 1);
    assert.equal(res.skipped, 0);
  },
  upsertItem: async (store, hub) => {
    const result = await store.upsertItem({
      account_id: hub.owner.id,
      source: hub.owner.source,
      external_id: 'following-child',
      parent_item_id: hub.item_id,
      media_kind: 'document',
    });
    const row = await store.getItem(high, result.item_id);
    assert.equal(row?.parent_item_id, hub.item_id);
    assert.equal(row?.conversation_id, hub.room.id);
    assert.equal(row?.folder_names.length, size);
  },
  recordJudgeVerdict: async (store, _hub, dir) => {
    const id = 'fanout-0';
    const db = await fixtureDb(dir, limits);
    try {
      db.prepare(`UPDATE items SET extract_status = 'ready', body_text = 'judged body',
        body_hash = 'judged', screened_hash = 'judged' WHERE id = ?`).run(id);
    } finally {
      db.close();
    }
    const result = await store.recordJudgeVerdict({
      item_id: id,
      judged_hash: 'judged',
      level: 0,
      judge_version: 'fixture',
      model: 'synthetic',
    });
    assert.equal(result.applied, true);
    assert.equal(result.tier_source, 'judge');
    assert.equal((await store.getItem(high, id))?.tier, 0);
  },
  recordExtractResult: async (store, hub) => {
    const result = await store.recordExtractResult({
      item_id: hub.item_id,
      extract_status: 'ready',
      body_text: 'new body',
      body_hash: 'new',
    });
    assert.equal(result.body_hash, 'new');
    assert.equal((await store.getItem(high, hub.item_id))?.body_text, 'new body');
  },
  importSettledItem: async (store, hub) => {
    const result = await store.importSettledItem({
      ...hub.input,
      external_id: 'imported-child',
      parent_item_id: hub.item_id,
      original: null,
      settled_tier: 0,
      settled_tier_source: 'judge',
      judged_hash: hub.input.body_hash,
    });
    assert.equal(result.tier, 0);
    assert.equal((await store.getItem(high, result.item_id))?.folder_names.length, size);
  },
  replaceChunks: async (store, hub) => {
    const replacement = chunk('replacement', hub.input.body_text);
    assert.equal(
      (
        await store.replaceChunks({
          item_id: hub.item_id,
          expected_body_hash: hub.input.body_hash,
          chunks: [replacement],
        })
      ).applied,
      true,
    );
    const chunks = await store.getChunksForItem(high, hub.item_id, { limit: 3 });
    assert.deepEqual(
      chunks.map(({ id }) => id),
      [replacement.id],
    );
  },
  rescreenItem: async (store, hub) => {
    const result = await store.rescreenItem(hub.item_id);
    assert.equal(result.applied, true);
    assert.equal(result.tier, 0);
    assert.equal(result.screened_hash, hub.input.body_hash);
  },
  upsertAccount: async (store, hub) => {
    const updated = await store.upsertAccount({
      source: hub.owner.source,
      external_account_id: hub.owner.external_account_id,
      display_name: 'Renamed fixture',
    });
    assert.equal(updated.id, hub.owner.id);
    assert.equal((await store.getAccount(updated.id))?.display_name, 'Renamed fixture');
  },
  updateAccountHealth: async (store, hub) => {
    await store.updateAccountHealth(hub.owner.id, { status: 'stale' });
    assert.equal((await store.getAccount(hub.owner.id))?.status, 'stale');
  },
  upsertConversation: async (store, hub) => {
    const target = await chat(store, hub.owner.id, 'join-into');
    const joined = await store.upsertConversation({
      account_id: hub.owner.id,
      external_id: 'join-into',
      alias_external_ids: ['hub-chat'],
      kind: 'group',
      title: 'Joined fixture',
    });
    assert.equal(joined.id, target.id);
    assert.equal((await store.getItem(high, hub.item_id))?.conversation_id, target.id);
    assert.equal(
      (await store.countItems(high, { conversation_id: target.id })).exact_count,
      size + 2,
    );
    const alias = await chat(store, hub.owner.id, `fanout-${size - 1}`);
    assert.equal(alias.id, target.id);
  },
  upsertFolder: async (store, hub) => {
    const updated = await store.upsertFolder({
      account_id: hub.owner.id,
      external_id: 'hub-folder',
      name: 'Renamed folder',
    });
    assert.equal(updated.id, hub.folder.id);
    assert.equal(updated.name, 'Renamed folder');
  },
  upsertPerson: async (store) => {
    const person = await store.upsertPerson({ display_name: 'Fanout New Person' });
    assert.equal((await store.getPersonWithIdentities(person.id))?.person.id, person.id);
  },
  upsertIdentity: async (store, hub) => {
    const key = { kind: 'handle', value_norm: 'one-more', source: hub.owner.source } as const;
    const row = await store.upsertIdentity({
      ...key,
      person_id: hub.person.id,
      link_reason: 'explicit_link',
    });
    assert.equal((await store.findIdentity(key))?.id, row.id);
  },
  joinPeople: async (store, hub) => {
    const into = await store.upsertPerson({ display_name: 'Join into' });
    assert.equal(
      (await store.joinPeople(hub.person.id, into.id, 'explicit_link')).status,
      'joined',
    );
    assert.equal(await store.getPersonWithIdentities(hub.person.id), null);
    assert.equal(
      (
        await store.findIdentity({
          kind: 'handle',
          value_norm: `fanout-${size - 1}`,
          source: hub.owner.source,
        })
      )?.person_id,
      into.id,
    );
    await assert.rejects(store.listPeopleExclusions(into.id), {
      name: 'RangeError',
      message: /TOTAL_MATCHING_CAP/,
    });
    const references = await walkRules(store, { rule_kind: 'person_about' });
    assert.equal(references.length, size);
    for (const reference of references)
      assert.deepEqual(JSON.parse(reference.value_json), { person_id: into.id });
  },
  ensureOwnerPerson: async (store) => {
    const first = await store.ensureOwnerPerson();
    assert.equal(first.is_owner, true);
    assert.equal((await store.ensureOwnerPerson()).id, first.id);
  },
  addPeopleExclusion: async (store, hub) => {
    const other = await store.upsertPerson({ display_name: 'Another distinct person' });
    await store.addPeopleExclusion(hub.person.id, other.id);
    assert.equal(
      (await store.joinPeople(hub.person.id, other.id, 'explicit_link')).status,
      'refused',
    );
  },
  applyOwnerRuleChange: async (store, hub) => {
    const result = await store.applyOwnerRuleChange(
      { kind: 'set_rule', rule: fixtureRule(hub) },
      options,
    );
    assert.equal(result.status, 'applied');
    assert.equal((await store.getItem(high, `fanout-${size - 1}`))?.tier, LEVEL_SECURE);
  },
  upsertOwnerRule: async (store, hub) => {
    await store.upsertOwnerRule(fixtureRule(hub));
    assert.equal((await store.getItem(high, `fanout-${size - 1}`))?.tier, LEVEL_SECURE);
  },
  deleteOwnerRule: async (store, hub) => {
    const ruleId = 'fanout-0';
    assert.equal((await store.deleteOwnerRule(ruleId)).deleted, true);
    assert.deepEqual(await walkRules(store, { target_id: 'old-fanout-0' }), []);
    assert.equal((await store.getItem(high, hub.item_id))?.tier, 0);
  },
  undoOwnerRuleChange: async (store, hub) => {
    const { change_id } = await store.upsertOwnerRule({
      ...fixtureRule(hub),
      change: { actor, op: 'fixture rule' },
    });
    assert.ok(change_id);
    assert.equal((await store.undoOwnerRuleChange(change_id, now)).undone, true);
    assert.equal((await store.getItem(high, 'fanout-0'))?.tier_source, 'pending');
    assert.equal((await store.getChange(change_id))?.undone_at, now);
  },
  setActiveIndexVersion: async (store) => {
    assert.equal((await store.setActiveIndexVersion(`${indexVersion}-next`)).changed, true);
    assert.equal(await store.getActiveIndexVersion(), `${indexVersion}-next`);
  },
  recordWorkFailure: async (store, hub) => {
    await store.recordWorkFailure({
      item_id: hub.item_id,
      stage: 'embed',
      error: 'internal',
      now_ms: now,
    });
    const [failure] = await store.listWorkFailures({ stage: 'embed', limit: 1 });
    assert.equal(failure?.item_id, hub.item_id);
    assert.equal(failure?.last_error, 'internal');
    assert.equal(failure?.attempts, 1);
  },
  clearWorkFailure: async (store, hub) => {
    await store.clearWorkFailure(hub.item_id, 'embed');
    assert.deepEqual(await store.listWorkFailures({ stage: 'embed' }), []);
  },
  recordChange: async (store, hub) => {
    const change = await recordChange(store, hub);
    assert.deepEqual(await store.getChange(change.id), change);
  },
  markChangeUndone: async (store, hub) => {
    const change = await recordChange(store, hub);
    await store.markChangeUndone(change.id, now);
    assert.equal((await store.getChange(change.id))?.undone_at, now);
  },
  recordSpending: async (store) => {
    await store.recordSpending({
      bucket: 'fixture',
      day_utc: '2026-12-09',
      cost_microusd: 17,
      units: 2,
    });
    const total = await store.getDailySpending('fixture', '2026-12-09');
    assert.equal(total.total_microusd, 17);
    assert.equal(total.total_units, 2);
  },
} satisfies Record<keyof typeof resolverInputWrites, Case>;

function recordChange(store: Store, hub: Hub) {
  return store.recordChange({
    actor,
    op: 'fixture',
    target_kind: 'item',
    target_id: hub.item_id,
    before_json: '{}',
    after_json: '{"flag":true}',
  });
}

function refuses(promise: Promise<unknown>, limit: RegExp) {
  return assert.rejects(promise, { name: 'RangeError', message: limit });
}

const reads = {
  inspectImportedItems: async (s, h) => {
    const key = {
      account_id: h.owner.id,
      source: h.owner.source,
      external_id: h.input.external_id,
    };
    const [row] = await s.inspectImportedItems([key]);
    assert.equal(row?.item_id, h.item_id);
    await refuses(
      s.inspectImportedItems(Array.from({ length: limits.STORE_PAGE_ROWS + 1 }, () => key)),
      /STORE_PAGE_ROWS/,
    );
  },
  getItem: async (s, h) => {
    assert.equal((await s.getItem(high, h.item_id))?.id, h.item_id);
  },
  explainItemLevel: async (s, h) => {
    assert.equal((await s.explainItemLevel(high, h.item_id))?.item_id, h.item_id);
  },
  getItems: async (s, h) => {
    assert.equal((await s.getItems(high, [h.item_id])).length, 1);
    await refuses(
      s.getItems(high, [h.item_id, ...Array.from({ length: size }, (_, i) => `fanout-${i}`)]),
      /TOTAL_MATCHING_CAP/,
    );
  },
  listItems: async (s) => {
    assert.equal((await s.listItems(high, { limit: 2 })).items.length, 2);
    await refuses(s.listItems(high, { limit: size }), /LIST_MAX_LIMIT/);
  },
  listConversations: async (s) => {
    assert.equal((await s.listConversations(high, { limit: 2 })).conversations.length, 2);
    await refuses(s.listConversations(high, { limit: size }), /LIST_MAX_LIMIT/);
  },
  listFolders: async (s) => {
    assert.equal((await s.listFolders(high, { limit: 2 })).folders.length, 2);
    await refuses(s.listFolders(high, { limit: size }), /LIST_MAX_LIMIT/);
  },
  countItems: async (s, h) => {
    assert.equal((await s.countItems(high, { conversation_id: h.room.id })).exact_count, size + 2);
  },
  getConversationWindow: async (s, h) => {
    assert.equal((await s.getConversationWindow(high, h.room.id, 2)).length, 2);
    await refuses(s.getConversationWindow(high, h.room.id, size), /READ_MAX_WINDOW_MESSAGES/);
  },
  getChunksForItem: async (s, h) => {
    assert.equal((await s.getChunksForItem(high, h.item_id, { limit: 2 })).length, 2);
    await refuses(s.getChunksForItem(high, h.item_id, { limit: size }), /LIST_MAX_LIMIT/);
  },
  searchFts: async (s, h) => {
    assert.equal((await s.searchFts(high, { query: h.input.body_text, limit: 2 })).hits.length, 2);
    await refuses(
      s.searchFts(high, { query: h.input.body_text, limit: size }),
      /SEARCH_MAX_LIMIT|SEARCH_FTS_CANDIDATES/,
    );
  },
  searchVectors: async (s) => {
    assert.equal((await s.searchVectors(high, { vector, limit: 2 })).hits.length, 2);
    await refuses(
      s.searchVectors(high, { vector, limit: size }),
      /SEARCH_MAX_LIMIT|SEARCH_VECTOR_CANDIDATES/,
    );
  },
  searchTitles: async (s) => {
    assert.deepEqual((await s.searchTitles(high, { query: 'missing', limit: 2 })).hits, []);
    await refuses(s.searchTitles(high, { query: 'missing', limit: size }), /SEARCH_FTS_CANDIDATES/);
  },
  countSearchMatches: async (s, h) => {
    const count = await s.countSearchMatches(high, { query: h.input.body_text });
    assert.ok(count.total_matching !== 0);
  },
  searchNames: async (s) => {
    assert.ok((await s.searchNames(high, 'fanout', 2)).length <= 2);
    await refuses(s.searchNames(high, 'fanout', size), /LIST_MAX_LIMIT|SEARCH_MAX_LIMIT/);
  },
  getReplyEdges: async (s, h) => {
    assert.equal((await s.getReplyEdges(high, [h.item_id], 1)).length, 2);
    await refuses(s.getReplyEdges(high, [h.item_id], 2), /TOTAL_MATCHING_CAP/);
  },
  getItemAttachments: async (s, h) => {
    const attachment = (await s.getItemAttachments(high, [h.item_id])).get(h.item_id);
    assert.equal(attachment?.attachment_count, size);
    assert.equal(attachment?.attachments.length, 2);
    await refuses(
      s.getItemAttachments(
        high,
        Array.from({ length: size }, () => h.item_id),
      ),
      /LIST_MAX_LIMIT/,
    );
  },
  getCoverageStats: async (s, h) => {
    const stale = await Promise.all(
      Array.from({ length: size }, (_, i) => account(s, `stale-${i}`)),
    );
    for (const row of stale) await s.updateAccountHealth(row.id, { status: 'stale' });
    const coverage = await s.getCoverageStats(high, { source: h.owner.source });
    assert.deepEqual(
      new Set(coverage.stale_accounts.map(({ account_id }) => account_id)),
      new Set(stale.map(({ id }) => id)),
    );
  },
  getCoverageStatsForItems: async (s, h) => {
    const coverage = await s.getCoverageStatsForItems(high, [h.item_id]);
    assert.ok(coverage.searched_sources.length >= 1);
    await refuses(
      s.getCoverageStatsForItems(
        high,
        Array.from({ length: size }, (_, i) => `item-${i}`),
      ),
      /LIST_MAX_LIMIT/,
    );
  },
  getAccount: async (s, h) => {
    assert.equal((await s.getAccount(h.owner.id))?.id, h.owner.id);
  },
  listAccounts: async (s) => {
    for (let i = 0; i < size; i++) await account(s, `account-${i}`);
    assert.equal((await s.listAccounts()).length, size + 1);
  },
  findConversation: async (s, h) => {
    assert.equal((await s.findConversation(h.owner.id, 'hub-chat'))?.id, h.room.id);
    assert.equal((await s.findConversation(h.owner.id, `fanout-${size - 1}`))?.id, h.room.id);
  },
  findIdentity: async (s, h) => {
    assert.equal(
      (await s.findIdentity({ kind: 'handle', value_norm: 'fanout-0', source: h.owner.source }))
        ?.person_id,
      h.person.id,
    );
  },
  getPersonWithIdentities: (s, h) =>
    refuses(s.getPersonWithIdentities(h.person.id), /TOTAL_MATCHING_CAP/),
  findPeopleByQuery: async (s) => {
    assert.equal((await s.findPeopleByQuery('fanout', 2)).length, 2);
    assert.ok((await s.findPeopleByQuery('fanout', size)).length <= size);
  },
  listPeopleExclusions: (s, h) =>
    refuses(s.listPeopleExclusions(h.person.id), /TOTAL_MATCHING_CAP/),
  checkOwnerRuleChange: async (s, h) => {
    assert.deepEqual(await s.checkOwnerRuleChange({ kind: 'set_rule', rule: fixtureRule(h) }), {
      found: true,
      lowers: false,
    });
  },
  listOwnerRules: async (s) => {
    const expected = Array.from({ length: size }, (_, i) => [
      `fanout-${i}`,
      `about-fanout-${i}`,
    ]).flat();
    assert.deepEqual(new Set((await walkRules(s, null)).map(({ id }) => id)), new Set(expected));
  },
  getActiveIndexVersion: async (s) => {
    assert.equal(await s.getActiveIndexVersion(), indexVersion);
  },
  nextPendingWork: async (s) => {
    assert.equal((await s.nextPendingWork('extract', { limit: 2, now_ms: now })).length, 2);
    assert.equal((await s.nextPendingWork('extract', { limit: size, now_ms: now })).length, size);
  },
  listWorkFailures: async (s) => {
    assert.equal((await s.listWorkFailures({ limit: 2 })).length, 2);
    await refuses(s.listWorkFailures({ limit: size }), /LIST_MAX_LIMIT/);
  },
  getChange: async (s) => {
    assert.equal(await s.getChange('unknown'), null);
  },
  getLatestUndoableChange: async (s) => {
    assert.equal(await s.getLatestUndoableChange(), null);
  },
  listChanges: async (s) => {
    assert.deepEqual(await s.listChanges(2), []);
    assert.deepEqual(await s.listChanges(size), []);
  },
  getDailySpending: async (s) => {
    assert.equal((await s.getDailySpending('fixture', '2026-12-09')).total_microusd, 0);
  },
  listSpending: async (s) => {
    assert.deepEqual(await s.listSpending({ limit: 2 }), []);
    assert.deepEqual(await s.listSpending({ limit: size }), []);
  },
} satisfies Partial<Record<Exclude<keyof Store, keyof typeof resolverInputWrites>, Case>>;

const cases: Record<Exclude<keyof Store, 'close'>, Case> = { ...writes, ...reads };

for (const name of STORE_CONTRACT_METHODS) {
  if (name === 'close') continue; // Each case exercises it in finally.
  const check = cases[name as keyof typeof cases];
  test(`rule 8: ${name} with a full synthetic archive`, async () => {
    assert.ok(check, `missing case for ${name}`);
    await withTempDir('l1-caller-bounds-', async (dir) => {
      const store = await openStore(dir, { ...deps, limits });
      try {
        const hub = await makeHub(store);
        const db = await fixtureDb(dir, limits);
        try {
          plantFanout(db, hub, size);
          verifyFanout(
            db,
            {
              items: hub.item_id,
              conversations: hub.room.id,
              folders: hub.folder.id,
              people: hub.person.id,
            },
            size,
          );
        } finally {
          db.close();
        }
        await store.setActiveIndexVersion(indexVersion);
        await check(store, hub, dir);
      } finally {
        await store.close();
      }
    });
  });
}
