import { expect, test } from '../../../../../testkit.ts';
import { LEVEL_SECRET, LEVEL_SECURE, type Store } from '../../../../memory-core/src/index.ts';
import type { ManageExecutor } from '../../../src/contracts.ts';
import type { ManageOperation } from '../../../src/engine/api-types.ts';
import { OWNER_TAP_OPS } from '../../../src/gate/index.ts';
import { readFixtureRules, done, owner, required, withGate } from './fixture.ts';

test('must-hold: lowering check and rule write share one Store transaction', async () => {
  await withGate({}, async ({ store, gate, makeGate, put }) => {
    const item = await put('Contested rule fixture', 'Restricted orchard notes');
    const caller = owner();
    const change = {
      action: 'privacy',
      op: 'set_rule',
      target_kind: 'item',
      target_id: item.item_id,
    } as const;
    const observed = Promise.withResolvers<void>();
    const raised = Promise.withResolvers<void>();
    const wrapped: Store = {
      ...store,
      async listOwnerRules(...args: Parameters<Store['listOwnerRules']>) {
        const snapshot = await store.listOwnerRules(...args);
        observed.resolve();
        await raised.promise;
        return snapshot;
      },
    };

    const concurrent = makeGate(wrapped);
    const first = concurrent.manage(caller, { ...change, level: LEVEL_SECURE });
    try {
      // If the gate reads a separate snapshot, replace it before the gate can act on it.
      // If it uses one Store operation, let that operation finish before raising the rule.
      await Promise.race([first, observed.promise]);
      const raise = done(await gate.manage(caller, { ...change, level: LEVEL_SECRET }));
      expect('approval_required' in raise && raise.approval_required !== undefined).toBe(false);
    } finally {
      raised.resolve();
      await first;
    }

    const rules = await readFixtureRules(store, { target_kind: 'item', target_id: item.item_id });
    expect(rules.map(({ tier }) => tier)).toEqual([LEVEL_SECRET]);
  });
});

test('must-hold: the owner tap table drives execution', async () => {
  const operation = { action: 'setup', op: 'connect_source', source: 'synthetic-source' } as const;
  const rule = required(
    OWNER_TAP_OPS.find(({ action, op }) => action === operation.action && op === operation.op),
  );
  const changes: ManageOperation[] = [];
  const settings: ManageExecutor = {
    handles: ({ action }) => action === 'setup',
    async execute(request, _caller, tap) {
      if (tap === 'check') return { status: 'no_tap_needed' };
      changes.push(request);
      return { status: 'settled', outcome: { status: 'done', action: 'setup', summary: 'Saved' } };
    },
  };
  await withGate({ settings }, async ({ gate }) => {
    const caller = owner();
    await gate.manage(caller, operation);
    expect(changes).toEqual([]);
    const approvals = await gate.listApprovals(caller);
    const prompt = required(approvals.find(({ kind }) => kind === rule.kind));
    await gate.decideApproval(caller, prompt.approval_id, 'approve', 'openclaw');
    await gate.manage(caller, operation);
    expect(changes).toEqual([operation]);
  });
});
