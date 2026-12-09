// Class door for connect_source: Gate.checkApproval, Gate.manage and Gate.decideApproval.
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../../testkit.ts';
import {
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
} from '../../../../memory-core/src/index.ts';
import type { ManageExecutor, TapProof } from '../../../src/contracts.ts';
import type { ManageOperation } from '../../../src/engine/api-types.ts';
import { getOwnerTapSpec } from '../../../src/gate/index.ts';
import { readFixtureRules, done, limits, owner, required, withGate } from './fixture.ts';

const policyText = '  Keep draft lists Secure.\n\nPreserve accents in résumés.\n';
const tapCases = [
  {
    name: 'set_policy waits for the tap and displays the exact policy',
    operation: { action: 'setup', op: 'set_policy', policy_prompt: policyText },
  },
  {
    name: 'a privacy limit raise waits for the tap',
    operation: {
      action: 'setup',
      op: 'set_limit',
      limit_name: 'PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN',
      limit_value: limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN + 1,
    },
  },
  {
    name: 'switching to Send it waits for the tap',
    operation: { action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' },
  },
  {
    name: 'register_secure_agent waits for the tap',
    operation: { action: 'setup', op: 'register_secure_agent', agent_name: 'fixture agent' },
  },
  {
    name: 'continue_spending_cap waits for the tap',
    operation: {
      action: 'setup',
      op: 'continue_spending_cap',
      bucket: 'fixture',
      new_daily_cap_microusd: 2,
    },
  },
  {
    name: 'set_job_models waits for the tap',
    operation: {
      action: 'models',
      op: 'set_job_models',
      job: 'answer',
      model_short_names: ['fixture-model'],
    },
  },
  {
    name: 'connect_source waits for the tap',
    operation: { action: 'setup', op: 'connect_source', source: 'synthetic-source' },
  },
] as const satisfies readonly {
  name: string;
  operation: ManageOperation;
}[];

for (const { name, operation } of tapCases) {
  test(`must-hold: ${name}`, async () => {
    const changes: { operation: ManageOperation; tap: TapProof }[] = [];
    const settings: ManageExecutor = {
      handles: (request) =>
        request.action === operation.action && 'op' in request && request.op === operation.op,
      async execute(request, _caller, tap) {
        if (request.action === 'setup' && request.op === 'connect_source' && tap !== 'given') {
          return { status: 'needs_tap', kind: 'connect_source', summary: 'Connect a source' };
        }
        if (tap === 'check') return { status: 'no_tap_needed' };
        changes.push({ operation: structuredClone(request), tap });
        const outcome =
          request.action === 'models'
            ? {
                status: 'done' as const,
                action: 'models' as const,
                summary: 'Saved',
                assignments: [],
              }
            : { status: 'done' as const, action: 'setup' as const, summary: 'Saved' };
        return { status: 'settled', outcome };
      },
    };
    await withGate({ mode: 'ask_me_first', settings }, async ({ gate }) => {
      const caller = owner();
      const held = await gate.manage(caller, operation);
      expect(changes).toHaveLength(0);
      const pending = (await gate.listApprovals(caller)).filter(
        ({ status }) => status === 'pending',
      );
      expect(pending).toHaveLength(1);
      const approval = required(pending[0]);
      expect(approval.kind).toBe(required(getOwnerTapSpec(operation)).kind);
      if ('policy_prompt' in operation) {
        const visible = [approval.summary, ...Object.values(approval.metadata)];
        expect(visible).toContain(operation.policy_prompt);
      }
      await gate.decideApproval(caller, approval.approval_id, 'approve', 'openclaw');
      await gate.manage(caller, operation, held.status === 'running' ? held.call_id : undefined);
      expect(changes).toEqual([{ operation, tap: 'given' }]);
      await gate.manage(caller, operation);
      expect(changes).toEqual([{ operation, tap: 'given' }]);
    });
  });
}

test('must-hold: lowering an item in Send it needs the tap', async () => {
  await checkLowering('set_item_level');
});

test('must-hold: lowering a rule in Send it needs the tap', async () => {
  await checkLowering('set_rule');
});

async function checkLowering(op: 'set_item_level' | 'set_rule'): Promise<void> {
  await withGate({}, async ({ gate, store, put, judge }) => {
    const fixture = await put('classified notes', 'orchard classified notes');
    const caller = owner();
    const scope = createPrivateReadScope('lowering-check');
    const ruleTarget = { target_kind: 'item', target_id: fixture.item_id } as const;
    const raise = {
      action: 'privacy',
      op: 'set_rule',
      ...ruleTarget,
      level: LEVEL_SECURE,
    } as const;
    if (op === 'set_rule') {
      await judge(fixture, LEVEL_PRIVATE);
      done(await gate.manage(caller, raise));
    } else {
      await judge(fixture, LEVEL_SECURE);
    }
    const before = await readFixtureRules(store, ruleTarget);
    expect((await store.getItem(scope, fixture.item_id))?.tier).toBe(LEVEL_SECURE);
    const lower =
      op === 'set_rule'
        ? { ...raise, level: LEVEL_PRIVATE }
        : { action: 'privacy' as const, op, item_id: fixture.item_id, level: LEVEL_PRIVATE };
    const held = await gate.manage(caller, lower);
    const heldItem = await store.getItem(scope, fixture.item_id);
    expect(heldItem?.tier).toBe(LEVEL_SECURE);
    expect(heldItem?.body_text).toBeNull();
    expect(await readFixtureRules(store, ruleTarget)).toEqual(before);

    const pending = (await gate.listApprovals(caller)).filter(({ status }) => status === 'pending');
    expect(pending).toHaveLength(1);
    await gate.decideApproval(caller, required(pending[0]).approval_id, 'approve', 'openclaw');
    await gate.manage(caller, lower, held.status === 'running' ? held.call_id : undefined);
    expect((await store.getItem(scope, fixture.item_id))?.tier).toBe(LEVEL_PRIVATE);
    expect((await store.getItem(scope, fixture.item_id))?.body_text).toBe(
      'orchard classified notes',
    );
  });
}

test('must-hold: a saved rule has a working undo row', async () => {
  await withGate({}, async ({ gate, store, put, judge }) => {
    const item = await put('notes to classify', 'orchard notes');
    await judge(item, LEVEL_PRIVATE);
    const caller = owner();
    const target = { target_kind: 'item', target_id: item.item_id } as const;
    const result = done(
      await gate.manage(caller, {
        action: 'privacy',
        op: 'set_rule',
        ...target,
        level: LEVEL_SECURE,
      }),
    );
    expect(result.action).toBe('privacy');
    if (result.action !== 'privacy') {
      throw new Error('Expected a privacy result');
    }
    const changeId = required(result.change_id);
    expect(await readFixtureRules(store, target)).toHaveLength(1);
    expect((await store.getChange(changeId))?.id).toBe(changeId);
    const undone = await store.undoOwnerRuleChange(changeId, Date.now());
    expect(undone.undone).toBe(true);
    expect(await readFixtureRules(store, target)).toHaveLength(0);
    const scope = createPrivateReadScope('undo-check');
    expect((await store.getItem(scope, item.item_id))?.tier).toBe(LEVEL_PRIVATE);
  });
});

test('must-hold: import_archive refuses a symlink outside the import root', async () => {
  const dispatched: (string | undefined)[] = [];
  const settings: ManageExecutor = {
    handles: (request) => request.action === 'setup' && request.op === 'import_archive',
    async execute(request) {
      if (request.action !== 'setup') {
        throw new Error('Expected an import request');
      }
      dispatched.push(request.archive_path);
      return {
        status: 'settled',
        outcome: { status: 'done', action: 'setup', summary: 'Imported' },
      };
    },
  };
  await withGate({ settings }, async ({ dataDir, gate, importRoot }) => {
    const inside = join(importRoot, 'inside.zip');
    const outside = join(dataDir, 'outside.zip');
    const escape = join(importRoot, 'escape.zip');
    await mkdir(importRoot, { recursive: true });
    await writeFile(inside, 'safe archive fixture');
    await writeFile(outside, 'outside archive fixture');
    await symlink(outside, escape);
    const caller = owner();
    const operation = { action: 'setup', op: 'import_archive' } as const;
    await gate.manage(caller, { ...operation, archive_path: inside });
    expect(dispatched).toHaveLength(1);
    await gate.manage(caller, { ...operation, archive_path: escape }).catch((error: unknown) => {
      if (!(error instanceof Error) || !/path|import|root/i.test(error.message)) {
        throw error;
      }
    });
    expect(dispatched).toHaveLength(1);
  });
});

test('must-hold: connect_source skips a tap only to finish a live approved sign-in', async () => {
  const account = 'approved-account';
  let live = false;
  const writes: string[] = [];
  const settings: ManageExecutor = {
    handles: (request) => request.action === 'setup' && request.op === 'connect_source',
    async execute(request, _caller, tap) {
      if (request.action !== 'setup' || request.op !== 'connect_source') {
        throw new Error('Expected connect_source');
      }
      const finishesApprovedSignIn = live && request.account_id === account;
      if (tap !== 'given' && !finishesApprovedSignIn) {
        return { status: 'needs_tap', kind: 'connect_source', summary: 'Connect a source' };
      }
      if (tap === 'check') return { status: 'no_tap_needed' };
      writes.push(finishesApprovedSignIn ? 'finish approved sign-in' : 'begin approved sign-in');
      live = !finishesApprovedSignIn;
      return {
        status: 'settled',
        outcome: { status: 'done', action: 'setup', summary: 'Sign-in advanced' },
      };
    },
  };
  await withGate({ settings }, async ({ gate }) => {
    const caller = owner();
    const turn = required(caller.turn);
    const begin = { action: 'setup', op: 'connect_source', source: 'synthetic-source' } as const;
    const finish = { ...begin, account_id: account };
    const other = { ...begin, account_id: 'different-account' };
    const check = (operation: ManageOperation) =>
      gate.checkApproval(caller, { verb: 'manage', operation, turn });
    const first = required(await check(begin));
    const held = done(await gate.manage(caller, begin));
    expect('approval_required' in held && held.approval_required).toEqual(first);
    expect(writes).toEqual([]);
    await gate.decideApproval(caller, first.approval_id, 'approve', 'openclaw');
    done(await gate.manage(caller, begin));
    const otherPrompt = required(await check(other));
    const otherRecord = await gate.getApproval(caller, otherPrompt.approval_id);
    expect(required(otherRecord).kind).toBe('connect_source');
    done(await gate.manage(caller, other));
    expect(writes).toEqual(['begin approved sign-in']);

    const finishCheck = await check(finish);
    const finished = done(await gate.manage(caller, finish));
    expect({ finishCheck, writes }).toEqual({
      finishCheck: null,
      writes: ['begin approved sign-in', 'finish approved sign-in'],
    });
    expect('approval_required' in finished).toBe(false);

    const finishPrompt = required(await check(finish));
    const finishRecord = await gate.getApproval(caller, finishPrompt.approval_id);
    expect(required(finishRecord).kind).toBe('connect_source');
    done(await gate.manage(caller, finish));
    expect(writes).toHaveLength(2);
  });
});
