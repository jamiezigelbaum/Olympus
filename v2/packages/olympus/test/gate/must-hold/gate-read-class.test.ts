import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../../testkit.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ReadInput,
  type ReadResult,
  type ReadScope,
  secureUnitKey,
  type Store,
} from '../../../../memory-core/src/index.ts';
import { done, type Fixture, limits, owner, required, withGate } from './fixture.ts';

const forms = ['ids', 'span', 'conversation', 'filter'] as const;
type Form = (typeof forms)[number];
const cap = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;

async function conversation(store: Store, title: string) {
  const account = required((await store.listAccounts())[0]);
  return store.upsertConversation({
    account_id: account.id,
    external_id: title,
    kind: 'thread',
    title,
  });
}

function request(form: Form, ids: readonly string[], focus: string, chat: string): ReadInput {
  switch (form) {
    case 'ids':
      return { item_ids: ids };
    case 'span':
      return { span: { item_id: focus, start_char: 0, end_char: 2 } };
    case 'conversation':
      return { conversation_id: chat };
    case 'filter':
      return { filter: {}, order: 'oldest_first' };
  }
}

function rows(result: ReadResult) {
  return [...result.items, ...(result.messages ?? [])].map(({ item_id, text, secure }) => ({
    item_id,
    text,
    secure,
  }));
}

async function approveRead(fixture: Fixture, caller: ReturnType<typeof owner>, input: ReadInput) {
  const prompt = required(done(await fixture.gate.read(caller, input)).approval_required);
  const approval = await fixture.gate.decideApproval(
    caller,
    prompt.approval_id,
    'approve',
    'openclaw',
  );
  expect(approval.status).toBe('approved');
}

async function setFixtureLevel(
  store: Store,
  itemId: string,
  level: typeof LEVEL_PRIVATE | typeof LEVEL_SECURE,
) {
  const result = await store.applyOwnerRuleChange(
    {
      kind: 'set_rule',
      rule: {
        rule_kind: 'tier',
        target_kind: 'item',
        target_id: itemId,
        tier: level,
        source_origin: 'dashboard',
      },
    },
    { tap: 'given', actor: 'owner_dashboard', op: 'fixture', nowMs: 1 },
  );
  expect(result.status).toBe('applied');
}

