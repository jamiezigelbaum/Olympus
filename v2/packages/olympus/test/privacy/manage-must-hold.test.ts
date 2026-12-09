import { expect, test, withTempDir } from '../../../../testkit.ts';
import {
  type CallerContext,
  type ItemLevelReason,
  type Limits,
  type OpenStore,
  type OwnerRule,
  type OwnerRuleChange,
  type OwnerRuleTargetKind,
  type ReadScope,
  type Store,
  type UpsertItemInput,
  createElevatedReadScope,
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
} from '../../../memory-core/src/index.ts';
import {
  EngineApiError,
  type ManageExecutor,
  type OwnerRuleWriter,
  type TapProof,
} from '../../src/contracts.ts';
import type { ManageOperation } from '../../src/engine/api-types.ts';
import { createPrivacyExecutor } from '../../src/privacy/index.ts';

const source = 'synthetic-source';
const secretMarker = 'SYNTHETIC_SCREEN_MATCH';
const caller: CallerContext = {
  session_id: 'fixture-owner-session',
  session_kind: 'owner_dm',
  sender_is_owner: true,
  supports_direct_send: true,
  approval_channel: 'openclaw_card',
  surface: 'openclaw',
  surface_token_id: 'fixture-owner-token',
  is_secure_model_agent: false,
};
type Fixture = {
  store: Store;
  reader: Store;
  scope: ReadScope;
  accountId: string;
  manage: (operation: ManageOperation, proof?: TapProof) => ReturnType<ManageExecutor['execute']>;
  submitted: OwnerRuleChange[];
  appliedChangeIds: string[];
  limits: Limits;
};

type StoreOptions = {
  limits?: Limits;
  onSlowSql?: Parameters<OpenStore>[1]['onSlowSql'];
  wrapStore?: (store: Store) => Store;
};

async function withPrivacy(run: (fixture: Fixture) => Promise<void>, options: StoreOptions = {}) {
  const { openStore } = await import('@olympus/memory-core/store');
  await withTempDir('olympus-privacy-', async (dir) => {
    const deps: Parameters<OpenStore>[1] = {
      limits: options.limits ?? DEFAULT_LIMITS,
      ...(options.onSlowSql ? { onSlowSql: options.onSlowSql } : {}),
      secretScreen: {
        rulesVersion: 'fixture-screen',
        screen({ body_text, title, metadata }) {
          return {
            secret_detected: body_text?.includes(secretMarker) ?? false,
            masked_title: title,
            masked_metadata: metadata,
            rules_version: 'fixture-screen',
          };
        },
      },
    };
    const store = await openStore(dir, deps);
    try {
      const account = await store.upsertAccount({
        source,
        external_account_id: 'fixture-account',
        display_name: 'Fixture account',
      });
      const reader = await openStore(dir, {
        limits: deps.limits,
        secretScreen: deps.secretScreen,
        readonly: true,
      });
      try {
        const scope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: caller.surface_token_id,
          reason: 'Fixture owner',
        });
        const submitted: OwnerRuleChange[] = [];
        const appliedChangeIds: string[] = [];
        let tap: TapProof = 'none';
        // Stand in for the gate's writer. All rule, item and audit writes use the real Store.
        const ruleWriter: OwnerRuleWriter = {
          async apply(change, owner) {
            expect(owner).toEqual(caller);
            expect(tap).not.toBe('check');
            submitted.push(change);
            const result = await store.applyOwnerRuleChange(change, {
              tap: tap === 'given' ? 'given' : 'none',
              actor: 'owner_agent',
              op: change.kind,
              nowMs: Date.now(),
            });
            if (result.status === 'needs_tap') {
              return { status: 'needs_approval', approval_id: 'fixture-approval' };
            }
            if (result.status === 'not_found') {
              return { status: 'refused', reason: 'Not found' };
            }
            appliedChangeIds.push(result.change_id);
            return result;
          },
        };
        const executorDeps = {
          store: options.wrapStore?.(store) ?? store,
          ruleWriter,
          readScope: scope,
          limits: deps.limits,
        };
        const executor = createPrivacyExecutor(executorDeps);
        async function manage(operation: ManageOperation, proof: TapProof = 'none') {
          expect(executor.handles(operation)).toBe(true);
          tap = proof;
          return executor.execute(operation, caller, proof);
        }
        await run({
          store,
          reader,
          scope,
          accountId: account.id,
          manage,
          submitted,
          appliedChangeIds,
          limits: deps.limits,
        });
      } finally {
        await reader.close();
      }
    } finally {
      await store.close();
    }
  });
}

