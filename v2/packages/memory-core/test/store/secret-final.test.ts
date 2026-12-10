import { strict as assert } from 'node:assert';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from '../../../../testkit.ts';
import { accountHelperFolder, accountOriginalPath } from '../../src/account-files.ts';
import type {
  Store,
  UpsertItemInput,
  UpsertItemResult,
  UpsertOwnerRuleInput,
} from '../../src/contracts/store.ts';
import {
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  secureUnitKey,
  type ExtractErrorCode,
} from '../../src/types.ts';
import type { SqliteDatabase } from '../../src/store/driver.ts';
import {
  assertEnded,
  assertSettled,
  at,
  checkItemSchema,
  chunk,
  filesWithMarkers,
  indexVersion,
  itemRow,
  limit,
  marker,
  payload,
  source,
  vector,
  withEndedItemStore,
} from './ended-item-fixture.ts';

const actor = 'owner_dashboard';
const options = { actor, op: 'fixture rule', nowMs: at, tap: 'given' } as const;

function rule(target_kind: UpsertOwnerRuleInput['target_kind'], target_id: string) {
  return {
    target_kind,
    target_id,
    tier: LEVEL_SECRET,
    rule_kind: 'tier',
    source_origin: 'dashboard',
  } as const;
}

async function seed(store: Store, token: string) {
  const account = await store.upsertAccount({
    source,
    external_account_id: 'account',
    display_name: 'Fixture',
  });
  const conversation = await store.upsertConversation({
    account_id: account.id,
    external_id: 'chat',
    kind: 'group',
    title: 'Fixture chat',
  });
  const folder = await store.upsertFolder({
    account_id: account.id,
    external_id: 'folder',
    grouping_kind: 'folder',
    name: 'Fixture folder',
  });
  const otherFolder = await store.upsertFolder({
    account_id: account.id,
    external_id: 'other-folder',
    grouping_kind: 'folder',
    name: 'Other folder',
  });
  const person = await store.upsertPerson({ display_name: 'Sender' });
  const into = await store.upsertPerson({ display_name: 'Other sender' });
  const sender = await store.upsertIdentity({
    person_id: person.id,
    kind: 'handle',
    value_norm: 'fixture-sender',
    source,
    link_reason: 'explicit_link',
  });
  const other = await store.upsertItem({
    account_id: account.id,
    external_id: 'other',
    source,
    media_kind: 'text',
    conversation_id: conversation.id,
    body_text: 'Unrelated fixture',
    saved_at: at,
  });
  await store.setActiveIndexVersion(indexVersion);
  const fields = payload(token);
  const input = {
    ...fields,
    account_id: account.id,
    external_id: 'subject',
    source,
    part: 'default',
    media_kind: 'text',
    saved_at: at,
    authored_at: at,
    folder_ids: [folder.id],
    conversation_id: conversation.id,
    sender_identity_id: sender.id,
    people: [{ person_id: person.id, role: 'sender' }],
    reply_to_external_ids: ['other'],
    chunks: [chunk(token, fields.body_text!)],
  } satisfies UpsertItemInput;
  return { input, conversation, folder, otherFolder, person, into, other, account };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

function membership(
  store: Store,
  fixture: Fixture,
  externalId: string,
  listing: string,
  include: boolean,
) {
  return store.applyFolderMembers({
    account_id: fixture.account.id,
    folder_external_id: externalId,
    part: 'default',
    item_external_ids: include ? [fixture.input.external_id] : [],
    listing,
    last: true,
  });
}

const scopes = [
  createPrivateReadScope('ended-item'),
  createMetadataReadScope('ended-item'),
  createElevatedReadScope({
    maxLevel: LEVEL_SECURE,
    callerId: 'ended-item',
    reason: 'Read synthetic fixture',
  }),
];

async function assertHidden(store: Store, fixture: Fixture, id: string, tokens: readonly string[]) {
  const itemUnit = secureUnitKey({ id, conversation_id: fixture.conversation.id });
  const constrainedScopes = [new Set<string>(), new Set([itemUnit])].map((secureUnits) =>
    createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'ended-item',
      reason: 'Read one synthetic unit',
      secureUnits,
    }),
  );
  for (const scope of [...scopes, ...constrainedScopes]) {
    assert.ok((await store.getItem(scope, id)) === null, 'getItem exposed an ended row');
    assert.deepEqual(await store.getItems(scope, [id]), []);
    assert.deepEqual(await store.getChunksForItem(scope, id, { limit }), []);
    assert.equal((await store.searchVectors(scope, { vector, limit })).hits.length, 0);
    const ids = [id, fixture.other.item_id];
    const reads = [
      await store.listItems(scope, { limit }),
      await store.listConversations(scope, { limit }),
      await store.listFolders(scope, { limit }),
      await store.getConversationWindow(scope, fixture.conversation.id, limit),
      [...(await store.getItemAttachments(scope, ids))],
      await store.getReplyEdges(scope, ids, limit),
    ];
    const other = await store.getItem(scope, fixture.other.item_id);
    assert.equal((await store.countItems(scope, {})).exact_count, other ? 1 : 0);
    const coverage = await store.getCoverageStats(scope);
    assert.equal(coverage.parked_failure_count, 0);
    assert.equal(coverage.partial_extract_count, 0);
    const result = JSON.stringify(reads);
    assert.ok(!result.includes(id), 'a scoped read returned the ended item id');
    for (const query of tokens) {
      assert.deepEqual((await store.searchFts(scope, { query, limit })).hits, []);
      assert.deepEqual((await store.searchTitles(scope, { query, limit })).hits, []);
      assert.deepEqual(await store.searchNames(scope, query, limit), []);
      assert.equal((await store.countSearchMatches(scope, { query })).total_matching, 0);
      assert.ok(!result.includes(query), 'a scoped read returned a marker');
    }
  }
}