test('must-hold: one read carries the grant across level changes', async () => {
  const failures: string[] = [];
  for (const mode of ['send_it', 'ask_me_first'] as const) {
    for (const form of forms) {
      for (const change of ['raise', 'lower', 'arrival'] as const) {
        const name = `${mode}/${form}/${change}`;
        const reads: { scope: ReadScope; result: ReadResult }[] = [];
        let probes = 0;
        let beforeBody: (() => Promise<void>) | undefined;
        let watching = false;
        let mutated = false;
        await withGate(
          {
            mode,
            requireRealVerbs: true,
            wrapVerbs: (verbs) => ({
              ...verbs,
              async read(scope, input, options) {
                if (watching && !options?.probe && beforeBody) {
                  const mutate = beforeBody;
                  beforeBody = undefined;
                  await mutate();
                  mutated = true;
                }
                const result = await verbs.read(scope, input, options);
                if (watching) {
                  if (options?.probe) {
                    probes += 1;
                    expect(scope.maxLevel).toBe(LEVEL_PRIVATE);
                    expect(rows(done(result))).toEqual([]);
                    expect(done(result).secure_units).toBeDefined();
                  } else {
                    reads.push({ scope, result: done(result) });
                  }
                }
                return result;
              },
            }),
          },
          async (fixture) => {
            const { gate, store, put, judge } = fixture;
            const chat = await conversation(store, 'Orchard thread');
            const inWindow = form === 'conversation';
            const unitRows = new Map<string, string>();
            const secureIds: string[] = [];
            for (let index = 0; index < (inWindow ? 1 : cap); index += 1) {
              const chatId = inWindow ? chat.id : null;
              const item = await put(`Seed ${index}`, `Stored seed ${index}`, {
                conversation_id: chatId,
              });
              secureIds.push(item.item_id);
              unitRows.set(
                item.item_id,
                secureUnitKey({ id: item.item_id, conversation_id: chatId }),
              );
            }
            const granted = new Set(unitRows.values());
            const chatId = inWindow ? chat.id : null;
            const changing = await put('Changing document', 'Stored changing text', {
              conversation_id: chatId,
            });
            await judge(changing, LEVEL_PRIVATE);
            unitRows.set(
              changing.item_id,
              secureUnitKey({ id: changing.item_id, conversation_id: chatId }),
            );
            const focus = change === 'raise' ? changing.item_id : required(secureIds[0]);
            const input = request(form, [...secureIds, changing.item_id], focus, chat.id);
            if (form === 'span') {
              for (const unit of granted) {
                if (unit !== unitRows.get(focus)) granted.delete(unit);
              }
            }
            const caller = owner();
            if (mode === 'ask_me_first' && granted.size > 0) {
              await approveRead(fixture, caller, input);
            }
            beforeBody = async () => {
              if (change === 'raise') {
                await setFixtureLevel(store, changing.item_id, LEVEL_SECURE);
              } else if (change === 'lower') {
                await setFixtureLevel(store, required(secureIds[0]), LEVEL_PRIVATE);
              } else {
                const arrival = await put('Late message', 'Stored late text', {
                  conversation_id: chat.id,
                  media_kind: 'text',
                });
                unitRows.set(
                  arrival.item_id,
                  secureUnitKey({ id: arrival.item_id, conversation_id: chat.id }),
                );
              }
            };
            watching = true;
            const result = done(await gate.read(caller, input));
            if (probes !== 1) failures.push(`${name}: expected one metadata probe`);
            if (!mutated) failures.push(`${name}: no ordinary read`);
            if (reads.length !== 1) failures.push(`${name}: expected one ordinary read`);
            const read = reads[0];
            if (!read) return;
            if (JSON.stringify(rows(result)) !== JSON.stringify(rows(read.result))) {
              failures.push(`${name}: gate altered the verb's rows`);
            }
            if (read.scope.maxLevel === LEVEL_SECURE) {
              if (
                !read.scope.secureUnits ||
                [...read.scope.secureUnits].some((u) => !granted.has(u))
              ) {
                failures.push(`${name}: scope did not carry only granted units`);
              }
            }
            const released = new Set(
              reads.flatMap(({ result: outcome }) =>
                rows(outcome)
                  .filter(({ text, secure }) => text !== null && secure)
                  .map(({ item_id }) => required(unitRows.get(item_id))),
              ),
            );
            if (released.size > cap || [...released].some((u) => !granted.has(u))) {
              failures.push(`${name}: verb returned Secure text outside the grant or cap`);
            }
            const visible = new Set(
              rows(result)
                .filter(({ text }) => text !== null)
                .map(({ item_id }) => item_id),
            );
            const expectedSeeds =
              form === 'span' ? secureIds.filter((id) => id === focus) : secureIds;
            for (const id of expectedSeeds) {
              if (!visible.has(id)) failures.push(`${name}: a readable seed did not flow`);
            }
          },
        );
      }
    }
  }
  expect(failures).toEqual([]);
});