function setRule(target_kind: OwnerRuleTargetKind, target_id: string, level: UpsertLevel) {
  return { action: 'privacy', op: 'set_rule', target_kind, target_id, level } as const;
}

type UpsertLevel = typeof LEVEL_PRIVATE | typeof LEVEL_SECURE;

function setItem(item_id: string, level: UpsertLevel) {
  return { action: 'privacy', op: 'set_item_level', item_id, level } as const;
}

function inspect(item_id: string) {
  return { action: 'privacy', op: 'inspect_item', item_id } as const;
}

async function folder(f: Fixture, name: string) {
  const row = await f.store.upsertFolder({
    account_id: f.accountId,
    external_id: name,
    grouping_kind: 'folder',
    name,
  });
  return row.id;
}

async function seedItem(
  f: Fixture,
  name: string,
  fields: Partial<UpsertItemInput> = {},
  judgedLevel?: UpsertLevel,
) {
  const input = {
    account_id: f.accountId,
    source,
    external_id: name,
    media_kind: 'text',
    title: name,
    body_text: 'Fixture body',
    body_hash: `hash-${name}`,
    extract_status: 'ready',
    ...fields,
  } satisfies UpsertItemInput;
  const row = await f.store.upsertItem(input);
  if (judgedLevel !== undefined) {
    const verdict = await f.store.recordJudgeVerdict({
      item_id: row.item_id,
      judged_hash: input.body_hash!,
      level: judgedLevel,
      judge_version: 'fixture-version',
      model: 'fixture-judge',
    });
    expect(verdict.applied).toBe(true);
  }
  return row;
}

async function readRules(f: Fixture, filter: Parameters<Store['listOwnerRules']>[0] = null) {
  const page = await f.reader.listOwnerRules(filter, { limit: f.limits.STORE_PAGE_ROWS });
  expect(page.next_cursor).toBeNull();
  return page.rules;
}

async function itemRow(f: Fixture, id: string) {
  return f.reader.getItem(f.scope, id);
}

function completed(result: Awaited<ReturnType<Fixture['manage']>>) {
  if (result.status !== 'settled' || result.outcome.status !== 'done') {
    throw new Error('Expected a completed management operation');
  }
  return result.outcome;
}

function changeId(result: Awaited<ReturnType<Fixture['manage']>>): string {
  const outcome = completed(result);
  if (outcome.action !== 'privacy' || !outcome.change_id) {
    throw new Error('Expected a privacy change receipt');
  }
  return outcome.change_id;
}

function privacyOutcome(result: Awaited<ReturnType<Fixture['manage']>>) {
  const outcome = completed(result);
  if (outcome.action !== 'privacy') {
    throw new Error('Expected a privacy outcome');
  }
  return outcome;
}

async function notFound(f: Fixture, operation: ManageOperation) {
  const result = await f.manage(operation).catch((error: unknown) => error);
  expect(result instanceof EngineApiError && result.code).toBe('not_found');
}

test('must-hold: the narrowest owner rule wins', async () => {
  await withPrivacy(async (f) => {
    const folderId = await folder(f, 'Garden plans');
    const item = await seedItem(f, 'Notice', { folder_ids: [folderId] }, LEVEL_PRIVATE);
    completed(await f.manage(setRule('source', source, LEVEL_SECURE)));
    expect((await itemRow(f, item.item_id))?.tier).toBe(LEVEL_SECURE);
    completed(await f.manage(setRule('folder', folderId, LEVEL_PRIVATE), 'given'));
    expect((await itemRow(f, item.item_id))?.tier).toBe(LEVEL_PRIVATE);
    completed(await f.manage(setItem(item.item_id, LEVEL_SECURE)));
    expect((await itemRow(f, item.item_id))?.tier).toBe(LEVEL_SECURE);
  });
});

test('must-hold: conflicting groupings take the higher level', async () => {
  await withPrivacy(async (f) => {
    const first = await folder(f, 'Committee');
    const second = await folder(f, 'Finances');
    const item = await seedItem(f, 'Minutes', { folder_ids: [first, second] }, LEVEL_PRIVATE);
    completed(await f.manage(setRule('folder', second, LEVEL_SECURE)));
    completed(await f.manage(setRule('folder', first, LEVEL_PRIVATE), 'given'));
    const row = await itemRow(f, item.item_id);
    expect(row?.tier).toBe(LEVEL_SECURE);
    expect(row?.tier_source).toBe('owner_rule');
  });
});