function assertNoIndexMatches(db: SqliteDatabase, tokens: readonly string[]) {
  for (const token of tokens) {
    for (const table of ['chunks_fts', 'names_trigram_fts']) {
      const match = db
        .prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ? LIMIT 1`)
        .get(token);
      assert.equal(match, undefined, `${table} still matches an ended item's marker`);
    }
  }
}

function expectedReceipt(row: Record<string, unknown>, id: string) {
  return {
    item_id: id,
    tier: LEVEL_SECRET,
    tier_source: row.tier_source,
    saved_at: row.saved_at,
    body_hash: null,
    screened_hash: null,
    secret_detected: false,
    created: false,
    body_changed: false,
    chunks_replaced: false,
    purged_derived: false,
    original: null,
  };
}

test('A42 Final audit 278: a rule is removed and an edit appends to Secret text', async () => {
  await withEndedItemStore(async ({ store, db, dir }) => {
    const original = marker();
    const appended = marker();
    const fixture = await seed(store, original);
    const { item_id: id } = await store.upsertItem(fixture.input);
    const { rule: saved } = await store.upsertOwnerRule(rule('item', id));
    assert.equal(itemRow(db, id).tier, LEVEL_SECRET, 'rule must first make it Secret');
    assert.equal((await store.deleteOwnerRule(saved.id)).deleted, true);
    assert.equal(itemRow(db, id).tier, LEVEL_SECRET, 'removing the rule must leave it Secret');

    const receipt = await store.upsertItem({
      ...fixture.input,
      chunks: undefined,
      message_kind: 'edit',
      body_text: `${fixture.input.body_text} ${appended}`,
      body_hash: `hash-${appended}`,
    });
    assert.equal(receipt.tier, LEVEL_SECRET, 'the appended edit must leave the item Secret');
    assertEnded(db, id, 'secret');
    await assertHidden(store, fixture, id, [original, appended]);
    await assertSettled(store, dir, [original, appended]);
  });
});

test('A42 Every column: the applied schema accounts for each item column and item reference', async () => {
  await withEndedItemStore(async ({ db, store }) => {
    checkItemSchema(db);
    const token = marker();
    const fixture = await seed(store, token);
    const { item_id: id } = await store.upsertItem({
      ...fixture.input,
      extract_error: 'unsupported',
    });
    const row = itemRow(db, id);
    assert.equal(row.extract_error, 'unsupported');
    assert.equal(row.body_hash, fixture.input.body_hash);
    await store.upsertOwnerRule(rule('item', id));
    assertEnded(db, id, 'secret');
  });
});

const roads = [
  'first write screen',
  'updated write screen',
  'edit screen',
  'extract screen',
  'rescreen',
  'item',
  'conversation',
  'folder',
  'person',
  'account',
  'source',
  'folder membership',
  'import',
] as const;
type Road = (typeof roads)[number];

