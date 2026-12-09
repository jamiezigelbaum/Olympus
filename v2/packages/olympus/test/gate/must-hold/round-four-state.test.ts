// Class doors: Gate.manage (rule paging), Gate.read (delivery notice), Gate.read and Gate.answer (caps).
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

const sampleCount = limits.STORE_PAGE_ROWS + 1;

async function withObservedGate(
  run: (
    fixture: Fixture,
    open: (mode?: SecureSendMode, store?: Store) => GateBundle,
    advance: (ms: number) => void,
    wrapRead: (wrap: (read: Verbs['read']) => Verbs['read']) => void,
  ) => Promise<void>,
) {
  let now = 1;
  let readOverride: Verbs['read'] | undefined;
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
      const open = (mode: SecureSendMode = 'send_it', store = fixture.store): GateBundle => {
        const deps: GateEngineDeps = {
          verbs: { ...required(realVerbs), read: readOverride ?? required(realVerbs).read },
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
      await run(
        fixture,
        open,
        (ms) => {
          now += ms;
        },
        (wrap) => {
          readOverride = wrap(required(realVerbs).read);
        },
      );
    },
  );
}

test('must-hold: rule listing reads one bounded page and visits each rule once', async () => {
  await withObservedGate(async ({ store }, open) => {
    const limit = 2;
    const ids: string[] = [];
    for (const title of ['Orchard', 'Garden', 'Field', 'Wood']) {
      const { rule } = await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: title,
        rule_kind: 'tier',
        tier: LEVEL_SECURE,
        source_origin: 'dashboard',
      });
      ids.push(rule.id);
    }
    const reads: { rows: number; page: Parameters<Store['listOwnerRules']>[1] }[] = [];
    const observed: Store = {
      ...store,
      async listOwnerRules(...args: Parameters<Store['listOwnerRules']>) {
        const response = await store.listOwnerRules(...args);
        // The dependency lane may still return the old whole-table array.
        const rules = Array.isArray(response) ? response : response.rules;
        reads.push({ rows: rules.length, page: args[1] });
        return response;
      },
    };
    const { gate } = open('send_it', observed);
    const caller = owner();
    const seen: string[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      reads.length = 0;
      const operation = { action: 'privacy', op: 'list_rules', limit, cursor } as const;
      const result = done(await gate.manage(caller, operation));
      if (result.action !== 'privacy') throw new Error('Expected the privacy result');
      expect(reads).toHaveLength(1);
      const read = required(reads[0]);
      expect(read.rows).toBeLessThanOrEqual(limit + 1);
      expect(read.page?.limit).toBe(limit);
      expect(read.page?.cursor ?? undefined).toBe(cursor);
      const rules = required(result.rules);
      expect(rules.length).toBeLessThanOrEqual(limit);
      expect('omitted_reason' in result).toBe(false);
      for (const rule of rules) {
        expect(seen).not.toContain(rule.id);
        seen.push(rule.id);
      }
      cursor = result.next_cursor ?? undefined;
      if (cursor !== undefined) {
        expect(cursors).not.toContain(cursor);
        cursors.add(cursor);
      }
    } while (cursor !== undefined);
    expect(seen.sort()).toEqual(ids.sort());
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

test('must-hold: a running read preserves the failed delivery notice', async () => {
  await withObservedGate(async (fixture, open, _advance, wrapRead) => {
    const [sentId, nextId] = await seedCanaries(fixture);
    const callId = 'running extract fixture';
    wrapRead((read) => async (scope, input, options) => {
      if (!options?.probe && input.item_ids?.includes(nextId) && !input.call_id) {
        return { status: 'running', call_id: callId };
      }
      return read(scope, input, options);
    });
    const { gate, status } = open();
    const first = done(await gate.read(owner(), { item_ids: [sentId], send_to_owner: true }));
    expect(first.direct_send_handoff).toBeDefined();
    const before = status().failed_deliveries;

    const caller = owner({ turn_id: 'next owner request' });
    const input = { item_ids: [nextId] };
    const waiting = await gate.read(caller, input);
    expect(waiting.status).toBe('running');
    const retried = done(await gate.read(caller, { ...input, call_id: callId }));
    const laterCaller = owner({ turn_id: 'later owner request' });
    const later = done(await gate.read(laterCaller, { ...input, call_id: callId }));
    expect(status().failed_deliveries).toBe(before + 1);
    const notice = String(Reflect.get(retried, 'delivery_notice') ?? '');
    expect(notice.split(sentId)).toHaveLength(2);
    expect(Reflect.get(later, 'delivery_notice')).toBeUndefined();
  });
});

test('must-hold: raw and answer counters retain the current turn per live session', async () => {
  await withObservedGate(async (fixture, open, advance) => {
    const { gate, status } = open();
    const [, itemId] = await seedCanaries(fixture);
    const input = { item_ids: [itemId] };
    const sessions = ['first owner session', 'second owner session'];
    for (const turn_id of ['initial owner turn', 'next owner turn']) {
      for (const session_id of sessions) {
        const caller = owner({ session_id, turn_id });
        const read = done(await gate.read(caller, input));
        expect(read.items[0]?.secure).toBe(true);
        expect(read.items[0]?.text).toBeTruthy();
        const answer = done(
          await gate.answer(caller, { ...input, question: 'Summarize the fixture' }),
        );
        expect(answer.secure).toBe(true);
        expect(answer.answer).toBeTruthy();
      }
    }
    expect(status().raw_turn_buckets).toBe(sessions.length);
    expect(status().answer_turn_buckets).toBe(sessions.length);
    advance(limits.TURN_FALLBACK_WINDOW_MS + 1);
    expect(status().raw_turn_buckets).toBe(0);
    expect(status().answer_turn_buckets).toBe(0);
  });
});
