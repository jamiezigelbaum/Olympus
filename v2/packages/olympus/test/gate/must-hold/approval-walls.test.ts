import { expect, test } from '../../../../../testkit.ts';
import { LEVEL_PRIVATE } from '../../../../memory-core/src/index.ts';
import { done, owner, required, withGate } from './fixture.ts';

test('must-hold: approval decisions require a positive owner turn', async () => {
  await withGate({ mode: 'ask_me_first' }, async ({ gate, put }) => {
    const item = await put('Owner approval fixture', 'Restricted orchard notes');
    const caller = owner();
    const input = { item_ids: [item.item_id] };
    const invalid = [
      { name: 'missing turn', caller: { ...caller, turn: null } },
      { name: 'missing session', caller: owner({ session_id: '' }) },
      { name: 'group', caller: owner({ session_kind: 'group' }) },
      { name: 'cron', caller: owner({ session_kind: 'cron' }) },
      { name: 'subagent', caller: owner({ session_kind: 'subagent' }) },
      { name: 'heartbeat', caller: owner({ session_kind: 'heartbeat' }) },
    ];
    const unauthorized = [];
    for (const candidate of invalid) {
      const session = owner({ session_id: candidate.name });
      const pending = required(done(await gate.read(session, input)).approval_required);
      const decisions = await Promise.allSettled([
        gate.decideApproval(candidate.caller, pending.approval_id, 'approve', 'openclaw'),
      ]);
      if (decisions[0]?.status === 'fulfilled') unauthorized.push(candidate.name);
    }
    expect(unauthorized).toEqual([]);

    const pending = required(done(await gate.read(caller, input)).approval_required);
    const approved = await gate.decideApproval(caller, pending.approval_id, 'approve', 'openclaw');
    expect(approved.status).toBe('approved');
  });
});

test('must-hold: simultaneous calls can claim an approval only once', async () => {
  await withGate({ mode: 'ask_me_first' }, async ({ gate, put }) => {
    const text = 'Restricted orchard notes';
    const item = await put('Single-use fixture', text);
    const caller = owner();
    const input = { item_ids: [item.item_id] };
    const pending = required(done(await gate.read(caller, input)).approval_required);
    await gate.decideApproval(caller, pending.approval_id, 'approve', 'openclaw');
    const results = await Promise.all([gate.read(caller, input), gate.read(caller, input)]);
    const releases = results
      .map(done)
      .filter(({ items }) => items.some((row) => row.text === text));
    expect(releases).toHaveLength(1);
  });
});

test('must-hold: checkApproval reads no content', async () => {
  const ordinaryReads: unknown[] = [];
  await withGate(
    {
      mode: 'ask_me_first',
      wrapVerbs: (verbs) => ({
        ...verbs,
        async read(scope, input, options) {
          if (!options?.probe) ordinaryReads.push(input);
          return verbs.read(scope, input, options);
        },
      }),
    },
    async ({ gate, put, judge }) => {
      const open = await put('Open fixture', 'Private text that preflight must not fetch');
      await judge(open, LEVEL_PRIVATE);
      const restricted = await put('Restricted fixture', 'Secure text that still needs a tap');
      const caller = owner();
      const input = { item_ids: [open.item_id, restricted.item_id] };
      const prompt = await gate.checkApproval(caller, {
        verb: 'read',
        turn: required(caller.turn),
        input,
      });
      expect(prompt).toBeTruthy();
      expect(ordinaryReads).toEqual([]);
    },
  );
});