async function makeSecret(
  road: Road,
  store: Store,
  fixture: Fixture,
  token: string,
  screenFor: (marker: string) => void,
) {
  const { input, account, conversation, folder, person, otherFolder } = fixture;
  if (road === 'first write screen') {
    screenFor(token);
    return { id: (await store.upsertItem(input)).item_id };
  }
  if (road === 'import') {
    const receipt = await store.importSettledItem({
      ...input,
      settled_tier: LEVEL_SECRET,
      settled_tier_source: 'manual',
      tier_model: token,
      judge_version: token,
      judged_hash: token,
      screened_hash: token,
    });
    return { id: receipt.item_id };
  }
  const { item_id: id } = await store.upsertItem(input);
  await store.recordJudgeVerdict({
    item_id: id,
    judged_hash: input.body_hash!,
    level: LEVEL_PRIVATE,
    judge_version: token,
    model: token,
  });
  await store.recordWorkFailure({ item_id: id, stage: 'embed', error: 'internal', now_ms: at });
  if (road === 'edit screen' || road === 'updated write screen' || road === 'extract screen') {
    const next = `${token}new`;
    screenFor(next);
    const body = `${input.body_text} ${next}`;
    if (road !== 'extract screen') {
      await store.upsertItem({
        ...input,
        message_kind: road === 'edit screen' ? 'edit' : 'message',
        body_text: body,
        body_hash: next,
        chunks: [chunk(next, body)],
      });
    } else {
      await store.recordExtractResult({
        item_id: id,
        body_text: body,
        body_hash: next,
        extract_status: 'ready',
        extract_model: next,
        chunks: [chunk(next, body)],
      });
    }
    return { id };
  }
  if (road === 'rescreen') {
    screenFor(token);
    await store.rescreenItem(id);
    return { id };
  }
  if (road === 'folder membership') {
    const { rule: saved } = await store.upsertOwnerRule(rule('folder', otherFolder.id));
    await membership(store, fixture, otherFolder.external_id, 'promotion', true);
    return { id, ruleId: saved.id };
  }
  const targets = {
    item: id,
    conversation: conversation.id,
    folder: folder.id,
    person: person.id,
    account: account.id,
    source,
  };
  const { rule: saved } = await store.upsertOwnerRule(rule(road, targets[road]));
  return { id, ruleId: saved.id };
}

type Step = { name: string; run: () => Promise<unknown> };

function finalWrites(
  store: Store,
  fixture: Fixture,
  id: string,
  before: Record<string, unknown>,
  tokens: string[],
  screenCalls: () => number,
): Step[] {
  const { input } = fixture;
  const receipt = expectedReceipt(before, id);
  const importReceipt = { ...receipt, kept_by_rule: null };
  function fresh() {
    const token = marker();
    tokens.push(token);
    const fields = payload(token);
    return { token, fields, chunks: [chunk(token, fields.body_text!)] };
  }
  async function noWrite(action: () => Promise<UpsertItemResult>, expected = receipt) {
    const calls = screenCalls();
    assert.deepEqual(await action(), expected);
    assert.equal(screenCalls(), calls, 'a Secret write ran the screen');
  }
  async function refused(action: () => Promise<{ applied: boolean }>) {
    const calls = screenCalls();
    assert.equal((await action()).applied, false);
    assert.equal(screenCalls(), calls, 'a Secret write ran the screen');
  }
  function changed() {
    const { token, fields, chunks } = fresh();
    return {
      ...input,
      ...fields,
      chunks,
      reply_to_external_ids: [token],
      saved_at: at + 1,
      extract_error: token as ExtractErrorCode,
    };
  }
  return [
    { name: 'same delivery', run: () => noWrite(() => store.upsertItem(input)) },
    { name: 'new delivery', run: () => noWrite(() => store.upsertItem(changed())) },
    {
      name: 'edit',
      run: () => noWrite(() => store.upsertItem({ ...changed(), message_kind: 'edit' })),
    },
    ...(['ready', 'skipped', 'failed'] as const).map((extract_status) => ({
      name: `extract ${extract_status}`,
      run: () =>
        noWrite(() => {
          const { token, fields, chunks } = fresh();
          return store.recordExtractResult({
            item_id: id,
            extract_status,
            body_text: fields.body_text,
            body_hash: fields.body_hash,
            extract_model: token,
            extract_error: token as ExtractErrorCode,
            chunks,
          });
        }),
    })),
    {
      name: 'import',
      run: () =>
        noWrite(() => {
          const delivery = changed();
          const token = tokens.at(-1)!;
          return store.importSettledItem({
            ...delivery,
            settled_tier: LEVEL_PRIVATE,
            settled_tier_source: 'judge',
            tier_model: token,
            judge_version: token,
            judged_hash: token,
            screened_hash: token,
          });
        }, importReceipt),
    },
    {
      name: 'chunks',
      run: () =>
        refused(() => {
          const { chunks, token } = fresh();
          return store.replaceChunks({ item_id: id, expected_body_hash: token, chunks });
        }),
    },
    {
      name: 'verdict',
      run: () =>
        refused(() => {
          const { token } = fresh();
          return store.recordJudgeVerdict({
            item_id: id,
            judged_hash: token,
            level: LEVEL_PRIVATE,
            judge_version: token,
            model: token,
          });
        }),
    },
    { name: 'rescreen', run: () => refused(() => store.rescreenItem(id)) },
    {
      name: 'removal',
      run: () =>
        noWrite(() => store.upsertItem({ ...changed(), status: 'deleted', deleted_at: at + 2 })),
    },
    {
      name: 'delivery again',
      run: () => noWrite(() => store.upsertItem({ ...changed(), status: 'live' })),
    },
  ];
}

