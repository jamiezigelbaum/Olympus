import { expect, test } from '../../../../../testkit.ts';
import { LEVEL_SECURE, type Store, type Verbs } from '../../../../memory-core/src/index.ts';
import type { GateEngineDeps, SecureSendMode } from '../../../src/contracts.ts';
import { createGateBundle, type GateBundle } from '../../../src/gate/index.ts';
import {
  done,
  limits,
  owner,
  ownerTarget,
  required,
  seedCanaries,
  withGate,
  type Fixture,
} from './fixture.ts';

// These are engine-facing observations. The round-four status projection does not exist yet.
interface GateStatus {
  readonly approval_index_entries: number;
  readonly pending_deliveries: number;
  readonly failed_deliveries: number;
  readonly raw_turn_buckets: number;
  readonly answer_turn_buckets: number;
}

type StatusBundle = GateBundle & { status?: () => GateStatus };

const sampleCount = limits.STORE_PAGE_ROWS + 1;

async function withObservedGate(
  run: (
    fixture: Fixture,
    open: (mode?: SecureSendMode, store?: Store) => StatusBundle,
    advance: (ms: number) => void,
  ) => Promise<void>,
) {
  let now = 1;
  let realVerbs: Verbs | undefined;
  await withGate(
    {
      requireRealVerbs: true,
      wrapVerbs(verbs) {
        realVerbs = verbs;
        return verbs;
      },
    },
    async (fixture) => {
      const open = (mode: SecureSendMode = 'send_it', store = fixture.store): StatusBundle => {
        const deps: GateEngineDeps = {
          verbs: required(realVerbs),
          policy: {
            get: () => ({
              version: 1,
              policy_prompt: '',
              secure_send_mode: mode,
              owner_direct_send_target: ownerTarget,
              spending_caps_microusd: {},
              approved_limit_raises: {},
              updated_at: 0,
            }),
          },
          settings: {
            handles: () => false,
            execute: () => Promise.reject(new Error('Unexpected settings operation')),
          },
          limits,
          nowMs: () => now,
        };
        return createGateBundle({ ...deps, store, dataDir: fixture.dataDir });
      };
      await run(fixture, open, (ms) => {
        now += ms;
      });
    },
  );
}

test('must-hold: untargeted rule listing reads one page and reports more', async () => {
  await withObservedGate(async ({ store }, open) => {
    for (let index = 0; index < sampleCount; index += 1) {
      await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: `document to be imported ${index}`,
        rule_kind: 'tier',
        tier: LEVEL_SECURE,
        source_origin: 'dashboard',
      });
    }
    const rowsRead: number[] = [];
    const observed: Store = {
      ...store,
      async listOwnerRules(filter) {
        const rules = await store.listOwnerRules(filter);
        rowsRead.push(rules.length);
        return rules;
      },
    };
    const { gate } = open('send_it', observed);
    const result = done(await gate.manage(owner(), { action: 'privacy', op: 'list_rules' }));
    if (result.action !== 'privacy') throw new Error('Expected the privacy result');
    expect(rowsRead).toEqual([limits.STORE_PAGE_ROWS]);
    expect(result.rules).toHaveLength(limits.STORE_PAGE_ROWS);
    const omittedReason = Reflect.get(result, 'omitted_reason');
    expect(typeof omittedReason === 'string' && omittedReason.length > 0).toBe(true);
  });
});

test('must-hold: expired approvals leave the index and Needs you', async () => {
  await withObservedGate(async (fixture, open, advance) => {
    const bundle = open('ask_me_first');
    const { gate, listNeedsYou } = bundle;
    const [, itemId] = await seedCanaries(fixture);
    const caller = owner();
    const prompt = async (call: number) => {
      const input = { item_ids: [itemId] };
      const requestingCaller = owner({ session_id: `approval fixture ${call}` });
      const turn = required(requestingCaller.turn);
      return required(await gate.checkApproval(requestingCaller, { verb: 'read', input, turn }))
        .approval_id;
    };
    const expired: string[] = [];
    for (let call = 0; call < sampleCount; call += 1) {
      expired.push(await prompt(call));
    }
    expect(await gate.listApprovals(caller)).toHaveLength(sampleCount);
    expect(listNeedsYou()).toHaveLength(sampleCount);
    await gate.decideApproval(caller, required(expired[1]), 'approve', 'openclaw');
    await gate.decideApproval(caller, required(expired[2]), 'deny', 'openclaw');
    advance(limits.APPROVAL_EXPIRY_MS);
    const liveId = await prompt(0);
    expect(liveId).not.toBe(required(expired[0]));
    const indexEntries = bundle.status?.().approval_index_entries;
    const firstOld = await gate.getApproval(caller, required(expired[0]));
    const approvedOld = await gate.getApproval(caller, required(expired[1]));
    const deniedOld = await gate.getApproval(caller, required(expired[2]));
    const listed = await gate.listApprovals(caller);
    const needsYou = listNeedsYou();
    expect({
      indexEntries,
      listed: listed.length,
      liveListed: listed.some((record) => record.approval_id === liveId),
      needsYou: needsYou.map((record) => record.target_id),
      oldIndexed: [firstOld, approvedOld, deniedOld].some((record) => record !== null),
    }).toEqual({
      indexEntries: 1,
      listed: 1,
      liveListed: true,
      needsYou: [liveId],
      oldIndexed: false,
    });
  });
});