test('must-hold: approval checks only probe and leave the next call untouched', async () => {
  const failures: string[] = [];
  for (const form of forms) {
    let checking = false;
    let freshnessCalls = 0;
    const bodies: string[] = [];
    const verbCalls: string[] = [];
    await withGate(
      {
        mode: 'ask_me_first',
        requireRealVerbs: true,
        freshness: {
          async requestFreshness() {
            freshnessCalls += 1;
            return { sources: [], all_fresh: true };
          },
        },
        wrapVerbs: (verbs) => ({
          ...verbs,
          async read(scope, input, options) {
            if (checking) verbCalls.push(options?.probe ? 'probe' : 'ordinary read');
            return verbs.read(scope, input, options);
          },
        }),
      },
      async ({ store, makeGate, put, judge, modelInputs, dataDir }) => {
        const openChat = await conversation(store, 'Private thread');
        const mixedChat = await conversation(store, 'Mixed thread');
        const clear = await put('Private row', 'Private check canary', {
          conversation_id: mixedChat.id,
        });
        await judge(clear, LEVEL_PRIVATE);
        const secure = await put('Secure row', 'Secure check canary', {
          conversation_id: mixedChat.id,
        });
        const open = await put('Unrestricted row', 'Unrestricted body', {
          conversation_id: openChat.id,
        });
        await judge(open, LEVEL_PRIVATE);
        const gate = makeGate({
          ...store,
          async getItem(...args) {
            const row = await store.getItem(...args);
            if (checking && row?.body_text) bodies.push(row.body_text);
            return row;
          },
          async getItems(...args) {
            const items = await store.getItems(...args);
            if (checking) {
              for (const row of items) {
                if (row.body_text) bodies.push(row.body_text);
              }
            }
            return items;
          },
          async getConversationWindow(...args) {
            const items = await store.getConversationWindow(...args);
            if (checking) {
              for (const row of items) {
                if (row.body_text) bodies.push(row.body_text);
              }
            }
            return items;
          },
          async listItems(...args) {
            const page = await store.listItems(...args);
            if (checking)
              for (const row of page.items) if (row.body_text) bodies.push(row.body_text);
            return page;
          },
        });
        const caller = owner();
        const turn = required(caller.turn);
        const held = request(form, [clear.item_id, secure.item_id], secure.item_id, mixedChat.id);
        const flows = request(form, [open.item_id], open.item_id, openChat.id);
        if (form === 'filter') flows.filter = { conversation_id: openChat.id };

        for (const [label, input] of [
          ['held', held],
          ['flows', flows],
        ] as const) {
          const callId = `check-${form}-${label}`;
          const freshBefore = freshnessCalls;
          const modelsBefore = modelInputs.length;
          verbCalls.length = 0;
          bodies.length = 0;
          checking = true;
          const prompt = await gate.checkApproval(caller, {
            verb: 'read',
            turn,
            input: { ...input, call_id: callId },
          });
          checking = false;
          if (verbCalls.join() !== 'probe')
            failures.push(`${form}/${label}: expected only a probe`);
          if (bodies.length) failures.push(`${form}/${label}: gate fetched a Private body`);
          if (freshnessCalls !== freshBefore)
            failures.push(`${form}/${label}: requested freshness`);
          if (modelInputs.length !== modelsBefore)
            failures.push(`${form}/${label}: called a model`);
          if ((await readdir(dataDir)).includes('audit.jsonl')) {
            const audit = await readFile(join(dataDir, 'audit.jsonl'), 'utf8');
            if (audit.trim()) failures.push(`${form}/${label}: wrote a release audit`);
          }
          if (JSON.stringify(prompt).includes('check canary')) {
            failures.push(`${form}/${label}: returned body text`);
          }
          if (Boolean(prompt) !== (label === 'held')) {
            failures.push(`${form}/${label}: wrong approval decision`);
          }
          const next = done(await gate.read(caller, input));
          expect(next.approval_required?.approval_id ?? null).toBe(prompt?.approval_id ?? null);
          // Reuse the preflight ID for a different ordinary read. A registered probe would collide.
          const reused = done(
            await gate.read(caller, { item_ids: [open.item_id], call_id: callId }),
          );
          expect(rows(reused).map(({ text }) => text)).toEqual(['Unrestricted body']);
        }

        const otherIds = [];
        for (let index = 0; index < cap; index += 1) {
          const item = await put(`Other unit ${index}`, `Other Secure text ${index}`);
          otherIds.push(item.item_id);
        }
        const fullTurn = { item_ids: otherIds };
        const prompt = done(await gate.read(caller, fullTurn)).approval_required;
        if (!prompt) {
          failures.push(`${form}: the check consumed the turn budget`);
          return;
        }
        await gate.decideApproval(caller, prompt.approval_id, 'approve', 'openclaw');
        const released = rows(done(await gate.read(caller, fullTurn)));
        if (released.filter(({ text }) => text !== null).length !== cap) {
          failures.push(`${form}: the check consumed the turn budget`);
        }
      },
    );
  }
  expect(failures).toEqual([]);
});

test('must-hold: an approval releases only the Secure units it named', async () => {
  const returned: string[] = [];
  let replaying = false;
  await withGate(
    {
      mode: 'ask_me_first',
      requireRealVerbs: true,
      wrapVerbs: (verbs) => ({
        ...verbs,
        async read(scope, input, options) {
          const result = await verbs.read(scope, input, options);
          if (replaying && !options?.probe) {
            for (const row of rows(done(result))) {
              if (row.secure && row.text !== null) returned.push(row.item_id);
            }
          }
          return result;
        },
      }),
    },
    async (fixture) => {
      const { gate, store, put, judge } = fixture;
      const named = await put('Named Secure document', 'Authorized orchard text');
      const later = await put('Initially Private document', 'Unapproved orchard text');
      await judge(later, LEVEL_PRIVATE);
      const caller = owner();
      const input = { item_ids: [named.item_id, later.item_id] };
      await approveRead(fixture, caller, input);
      await setFixtureLevel(store, later.item_id, LEVEL_SECURE);
      replaying = true;

      const result = done(await gate.read(caller, input));
      expect(rows(result).find(({ item_id }) => item_id === named.item_id)?.text).toBe(
        'Authorized orchard text',
      );
      expect(rows(result).find(({ item_id }) => item_id === later.item_id)?.text).toBeNull();
      expect(result.omitted_secure_count).toBe(1);
      expect(returned).toEqual([named.item_id]);
    },
  );
});