test('must-hold: lowering without a tap writes nothing', async () => {
  await withPrivacy(async (f) => {
    const folderId = await folder(f, 'Banking');
    const item = await seedItem(f, 'Statement', { folder_ids: [folderId] }, LEVEL_SECURE);
    completed(await f.manage(setRule('folder', folderId, LEVEL_SECURE)));
    const rules = await readRules(f);
    const changes = await f.reader.listChanges();
    const before = await itemRow(f, item.item_id);
    const lower = setRule('folder', folderId, LEVEL_PRIVATE);
    expect((await f.manage(lower)).status).toBe('needs_tap');
    expect(await readRules(f)).toEqual(rules);
    expect(await f.reader.listChanges()).toEqual(changes);
    expect(await itemRow(f, item.item_id)).toEqual(before);
    completed(await f.manage(lower, 'given'));
    expect((await itemRow(f, item.item_id))?.tier).toBe(LEVEL_PRIVATE);
  });
});

test('must-hold: a rule raise commits the rule items and receipt together', async () => {
  let failReceiptWrite = false;
  const fault = new Error('injected receipt write failure');
  await withPrivacy(
    async (f) => {
      const folderId = await folder(f, 'Contracts');
      const fields = { folder_ids: [folderId] };
      const first = await seedItem(f, 'Draft', fields, LEVEL_PRIVATE);
      const second = await seedItem(f, 'Final', fields, LEVEL_PRIVATE);
      const raise = setRule('folder', folderId, LEVEL_SECURE);
      const before = await Promise.all([
        itemRow(f, first.item_id),
        itemRow(f, second.item_id),
        readRules(f),
        f.reader.listChanges(),
      ]);

      failReceiptWrite = true;
      try {
        expect(await f.manage(raise).catch((error: unknown) => error)).toBe(fault);
      } finally {
        failReceiptWrite = false;
      }
      expect(
        await Promise.all([
          itemRow(f, first.item_id),
          itemRow(f, second.item_id),
          readRules(f),
          f.reader.listChanges(),
        ]),
      ).toEqual(before);

      const reply = await f.manage(raise);
      const id = changeId(reply);
      const outcome = privacyOutcome(reply);
      expect(outcome.detail?.affected_item_count).toBe(2);
      expect(f.submitted).toHaveLength(2);
      expect(f.submitted[0]?.kind).toBe('set_rule');
      expect(f.appliedChangeIds).toEqual([id]);
      for (const item of [first, second]) {
        const row = await itemRow(f, item.item_id);
        expect(row?.tier).toBe(LEVEL_SECURE);
        expect(row?.tier_source).toBe('owner_rule');
      }
    },
    {
      limits: { ...DEFAULT_LIMITS, SLOW_SQL_LOG_MS: 0 },
      onSlowSql(name) {
        // The real store reports this statement inside the transaction, after updating the items.
        if (failReceiptWrite && name === 'rule_ins_change') throw fault;
      },
    },
  );
});

test('must-hold: a folder raise returns the committed count and receipt without an item list', async () => {
  await withPrivacy(async (f) => {
    const replies = [];
    for (const narrowerRule of [false, true]) {
      const folderId = await folder(f, narrowerRule ? 'Garden plans' : 'Garden minutes');
      const membership = { folder_ids: [folderId] };
      const schedule = await seedItem(f, `Schedule ${folderId}`, membership, LEVEL_PRIVATE);
      const minutes = await seedItem(f, `Minutes ${folderId}`, membership, LEVEL_PRIVATE);
      if (narrowerRule) {
        completed(await f.manage(setItem(schedule.item_id, LEVEL_PRIVATE), 'given'));
      }

      const reply = await f.manage(setRule('folder', folderId, LEVEL_SECURE));
      const outcome = privacyOutcome(reply);
      const id = changeId(reply);
      expect(outcome.detail?.affected_item_count).toBe(narrowerRule ? 1 : 2);
      expect(f.appliedChangeIds.at(-1)).toBe(id);
      expect(await f.reader.getChange(id)).toBeTruthy();
      expect((await itemRow(f, schedule.item_id))?.tier).toBe(
        narrowerRule ? LEVEL_PRIVATE : LEVEL_SECURE,
      );
      expect((await itemRow(f, minutes.item_id))?.tier).toBe(LEVEL_SECURE);
      replies.push(outcome);
    }
    for (const reply of replies) {
      expect(reply.detail?.affected_items).toBeUndefined();
    }
  });
});