test('must-hold: pending deliveries end on the next owner turn', async () => {
  await withObservedGate(async (fixture, open) => {
    const bundle = open();
    const { gate } = bundle;
    const [itemId] = await seedCanaries(fixture);
    const input = { item_ids: [itemId], send_to_owner: true };
    const deliveries: string[] = [];
    let lastCaller = owner();
    for (let index = 0; index < sampleCount; index += 1) {
      lastCaller = owner({ turn_id: `delivery fixture ${index}` });
      const result = done(await gate.read(lastCaller, input));
      deliveries.push(required(result.direct_send_handoff).delivery_id);
    }
    const pendingBefore = bundle.status?.().pending_deliveries;
    const current = required(deliveries.pop());
    const ack = { status: 'sent' } as const;
    expect(await gate.acknowledgeDelivery(lastCaller, current, ack)).toEqual({
      acknowledged: true,
    });
    let acceptedExpired = 0;
    for (const id of deliveries) {
      const accepted = await gate.acknowledgeDelivery(lastCaller, id, ack).then(
        () => true,
        () => false,
      );
      if (accepted) acceptedExpired += 1;
    }
    const pendingAfter = bundle.status?.().pending_deliveries;
    expect({ acceptedExpired, pendingBefore, pendingAfter }).toEqual({
      acceptedExpired: 0,
      pendingBefore: 1,
      pendingAfter: 0,
    });
  });
});

test('must-hold: the next owner turn names and counts an undelivered answer', async () => {
  await withObservedGate(async (fixture, open) => {
    const bundle = open();
    const { gate } = bundle;
    const [itemId, nextItemId] = await seedCanaries(fixture);
    const first = done(await gate.read(owner(), { item_ids: [itemId], send_to_owner: true }));
    expect(first.direct_send_handoff).toBeDefined();
    const before = bundle.status?.().failed_deliveries;
    const nextCaller = owner({ turn_id: 'next owner request' });
    const next = done(await gate.read(nextCaller, { item_ids: [nextItemId] }));
    const response = JSON.stringify(next);
    const after = bundle.status?.().failed_deliveries;
    expect({
      itemNamed: response.includes(itemId),
      failureNotice: /could not be delivered|delivery failed|couldn't be delivered/i.test(response),
      failureCountIncrease:
        before === undefined || after === undefined ? undefined : after - before,
    }).toEqual({ itemNamed: true, failureNotice: true, failureCountIncrease: 1 });
  });
});

test('must-hold: raw and answer counters retain only the current turn', async () => {
  await withObservedGate(async (fixture, open) => {
    const bundle = open();
    const { gate } = bundle;
    const [, itemId] = await seedCanaries(fixture);
    const input = { item_ids: [itemId] };
    for (let index = 0; index < sampleCount; index += 1) {
      const caller = owner({ turn_id: `cap fixture ${index}` });
      const read = done(await gate.read(caller, input));
      expect(read.items[0]?.secure).toBe(true);
      expect(read.items[0]?.text).toBeTruthy();
      const answer = done(
        await gate.answer(caller, { ...input, question: 'Summarize the fixture' }),
      );
      expect(answer.secure).toBe(true);
      expect(answer.answer).toBeTruthy();
    }
    expect(bundle.status?.()).toBeDefined();
    const status = required(bundle.status?.());
    expect(status.raw_turn_buckets).toBe(1);
    expect(status.answer_turn_buckets).toBe(1);
  });
});
