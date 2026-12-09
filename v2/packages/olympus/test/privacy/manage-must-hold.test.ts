import { expect, test, withTempDir } from '../../../../testkit.ts';
import {
  type CallerContext,
  type OpenStore,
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
type CreatePrivacyExecutor = (deps: {
  store: Store;
  ruleWriter: OwnerRuleWriter;
  readScope: ReadScope;
}) => ManageExecutor;

type Fixture = {
  store: Store;
  reader: Store;
  scope: ReadScope;
  accountId: string;
  manage: (operation: ManageOperation, proof?: TapProof) => ReturnType<ManageExecutor['execute']>;
  submitted: OwnerRuleChange[];
};

async function withPrivacy(run: (fixture: Fixture) => Promise<void>) {
  // @ts-ignore The lane's public entry does not exist on the tests-first baseline.
  const privacy = await import('../../src/privacy/index.ts');
  const createPrivacyExecutor: CreatePrivacyExecutor = privacy.createPrivacyExecutor;
  const { openStore } = await import('@olympus/memory-core/store');
  await withTempDir('olympus-privacy-', async (dir) => {
    const deps: Parameters<OpenStore>[1] = {
      limits: DEFAULT_LIMITS,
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
      const reader = await openStore(dir, { ...deps, readonly: true });
      try {
        const scope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: caller.surface_token_id,
          reason: 'Fixture owner',
        });
        const submitted: OwnerRuleChange[] = [];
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
            return result;
          },
        };
        const executor = createPrivacyExecutor({ store, ruleWriter, readScope: scope });
        async function manage(operation: ManageOperation, proof: TapProof = 'none') {
          expect(executor.handles(operation)).toBe(true);
          tap = proof;
          return executor.execute(operation, caller, proof);
        }
        await run({ store, reader, scope, accountId: account.id, manage, submitted });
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
    const rules = await f.reader.listOwnerRules();
    const changes = await f.reader.listChanges();
    const before = await itemRow(f, item.item_id);
    const lower = setRule('folder', folderId, LEVEL_PRIVATE);
    expect((await f.manage(lower)).status).toBe('needs_tap');
    expect(await f.reader.listOwnerRules()).toEqual(rules);
    expect(await f.reader.listChanges()).toEqual(changes);
    expect(await itemRow(f, item.item_id)).toEqual(before);
    completed(await f.manage(lower, 'given'));
    expect((await itemRow(f, item.item_id))?.tier).toBe(LEVEL_PRIVATE);
  });
});

test('must-hold: a rule raise commits the rule items and receipt together', async () => {
  await withPrivacy(async (f) => {
    const folderId = await folder(f, 'Contracts');
    const fields = { folder_ids: [folderId] };
    const first = await seedItem(f, 'Draft', fields, LEVEL_PRIVATE);
    const second = await seedItem(f, 'Final', fields, LEVEL_PRIVATE);
    const id = changeId(await f.manage(setRule('folder', folderId, LEVEL_SECURE)));
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]?.kind).toBe('set_rule');
    const [rule] = await f.reader.listOwnerRules({ target_kind: 'folder', target_id: folderId });
    const change = await f.reader.getChange(id);
    expect(rule?.tier).toBe(LEVEL_SECURE);
    expect(change?.target_id).toBe(folderId);
    expect(JSON.parse(change!.before_json)).toBeNull();
    expect(JSON.parse(change!.after_json).tier).toBe(LEVEL_SECURE);
    for (const item of [first, second]) {
      const row = await itemRow(f, item.item_id);
      expect(row?.tier).toBe(LEVEL_SECURE);
      expect(row?.tier_source).toBe('owner_rule');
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
    const [rule] = await f.reader.listOwnerRules();
    completed(await f.manage({ action: 'privacy', op: 'remove_rule', rule_id: rule!.id }, 'given'));
    expect(await f.reader.listOwnerRules()).toEqual([]);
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
      expect(await f.reader.listOwnerRules()).toEqual([]);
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
    completed(await f.manage(setItem(parent.item_id, LEVEL_PRIVATE), 'given'));
    expect((await itemRow(f, parent.item_id))?.tier).toBe(LEVEL_PRIVATE);
    expect((await itemRow(f, secureChild.item_id))?.tier).toBe(LEVEL_SECURE);
  });
});

test('must-hold: inspect_item reports the deciding rule and hides Secret or removed items', async () => {
  await withPrivacy(async (f) => {
    const folderId = await folder(f, 'Deciding folder');
    const visible = await seedItem(f, 'Visible item', { folder_ids: [folderId] });
    const secret = await seedItem(f, 'Screened item', { body_text: secretMarker });
    const removed = await seedItem(f, 'Removed item');
    await seedItem(f, 'Removed item', { status: 'deleted', deleted_at: Date.now() });
    completed(await f.manage(setRule('source', source, LEVEL_SECURE)));
    completed(await f.manage(setRule('folder', folderId, LEVEL_SECURE)));
    const [rule] = await f.reader.listOwnerRules({ target_kind: 'folder', target_id: folderId });

    const outcome = completed(await f.manage(inspect(visible.item_id)));
    if (outcome.action !== 'privacy') {
      throw new Error('Expected a privacy inspection');
    }
    expect(outcome.detail?.level).toBe(LEVEL_SECURE);
    expect(outcome.detail?.tier_source).toBe('owner_rule');
    const decidingRule = outcome.detail?.rule as { id: string } | undefined;
    expect(decidingRule?.id).toBe(rule!.id);
    await notFound(f, inspect(secret.item_id));
    await notFound(f, inspect(removed.item_id));
    await notFound(f, inspect('missing-item'));
  });
});