test('must-hold: removing a rule returns its items to pending judgment', async () => {
  await withPrivacy(async (f) => {
    const folderId = await folder(f, 'Receipts');
    const item = await seedItem(f, 'Receipt', { folder_ids: [folderId] });
    completed(await f.manage(setRule('folder', folderId, LEVEL_SECURE)));
    const options = { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT, now_ms: Date.now() };
    expect(await f.reader.nextPendingWork('judge', options)).toEqual([]);
    const [rule] = await readRules(f);
    const remove = { action: 'privacy', op: 'remove_rule', rule_id: rule!.id } as const;
    const receipt = await f.reader.getChange(changeId(await f.manage(remove, 'given')));
    expect(receipt?.target_kind).toBe('owner_rule');
    expect(receipt?.target_id).toBe(rule?.id);
    expect(JSON.parse(receipt!.before_json)).toEqual(rule);
    expect(await readRules(f)).toEqual([]);
    expect((await itemRow(f, item.item_id))?.tier_source).toBe('pending');
    expect((await f.reader.nextPendingWork('judge', options)).map((row) => row.item_id)).toEqual([
      item.item_id,
    ]);
  });
});

test('must-hold: undo restores the prior level and marks the change after a tap', async () => {
  for (const selectById of [true, false]) {
    await withPrivacy(async (f) => {
      const folderId = await folder(f, 'Drafts');
      const item = await seedItem(f, 'Draft', { folder_ids: [folderId] }, LEVEL_PRIVATE);
      const id = changeId(await f.manage(setRule('folder', folderId, LEVEL_SECURE)));
      const operation = { action: 'undo', change_id: selectById ? id : undefined } as const;
      expect((await f.manage(operation)).status).toBe('needs_tap');
      expect((await f.reader.getChange(id))?.undone_at).toBeNull();
      expect((await itemRow(f, item.item_id))?.tier).toBe(LEVEL_SECURE);
      const result = completed(await f.manage(operation, 'given'));
      expect(result.action === 'undo' && result.undone_change_id).toBe(id);
      expect((await itemRow(f, item.item_id))?.tier).toBe(LEVEL_PRIVATE);
      expect(await readRules(f)).toEqual([]);
      expect((await f.reader.getChange(id))?.undone_at).toBeGreaterThan(0);
    });
  }
});

test('must-hold: even an approved rule cannot lower a screened Secret item', async () => {
  await withPrivacy(async (f) => {
    const folderId = await folder(f, 'Archive');
    const item = await seedItem(f, 'Screened note', {
      folder_ids: [folderId],
      body_text: secretMarker,
    });
    expect(item.tier).toBe(LEVEL_SECRET);
    completed(await f.manage(setRule('folder', folderId, LEVEL_PRIVATE), 'given'));
    expect(await itemRow(f, item.item_id)).toBeNull();
    const options = { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT, now_ms: Date.now() };
    expect(await f.reader.nextPendingWork('judge', options)).toEqual([]);
  });
});

test('must-hold: a parent item rule raises attachments and never lowers them', async () => {
  await withPrivacy(async (f) => {
    const parent = await seedItem(f, 'Letter', { media_kind: 'email' }, LEVEL_PRIVATE);
    const childFields = { media_kind: 'document', parent_item_id: parent.item_id } as const;
    const privateChild = await seedItem(f, 'Public appendix', childFields, LEVEL_PRIVATE);
    const secureChild = await seedItem(f, 'Restricted appendix', childFields, LEVEL_SECURE);
    completed(await f.manage(setItem(parent.item_id, LEVEL_SECURE)));
    expect((await itemRow(f, privateChild.item_id))?.tier).toBe(LEVEL_SECURE);
    expect((await itemRow(f, secureChild.item_id))?.tier).toBe(LEVEL_SECURE);
    completed(await f.manage(setItem(parent.item_id, LEVEL_PRIVATE), 'given'));
    expect((await itemRow(f, parent.item_id))?.tier).toBe(LEVEL_PRIVATE);
    expect((await itemRow(f, privateChild.item_id))?.tier).toBe(LEVEL_PRIVATE);
    expect((await itemRow(f, secureChild.item_id))?.tier).toBe(LEVEL_SECURE);
  });
});

