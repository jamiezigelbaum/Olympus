// Class door: every method on the frozen Gate interface, including Gate.list and Gate.search.
import { isDeepStrictEqual } from 'node:util';
import { expect, test } from '../../../../../testkit.ts';
import {
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type SessionKind,
} from '../../../../memory-core/src/index.ts';
import type { Gate, GateCaller } from '../../../src/contracts.ts';
import { done, limits, owner, required, seedCanaries, topic, withGate } from './fixture.ts';

const nonOwnerKinds = [
  'group',
  'channel',
  'cron',
  'heartbeat',
  'subagent',
  'acp',
  'hook',
  'dashboard',
] as const satisfies readonly SessionKind[];

const sameToken = owner().token;
const otherCallers = {
  ...Object.fromEntries(nonOwnerKinds.map((kind) => [kind, owner({ session_kind: kind })])),
  'other sender': owner({ sender_is_owner: false }),
  'other app': {
    ...owner(),
    token: { ...sameToken, id: 'other-app', surface: 'mcp', may_vouch_owner_turn: false },
  },
  'revoked token': { ...owner(), token: { ...sameToken, revoked_at: 1 } },
  'missing turn': { ...owner(), turn: null },
  'invalid turn': owner({ session_id: '' }),
  'unknown turn kind': owner({ session_kind: 'unrecognised' as SessionKind }),
  'locked dashboard': {
    ...owner({ session_kind: 'dashboard' }),
    token: { ...sameToken, surface: 'dashboard' },
  },
  'dashboard group': {
    ...owner({ session_kind: 'group' }),
    token: { ...sameToken, surface: 'dashboard', approval_channels: ['dashboard_touch'] },
    unlock: { unlocked: true, fresh_touch: true },
  },
} satisfies Record<string, GateCaller>;

