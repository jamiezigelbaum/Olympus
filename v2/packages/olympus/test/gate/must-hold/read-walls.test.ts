import { expect, test } from '../../../../../testkit.ts';
import {
  createPrivateReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
} from '../../../../memory-core/src/index.ts';
import { done, limits, owner, required, withGate } from './fixture.ts';

test('must-hold: raw Secure units are reserved before fetching text', async () => {
  const fetched = new Set<string>();
  const cap = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;
  await withGate(
    {
      wrapVerbs: (verbs) => ({
        ...verbs,
        async read(scope, input, options) {
          const result = await verbs.read(scope, input, options);
          if (result.status === 'done') {
            for (const item of result.items) {
              if (item.secure && item.text !== null) fetched.add(item.item_id);
            }
          }
          return result;
        },
      }),
    },
    async ({ gate, put }) => {
      const itemIds = [];
      for (let index = 0; index <= cap; index += 1) {
        const item = await put(`Restricted document ${index}`, `Orchard report ${index}`);
        itemIds.push(item.item_id);
      }
      const caller = owner();
      const results = await Promise.all(itemIds.map((id) => gate.read(caller, { item_ids: [id] })));
      const released = results
        .map(done)
        .flatMap(({ items }) =>
          items.filter(({ text }) => text !== null).map(({ item_id }) => item_id),
        );
      expect(released).toHaveLength(cap);
      expect(fetched).toEqual(new Set(released));
    },
  );
});

test('must-hold: raw text delivery preserves sentences and the conversation link cutoff', async () => {
  let messageId = '';
  const sentence = `Start ${'orchard '.repeat(limits.DIRECT_SEND_PART_MAX_CHARS / 'orchard '.length)} finish.`;
  const cutoff = limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  const message = 'm'.repeat(cutoff + 1);
  await withGate(
    {
      wrapVerbs: (verbs) => ({
        ...verbs,
        async read(scope, input, options) {
          if (!input.conversation_id) return verbs.read(scope, input, options);
          const result = await verbs.read(scope, { item_ids: [messageId] }, options);
          if (options?.probe) return result;
          const read = done(result);
          const item = required(read.items[0]);
          return {
            status: 'done',
            items: [],
            omitted_secure_count: read.omitted_secure_count,
            messages: [
              {
                item_id: item.item_id,
                timestamp_ms: 0,
                sender: {
                  person_id: null,
                  identity_id: null,
                  is_from_me: false,
                  display_name: 'Fixture sender',
                  name_source: 'fallback',
                },
                message_kind: 'message',
                formatted_line: item.text === null ? null : `Fixture sender: ${item.text}`,
                text: item.text,
                secure: item.secure,
              },
            ],
          };
        },
      }),
    },
    async ({ gate, put, judge }) => {
      const doc = await put('A single long sentence', sentence);
      await judge(doc, LEVEL_PRIVATE);
      const chat = await put('A long conversation message', message);
      await judge(chat, LEVEL_PRIVATE);
      const caller = owner();
      const conversation = { conversation_id: 'fixture-chat', send_to_owner: true };
      messageId = doc.item_id;
      const sentConversation = done(await gate.read(caller, conversation));
      messageId = chat.item_id;
      const sent = done(await gate.read(caller, { item_ids: [doc.item_id], send_to_owner: true }));
      const noDirect = owner({ supports_direct_send: false });
      const below = done(
        await gate.read(noDirect, { item_ids: [doc.item_id], send_to_owner: true }),
      );
      const above = done(await gate.read(noDirect, conversation));

      expect({
        wholeSentence: sent.direct_send_handoff?.attachment?.content === sentence,
        rawConversation: sentConversation.direct_send_handoff?.attachment?.content === sentence,
        smallReadExact: below.items[0]?.text === sentence,
        smallReadInstruction: /show .*unchanged/i.test(JSON.stringify(below)),
        conversationHasLink: /\/exact\b/.test(JSON.stringify(above)),
        conversationHasText: JSON.stringify(above).includes(message),
      }).toEqual({
        wholeSentence: true,
        rawConversation: true,
        smallReadExact: true,
        smallReadInstruction: true,
        conversationHasLink: true,
        conversationHasText: false,
      });
    },
  );
});

test('must-hold: search shows the approval notice for withheld hits', async () => {
  await withGate({}, async ({ gate, put }) => {
    const canary = 'orchardwithheld';
    const item = await put('Restricted orchard search fixture', canary);
    const caller = owner({ session_kind: 'cron' });
    const result = done(await gate.search(caller, { query: canary }));
    const hit = required(result.hits.find(({ item_id }) => item_id === item.item_id));
    expect(hit.secure).toBe(true);
    expect(hit.snippet).toBeNull();
    expect(JSON.stringify(result)).not.toContain(canary);

    const secureOwner = owner();
    const secureCaller = {
      ...secureOwner,
      token: { ...secureOwner.token, is_secure_model_agent: true },
    };
    const visible = done(await gate.search(secureCaller, { query: canary }));
    expect(visible.hits.find(({ item_id }) => item_id === item.item_id)?.snippet).toContain(canary);
    expect(JSON.stringify(result)).toContain('Confidential, needs your approval');
  });
});

test('must-hold: forged scopes cannot cross the gate on any content verb', async () => {
  await withGate({}, async ({ gate, put, judge }) => {
    const clear = await put('Private orchard fixture', 'orchard clearcanary');
    await judge(clear, LEVEL_PRIVATE);
    const restricted = await put('Secure orchard fixture', 'orchard restrictedcanary');
    const caller = owner({ session_kind: 'cron' });
    const fakeScopes = [
      { maxLevel: LEVEL_SECURE, callerId: 'owner' },
      { ...createPrivateReadScope('fixture'), maxLevel: LEVEL_SECURE },
    ];
    const item_ids = [clear.item_id, restricted.item_id];
    for (const scope of fakeScopes) {
      const listInput = { kind: 'items' as const, scope };
      const readInput = { item_ids, scope };
      const searchInput = { query: 'orchard', scope };
      const answerInput = { question: 'Summarize the orchard', item_ids, scope };
      const list = done(await gate.list(caller, listInput));
      const read = done(await gate.read(caller, readInput));
      const search = done(await gate.search(caller, searchInput));
      const answer = done(await gate.answer(caller, answerInput));
      for (const result of [list, read, search, answer]) {
        expect(JSON.stringify(result)).toContain('clearcanary');
        expect(JSON.stringify(result)).not.toContain('restrictedcanary');
      }
    }
  });
});