async function expectDecidingRule(
  f: Fixture,
  itemId: string,
  rule: OwnerRuleTargetKind,
  targetId: string,
  level: UpsertLevel,
) {
  const outcome = privacyOutcome(await f.manage(inspect(itemId)));
  expect(outcome.detail?.level).toBe(level);
  const decidingRule = outcome.detail?.rule as OwnerRule | null | undefined;
  expect(decidingRule?.target_kind).toBe(rule);
  expect(decidingRule?.target_id).toBe(targetId);
  expect(decidingRule?.tier).toBe(level);
  return outcome;
}

test('must-hold: inspect_item reports the deciding rule and hides Secret or removed items', async () => {
  await withPrivacy(async (f) => {
    const folderId = await folder(f, 'Deciding folder');
    const visible = await seedItem(f, 'Visible item', { folder_ids: [folderId] });
    const secret = await seedItem(f, 'Screened item', { body_text: secretMarker });
    const removed = await seedItem(f, 'Removed item');
    await seedItem(f, 'Removed item', { status: 'deleted', deleted_at: Date.now() });
    completed(await f.manage(setRule('source', source, LEVEL_SECURE)));
    completed(await f.manage(setRule('folder', folderId, LEVEL_SECURE)));

    await notFound(f, inspect(secret.item_id));
    await notFound(f, inspect(removed.item_id));
    await notFound(f, inspect('missing-item'));
    const outcome = await expectDecidingRule(f, visible.item_id, 'folder', folderId, LEVEL_SECURE);
    expect(outcome.detail?.tier_source).toBe('owner_rule');
  });
});

test('must-hold: inspection reports the person rule despite the one-row limit', async () => {
  await withPrivacy(
    async (f) => {
      const recipient = await f.store.upsertPerson({ display_name: 'Garden treasurer' });
      const other = await f.store.upsertPerson({ display_name: 'Garden coordinator' });
      const saved_at = Date.now();
      const item = await seedItem(f, 'Treasurer note', {
        saved_at,
        people: [{ person_id: recipient.id, role: 'recipient' }],
      });
      const unrelatedFields = {
        saved_at,
        people: [{ person_id: other.id, role: 'recipient' }],
      } satisfies Partial<UpsertItemInput>;
      await seedItem(f, 'Garden opening', unrelatedFields);
      await seedItem(f, 'Garden closing', unrelatedFields);
      completed(await f.manage(setRule('account', f.accountId, LEVEL_SECURE)));
      completed(await f.manage(setRule('person', recipient.id, LEVEL_SECURE)));
      await expectDecidingRule(f, item.item_id, 'person', recipient.id, LEVEL_SECURE);
    },
    { limits: { ...DEFAULT_LIMITS, LIST_MAX_LIMIT: 1, STORE_PAGE_ROWS: 1 } },
  );
});

test('must-hold: inspection reports the nearest ancestor grouping rule', async () => {
  await withPrivacy(async (f) => {
    const outer = await f.store.upsertConversation({
      account_id: f.accountId,
      external_id: 'outer',
      kind: 'channel',
      title: 'Garden channel',
    });
    const parent = await f.store.upsertConversation({
      account_id: f.accountId,
      external_id: 'parent',
      kind: 'thread',
      title: 'Garden thread',
      parent_conversation_id: outer.id,
    });
    const child = await f.store.upsertConversation({
      account_id: f.accountId,
      external_id: 'child',
      kind: 'thread',
      title: 'Volunteer discussion',
      parent_conversation_id: parent.id,
    });
    const item = await seedItem(f, 'Volunteer note', { conversation_id: child.id });
    completed(await f.manage(setRule('conversation', outer.id, LEVEL_SECURE)));
    completed(await f.manage(setRule('conversation', parent.id, LEVEL_PRIVATE), 'given'));
    await expectDecidingRule(f, item.item_id, 'conversation', parent.id, LEVEL_PRIVATE);
  });
});

