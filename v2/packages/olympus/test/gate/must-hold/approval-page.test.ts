import { inspect } from 'node:util';
import { expect, test } from '../../../../../testkit.ts';
import {
  isMintedReadScope,
  LEVEL_PRIVATE,
  type ReadInput,
  secureUnitKey,
  type Store,
} from '../../../../memory-core/src/index.ts';
import { done, limits, owner, required, withGate } from './fixture.ts';

function recordStore(
  store: Store,
  record: (method: string, scope: unknown, result: unknown) => void,
) {
  return new Proxy(
    { ...store },
    {
      get(target, property) {
        const method = Reflect.get(target, property);
        if (typeof method !== 'function') return method;
        return async (...args: unknown[]) => {
          const result: unknown = await Reflect.apply(method, store, args);
          record(String(property), args[0], result);
          return result;
        };
      },
    },
  );
}

test('must-hold: approval checks read metadata only', async () => {
  const privateBody = 'Private preflight body canary';
  const secureBody = 'Secure preflight body canary';
  await withGate({ mode: 'ask_me_first', requireRealVerbs: true }, async (fixture) => {
    const { store, makeGate, put, judge } = fixture;
    const account = required((await store.listAccounts())[0]);
    const thread = await store.upsertConversation({
      account_id: account.id,
      external_id: 'orchard-thread',
      kind: 'thread',
      title: 'Orchard thread',
    });
    const open = await put('Open notes', privateBody, { conversation_id: thread.id });
    await judge(open, LEVEL_PRIVATE);
    const restricted = await put('Restricted notes', secureBody, { conversation_id: thread.id });
    const cases: { input: ReadInput; needsApproval: boolean }[] = [
      { input: { item_ids: [open.item_id, restricted.item_id] }, needsApproval: true },
      { input: { conversation_id: thread.id }, needsApproval: true },
      { input: { filter: { conversation_id: thread.id } }, needsApproval: true },
      {
        input: { span: { item_id: open.item_id, start_char: 0, end_char: 1 } },
        needsApproval: false,
      },
      {
        input: { span: { item_id: restricted.item_id, start_char: 0, end_char: 1 } },
        needsApproval: true,
      },
    ];
    const called: string[] = [];
    const violations: string[] = [];
    const gate = makeGate(
      recordStore(store, (method, scope, result) => {
        called.push(method);
        if (
          !isMintedReadScope(scope) ||
          !('metadataOnly' in scope) ||
          scope.metadataOnly !== true ||
          scope.maxLevel !== LEVEL_PRIVATE ||
          scope.secureUnits !== undefined
        ) {
          violations.push(`${method}: expected a minted metadata scope`);
        }
        const value = inspect(result, { depth: null, maxArrayLength: null, maxStringLength: null });
        if (value.includes(privateBody)) violations.push(`${method}: returned the Private body`);
        if (value.includes(secureBody)) violations.push(`${method}: returned the Secure body`);
      }),
    );
    const caller = owner();
    const turn = required(caller.turn);

    for (const { input, needsApproval } of cases) {
      called.length = 0;
      const prompt = await gate.checkApproval(caller, { verb: 'read', input, turn });
      expect(called.length > 0).toBe(true);
      expect(Boolean(prompt)).toBe(needsApproval);
    }

    expect(violations).toEqual([]);
  });
});

test('must-hold: the approval card names the Secure units on the released page', async () => {
  await withGate({ mode: 'ask_me_first', requireRealVerbs: true }, async ({ gate, put }) => {
    const length = Math.floor(limits.TOOL_RESULT_VERBATIM_MAX_CHARS / 2) + 1;
    const firstText = 'a'.repeat(length);
    const firstTitle = 'Orchard field report';
    const nextTitle = 'Mill repair report';
    const first = await put(firstTitle, firstText, { authored_at: 1 });
    const next = await put(nextTitle, 'b'.repeat(length), { authored_at: 2 });
    const input = {
      filter: {},
      order: 'oldest_first',
      last_n: 2,
    } satisfies ReadInput;
    const caller = owner();
    const turn = required(caller.turn);
    const prompt = required(await gate.checkApproval(caller, { verb: 'read', input, turn }));
    const approval = await gate.decideApproval(caller, prompt.approval_id, 'approve', 'openclaw');
    expect(approval.status).toBe('approved');
    const read = done(await gate.read(caller, input));
    const rows = [...read.items, ...(read.messages ?? [])];
    expect(rows.map(({ item_id }) => item_id)).toEqual([first.item_id]);
    expect(rows[0]?.text === firstText).toBe(true);

    const fixtureUnits = [
      { title: firstTitle, id: first.item_id },
      { title: nextTitle, id: next.item_id },
    ];
    const namedUnits = fixtureUnits
      .filter(({ title }) => prompt.summary.includes(title))
      .map(({ id }) => secureUnitKey({ id, conversation_id: null }));
    const releasedUnits = rows
      .filter(({ secure }) => secure)
      .map(({ item_id: id }) => secureUnitKey({ id, conversation_id: null }));
    expect(namedUnits).toEqual(releasedUnits);
  });
});