function ruleAndMembershipWrites(
  store: Store,
  fixture: Fixture,
  ruleId: string,
  id: string,
): Step[] {
  let undoId: string | undefined;
  return [
    {
      name: 'lift and record undo',
      run: async () => {
        const lifted = await store.deleteOwnerRule(ruleId, { actor, op: 'delete_owner_rule' });
        assert.equal(lifted.deleted, true);
        undoId = lifted.change_id;
        assert.ok(undoId);
      },
    },
    {
      name: 'undo the lift',
      run: async () => {
        assert.ok(undoId);
        assert.equal((await store.undoOwnerRuleChange(undoId, at + 3)).undone, true);
      },
    },
    {
      name: 'raise item rule',
      run: async () => {
        await store.upsertOwnerRule(rule('item', id));
      },
    },
    {
      name: 'lower with a tap',
      run: async () => {
        const result = await store.applyOwnerRuleChange(
          { kind: 'set_rule', rule: { ...rule('item', id), tier: LEVEL_PRIVATE } },
          options,
        );
        assert.equal(result.status, 'applied');
      },
    },
    {
      name: 'join people',
      run: async () => {
        assert.equal(
          (await store.joinPeople(fixture.person.id, fixture.into.id, 'explicit_link')).status,
          'joined',
        );
      },
    },
    {
      name: 'gain folder',
      run: () => membership(store, fixture, fixture.otherFolder.external_id, 'later-in', true),
    },
    {
      name: 'leave folder',
      run: () => membership(store, fixture, fixture.otherFolder.external_id, 'later-out', false),
    },
  ];
}

for (const [offset, road] of roads.entries()) {
  test(`A42 Final: ${road} stays Secret through generated writes`, async () => {
    await withEndedItemStore(async ({ dir, store, db, screenFor, screenCalls }) => {
      const token = marker();
      const tokens = [token];
      const fixture = await seed(store, token);
      const { id, ruleId } = await makeSecret(road, store, fixture, token, screenFor);
      const before = itemRow(db, id);
      assert.equal(before.tier, LEVEL_SECRET, `${road} must make the item Secret`);
      const failures: string[] = [];
      async function check(door: string, action: () => unknown | Promise<unknown>) {
        try {
          await action();
        } catch (error) {
          failures.push(`${door}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      async function invariant(door: string) {
        await check(door, () => assertEnded(db, id, 'secret'));
        await check(`${door} reads`, () => assertHidden(store, fixture, id, tokens));
        await check(`${door} indexes`, () => assertNoIndexMatches(db, tokens));
      }
      await invariant(road);
      await check(`${road} settled bytes`, () => assertSettled(store, dir, tokens));
      const tracked = ruleId ?? (await store.upsertOwnerRule(rule('item', id))).rule.id;
      if (ruleId === undefined) await invariant('add a rule to the ended row');
      const writes = finalWrites(store, fixture, id, before, tokens, screenCalls);
      const changes = ruleAndMembershipWrites(store, fixture, tracked, id);
      // Rotate item writes across roads and interleave changes while preserving their dependencies.
      // Removal and redelivery are the last two writes and always run in that order.
      const independent = writes.slice(0, -2);
      const rotation = offset % independent.length;
      const rotated = [...independent.slice(rotation), ...independent.slice(0, rotation)];
      const sequence = rotated.flatMap((step, index) =>
        changes[index] ? [changes[index], step] : [step],
      );
      sequence.push(...writes.slice(-2));
      for (const step of sequence) {
        await check(step.name, step.run);
        await invariant(step.name);
      }
      await check('settled bytes after all writes', () => assertSettled(store, dir, tokens));
      assert.equal(failures.length, 0, failures.join('\n'));
    });
  });
}

test('A42 Final: a placed original and the indexed payload disappear on promotion', async () => {
  await withEndedItemStore(async ({ store, db, dir }) => {
    const token = marker();
    const fixture = await seed(store, token);
    const { item_id: id } = await store.upsertItem({
      ...fixture.input,
      original: { kind: 'local', mime_type: 'text/plain', filename: token },
    });
    const staging = accountHelperFolder(dir, fixture.account.id);
    const destination = accountOriginalPath(dir, fixture.account.id, id);
    await mkdir(staging, { recursive: true });
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(join(staging, 'fixture.txt'), token);
    assert.equal(await store.placeOriginal({ item_id: id, helper_rel: 'fixture.txt' }), 'placed');
    assert.ok(
      (await filesWithMarkers(dir, [token])).some((hit) =>
        hit.startsWith(destination.slice(dir.length + 1) + ' '),
      ),
    );
    await store.upsertOwnerRule(rule('item', id));
    assertEnded(db, id, 'secret');
    await assertSettled(store, dir, [token]);
  });
});
