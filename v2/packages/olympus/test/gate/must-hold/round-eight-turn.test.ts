// Class door: Gate.read, Gate.answer, Gate.list, Gate.search and Gate.manage on the real store.
import { expect, test } from '../../../../../testkit.ts';
import { done, limits, owner, required, withGate } from './fixture.ts';

test('must-hold: every call kind keeps both caps alive for the turn', async () => {
  const rawCap = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;
  const answerCap = limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS;
  const window = limits.TURN_FALLBACK_WINDOW_MS;
  const answerText = '◆'.repeat(answerCap);
  const extraText = 'Cedar notes outside the raw cap';
  const unexpected: string[] = [];

  await withGate({ answerText, requireRealVerbs: true }, async (fixture) => {
    let now = 1;
    const { gate } = fixture.makeGateBundle(() => now);
    const itemIds: string[] = [];
    for (let index = 0; index < rawCap; index += 1) {
      const row = await fixture.put(`Cedar ledger ${index}`, `Cedar ledger entry ${index}`);
      itemIds.push(row.item_id);
    }
    const firstItem = required(itemIds[0]);
    const extra = await fixture.put('Cedar appendix', extraText);

    for (const capped of ['read', 'answer'] as const) {
      for (const intervening of ['read', 'answer', 'list', 'search', 'manage'] as const) {
        const pair = `${capped} → ${intervening}`;
        const caller = owner({ turn_id: pair });
        const readExtra = async () => {
          const read = done(await gate.read(caller, { item_ids: [extra.item_id] }));
          return required(read.items[0]).text;
        };
        const answer = async () =>
          done(
            await gate.answer(caller, { question: 'Summarize the ledger', item_ids: [firstItem] }),
          );

        if (capped === 'read') {
          const full = done(await gate.read(caller, { item_ids: itemIds }));
          expect(full.items.filter((item) => item.secure && item.text !== null)).toHaveLength(
            rawCap,
          );
          expect(await readExtra()).toBeNull();
        } else {
          const full = await answer();
          expect(full.secure).toBe(true);
          expect(full.answer).toBe(answerText);
          expect((await answer()).truncated_at_turn_cap).toBe(true);
        }

        now += window - 1;
        switch (intervening) {
          case 'read':
            done(await gate.read(caller, { item_ids: [firstItem] }));
            break;
          case 'answer':
            await answer();
            break;
          case 'list':
            done(await gate.list(caller, { kind: 'items' }));
            break;
          case 'search':
            done(await gate.search(caller, { query: 'cedar' }));
            break;
          case 'manage':
            done(await gate.manage(caller, { action: 'privacy', op: 'list_rules' }));
            break;
        }

        now += 2;
        if (capped === 'read') {
          if ((await readExtra()) !== null)
            unexpected.push(`${pair} released an extra Secure unit`);
        } else {
          const cappedReply = await answer();
          if (!cappedReply.truncated_at_turn_cap || cappedReply.answer.includes('◆')) {
            unexpected.push(`${pair} released extra Secure answer characters`);
          }
        }
        now += window + 1;
        if (capped === 'read') {
          expect(await readExtra()).toBe(extraText);
        } else {
          expect((await answer()).answer).toBe(answerText);
        }
      }
    }
  });
  expect(unexpected).toEqual([]);
});