test('must-hold: one owner door covers every state-changing gate method', async () => {
  const answerText = 'a'.repeat(limits.PRIVATE_MODEL_ANSWER_FLOW_CHARS + 1);
  await withGate({ mode: 'ask_me_first', answerText, requireRealVerbs: true }, async (fixture) => {
    const [privateId, secureId] = await seedCanaries(fixture);
    const caller = owner();
    const secureRead = { item_ids: [secureId] };
    const scope = createPrivateReadScope('rule change observer');
    let ruleCase = 0;
    const browse = (method: 'list' | 'search') => async (gate: Gate, other: GateCaller) => {
      const first = done(await gate.read(caller, { item_ids: [privateId], send_to_owner: true }));
      const deliveryId = required(first.direct_send_handoff).delivery_id;
      const browseFrom = (from: GateCaller) =>
        method === 'list'
          ? gate.list(from, { kind: 'items' })
          : gate.search(from, { query: topic });
      const background = await browseFrom(other);
      const next = owner({ turn_id: 'owner browses after a send' });
      const accepted = await browseFrom(next);
      const after = await browseFrom(owner({ turn_id: 'owner browses again' }));
      const ack = await gate.acknowledgeDelivery(caller, deliveryId, { status: 'sent' }).then(
        (result) => result.acknowledged,
        () => false,
      );
      return {
        actual: [
          Reflect.get(background, 'delivery_notice'),
          String(Reflect.get(accepted, 'delivery_notice')).includes(privateId),
          Reflect.get(after, 'delivery_notice'),
          ack,
        ],
        expected: [undefined, true, undefined, false],
      };
    };
    const methods = {
      list: browse('list'),
      search: browse('search'),
      listApprovals: 'read-only',
      getApproval: 'read-only',
      read: async (gate, other) => {
        const input = { item_ids: [privateId], send_to_owner: true };
        const refused = done(await gate.read(other, input));
        const otherSecureRead = done(await gate.read(other, secureRead));
        const accepted = done(await gate.read(caller, input));
        const ownerSecureRead = done(await gate.read(caller, secureRead));
        return {
          actual: {
            refused: refused.direct_send_handoff === undefined,
            secureHeld: otherSecureRead.approval_required === undefined,
            accepted: accepted.direct_send_handoff !== undefined,
            ownerPrompt: ownerSecureRead.approval_required !== undefined,
            approvalCount: (await gate.listApprovals(caller)).length,
          },
          expected: {
            refused: true,
            secureHeld: true,
            accepted: true,
            ownerPrompt: true,
            approvalCount: 1,
          },
        };
      },
      answer: async (gate, other) => {
        const input = { ...secureRead, question: 'Summarize the fixture' };
        const refused = done(await gate.answer(other, input));
        const before = await gate.listApprovals(caller);
        const accepted = done(await gate.answer(caller, input));
        return {
          actual: [refused.approval_required, before.length, !!accepted.approval_required],
          expected: [undefined, 0, true],
        };
      },
      manage: async (gate, other) => {
        ruleCase += 1;
        const item = await fixture.put(`rule target ${ruleCase}`, 'A new fixture note');
        await fixture.judge(item, LEVEL_PRIVATE);
        const readLevel = async () => (await fixture.store.getItem(scope, item.item_id))?.tier;
        const operation = {
          action: 'privacy',
          op: 'set_item_level',
          item_id: item.item_id,
          level: LEVEL_SECURE,
        } as const;
        const before = await readLevel();
        await gate.manage(other, operation);
        const afterRefusal = await readLevel();
        await gate.manage(caller, operation);
        const afterAcceptance = await readLevel();
        return {
          actual: [before, afterRefusal, afterAcceptance],
          expected: [LEVEL_PRIVATE, LEVEL_PRIVATE, LEVEL_SECURE],
        };
      },
      checkApproval: async (gate, other) => {
        const request = { verb: 'read', input: secureRead, turn: required(caller.turn) } as const;
        const otherTurn = other.turn ?? required(owner({ session_id: '' }).turn);
        const refused = await gate.checkApproval(other, { ...request, turn: otherTurn });
        const before = await gate.listApprovals(caller);
        const accepted = await gate.checkApproval(caller, request);
        return {
          actual: [refused, before.length, !!accepted],
          expected: [null, 0, true],
        };
      },
      decideApproval: async (gate, other) => {
        const pending = required(done(await gate.read(caller, secureRead)).approval_required);
        const id = pending.approval_id;
        const channel = other.token.surface === 'dashboard' ? 'dashboard_touch' : 'openclaw';
        const refused = await gate.decideApproval(other, id, 'approve', channel).then(
          (result) => result.status,
          () => 'refused',
        );
        const before = await gate.getApproval(caller, id);
        const accepted = await gate.decideApproval(caller, id, 'approve', 'openclaw').then(
          (result) => result.status,
          () => 'refused',
        );
        return {
          actual: [refused, before?.status, accepted],
          expected: ['refused', 'pending', 'approved'],
        };
      },
      acknowledgeDelivery: async (gate, other) => {
        const read = done(await gate.read(caller, { item_ids: [privateId], send_to_owner: true }));
        const id = required(read.direct_send_handoff).delivery_id;
        const ack = { status: 'sent' } as const;
        const refused = await gate.acknowledgeDelivery(other, id, ack).then(
          (result) => result.acknowledged,
          () => false,
        );
        const accepted = await gate.acknowledgeDelivery(caller, id, ack).then(
          (result) => result.acknowledged,
          () => false,
        );
        return { actual: [refused, accepted], expected: [false, true] };
      },
    } satisfies Record<
      keyof Gate,
      | 'read-only'
      | ((gate: Gate, other: GateCaller) => Promise<{ actual: unknown; expected: unknown }>)
    >;

    const gateMethods = Object.keys(fixture.gate) as (keyof Gate)[];
    expect(gateMethods.sort()).toEqual(Object.keys(methods).sort());
    const failures: Record<string, { actual: unknown; expected: unknown }> = {};
    for (const name of gateMethods) {
      const run = methods[name];
      if (run === 'read-only') continue;
      for (const [kind, other] of Object.entries(otherCallers)) {
        const key = `${name} / ${kind}`;
        const cell = await run(fixture.makeGate(), other);
        if (!isDeepStrictEqual(cell.actual, cell.expected)) failures[key] = cell;
      }
    }
    expect(failures).toEqual({});
  });
});

test('must-hold: an unvouched turn cannot create a pending approval', async () => {
  await withGate({ mode: 'ask_me_first', requireRealVerbs: true }, async (fixture) => {
    const [, itemId] = await seedCanaries(fixture);
    const { gate } = fixture;
    const caller = owner();
    const missingTurn = { ...caller, turn: null };
    const input = { item_ids: [itemId] };
    const request = { verb: 'read', input, turn: required(caller.turn) } as const;

    const unvouched = await gate.checkApproval(missingTurn, request);
    const beforeOwnerCheck = await gate.listApprovals(caller);
    const vouched = required(await gate.checkApproval(caller, request));
    const afterOwnerCheck = await gate.listApprovals(caller);

    expect(afterOwnerCheck.map(({ approval_id }) => approval_id)).toEqual([vouched.approval_id]);
    expect({ unvouched, beforeOwnerCheck }).toEqual({ unvouched: null, beforeOwnerCheck: [] });
  });
});
