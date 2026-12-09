// Class door: Gate.read and Gate.acknowledgeDelivery. Exact bytes and targeting are checked
// at handoff; the receipt and sent reason are checked after the host acknowledges.
import { expect, test } from '../../../../../testkit.ts';
import { done, owner, ownerTarget, privateText, required, withGate } from './fixture.ts';

test('must-hold: direct send uses only the policy target and preserves exact bytes', async () => {
  await withGate({}, async ({ gate, put }) => {
    const item = await put('Exact delivery fixture', privateText);
    const caller = owner();
    const forgedDestination = 'other:fixture';
    const turn = {
      ...required(caller.turn),
      delivery_context: { to: forgedDestination },
    };
    const input = {
      item_ids: [item.item_id],
      send_to_owner: true,
      target: forgedDestination,
      to: forgedDestination,
    };
    const result = done(await gate.read({ ...caller, turn }, input));
    const handoff = required(result.direct_send_handoff);
    expect(handoff.owner_target).toBe(ownerTarget);
    expect(JSON.stringify(handoff)).not.toContain(forgedDestination);
    expect(handoff.parts).toHaveLength(1);
    const part = required(handoff.parts[0]).text;
    expect(part).toContain('Exact delivery fixture');
    expect(Buffer.from(part.slice(-privateText.length))).toEqual(Buffer.from(privateText));
    expect(result.direct_send).toBeUndefined();
    const { direct_send_handoff: _handoff, ...agentResult } = result;
    expect(JSON.stringify(agentResult)).not.toContain(privateText.trim());
    expect(result.items).toHaveLength(1);
    const sentItem = required(result.items[0]);
    expect(sentItem.item_id).toBe(item.item_id);
    expect(sentItem.text).toBeNull();
    expect(sentItem.heading).toBeNull();
    expect(sentItem.omitted_reason).toBe('send_not_confirmed');

    const acknowledgement = await gate.acknowledgeDelivery(
      { ...caller, turn },
      handoff.delivery_id,
      { status: 'sent', parts_sent: handoff.parts.length },
    );
    expect(acknowledgement.acknowledged).toBe(true);
    expect(acknowledgement.result.direct_send).toEqual({
      sent: true,
      chars: privateText.length,
      parts: 1,
    });
    expect(acknowledgement.result.items).toEqual([
      { ...sentItem, omitted_reason: 'sent_to_owner' },
    ]);

    const noDirectSend = owner({ supports_direct_send: false });
    const fallback = done(await gate.read(noDirectSend, input));
    const verbatim = required(fallback.items[0]);
    expect(fallback.direct_send_handoff).toBeUndefined();
    expect(verbatim.verbatim).toBe(true);
    expect(verbatim.total_chars).toBe(privateText.length);
    expect(verbatim.exact_text_url).toBeTruthy();
    expect(Buffer.from(required(verbatim.text))).toEqual(Buffer.from(privateText));
  });
});