test('must-hold: inspection reports a higher ancestor item rule above its own rule', async () => {
  await withPrivacy(async (f) => {
    const parent = await seedItem(f, 'Agenda', { media_kind: 'email' });
    const child = await seedItem(f, 'Appendix', {
      media_kind: 'document',
      parent_item_id: parent.item_id,
    });
    completed(await f.manage(setItem(child.item_id, LEVEL_PRIVATE), 'given'));
    completed(await f.manage(setItem(parent.item_id, LEVEL_SECURE)));
    await expectDecidingRule(f, child.item_id, 'item', parent.item_id, LEVEL_SECURE);
  });
});

test('must-hold: inspection calls only explainItemLevel once', async () => {
  const reason: ItemLevelReason = {
    item_id: 'fixture-item',
    status: 'live',
    tier: LEVEL_PRIVATE,
    tier_source: 'judge',
    rule: null,
    tier_model: 'fixture-judge',
    judge_version: 'fixture-version',
  };
  const calls: Parameters<Store['explainItemLevel']>[] = [];
  await withPrivacy(
    async (f) => {
      const outcome = privacyOutcome(await f.manage(inspect(reason.item_id)));
      expect(calls).toEqual([[f.scope, reason.item_id]]);
      expect(outcome.detail?.item_id).toBe(reason.item_id);
      expect(outcome.detail?.status).toBe(reason.status);
      expect(outcome.detail?.level).toBe(reason.tier);
      expect(outcome.detail?.tier_source).toBe(reason.tier_source);
      expect(outcome.detail?.rule).toBe(reason.rule);
      expect(outcome.detail?.model).toBe(reason.tier_model);
      expect(outcome.detail?.judge_version).toBe(reason.judge_version);
    },
    {
      wrapStore: (store) =>
        new Proxy(
          { ...store },
          {
            get(_target, method) {
              if (method === 'explainItemLevel') {
                return async (...args: Parameters<Store['explainItemLevel']>) => {
                  calls.push(args);
                  return reason;
                };
              }
              throw new Error(`Inspection attempted Store.${String(method)}`);
            },
          },
        ),
    },
  );
});

test('must-hold: list_rules reads one bounded page and resumes from its cursor', async () => {
  const calls: Parameters<Store['listOwnerRules']>[] = [];
  await withPrivacy(
    async (f) => {
      const limit = DEFAULT_LIMITS.LIST_DEFAULT_LIMIT;
      const expectedIds: string[] = [];
      for (let index = 0; index < limit + 1; index += 1) {
        const folderId = await folder(f, `Fixture folder ${index}`);
        const { rule } = await f.store.upsertOwnerRule({
          target_kind: 'folder',
          target_id: folderId,
          rule_kind: 'tier',
          source_origin: 'dashboard',
          tier: LEVEL_SECURE,
        });
        expectedIds.push(rule.id);
      }
      expectedIds.sort();

      const operation = { action: 'privacy', op: 'list_rules', target_kind: 'folder' } as const;
      const [found] = await Promise.allSettled([f.manage({ ...operation, limit })]);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]?.target_kind).toBe('folder');
      expect(calls[0]?.[1]?.limit).toBe(limit);
      if (found.status === 'rejected') throw found.reason;
      const first = privacyOutcome(found.value);
      expect(first.rules?.map((rule) => rule.id)).toEqual(expectedIds.slice(0, limit));
      const cursor = first.next_cursor;
      expect(cursor).toBeTruthy();

      const last = privacyOutcome(await f.manage({ ...operation, limit, cursor: cursor! }));
      expect(last.rules?.map((rule) => rule.id)).toEqual(expectedIds.slice(limit));
      expect(last.next_cursor).toBeUndefined();

      const byDefault = privacyOutcome(await f.manage(operation));
      const defaultLimit = f.limits.LIST_DEFAULT_LIMIT;
      expect(byDefault.rules?.map((rule) => rule.id)).toEqual(expectedIds.slice(0, defaultLimit));
      expect(
        calls.map(([filter, page]) => [filter?.target_kind, page?.limit, page?.cursor]),
      ).toEqual([
        ['folder', limit, undefined],
        ['folder', limit, cursor],
        ['folder', defaultLimit, undefined],
      ]);
    },
    {
      limits: { ...DEFAULT_LIMITS, LIST_DEFAULT_LIMIT: 1 },
      wrapStore: (store) => ({
        ...store,
        listOwnerRules(...args) {
          calls.push(args);
          return store.listOwnerRules(...args);
        },
      }),
    },
  );
});
