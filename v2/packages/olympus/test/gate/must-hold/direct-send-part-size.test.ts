// Class door: Gate.read with send_to_owner, using the real store and verbs.
import { expect, test } from '../../../../../testkit.ts';
import { done, limits, owner, ownerTarget, required, withGate } from './fixture.ts';

test('must-hold: whole direct-send parts fit and preserve the stored text', async () => {
  const maxPartChars = limits.DIRECT_SEND_PART_MAX_CHARS;
  const boundaryRadius = 80; // Round 10's generated grid radius in characters.
  const authoredAt = 1;
  const separator = '\n\n';
  const date = new Date(authoredAt).toISOString();
  const headingSuffix = ` | Unknown sender | ${date} | part 1 of 1${separator}`;
  const headingLengths = [headingSuffix.length + 1, maxPartChars / 2, maxPartChars * 2];
  for (let offset = -boundaryRadius; offset <= boundaryRadius; offset += 1) {
    headingLengths.push(maxPartChars + offset);
  }
  const paragraph = '  Café 🍐  '.padEnd(maxPartChars / 2, '.');
  const bodies = ['', 'é', `${paragraph}\r\n\r\n${paragraph}\r\n`];
  let longestPart = 0;
  const headingsWithoutRoomSentInline: number[] = [];

  await withGate({ requireRealVerbs: true }, async ({ gate, put }) => {
    for (const headingLength of headingLengths) {
      const title = 'T'.repeat(headingLength - headingSuffix.length);
      for (const body of bodies) {
        const caseId = `${headingLength}/${body.length}`;
        const item = await put(caseId, body, { title, authored_at: authoredAt });
        const caller = owner({ turn_id: caseId });
        const reply = done(
          await gate.read(caller, { item_ids: [item.item_id], send_to_owner: true }),
        );
        const handoff = required(reply.direct_send_handoff);
        expect(handoff.owner_target).toBe(ownerTarget);

        if (headingLength === headingLengths[0] && body.length === 1) {
          expect(handoff.mode).toBe('inline_parts');
        }
        if (headingLength >= maxPartChars && handoff.mode === 'inline_parts') {
          headingsWithoutRoomSentInline.push(headingLength);
        }
        if (handoff.mode === 'text_attachment') {
          expect(handoff.parts).toHaveLength(0);
          expect(required(handoff.attachment).content).toBe(body);
          continue;
        }
        expect(handoff.parts.length).toBeGreaterThan(0);
        let delivered = '';
        for (const part of handoff.parts) {
          longestPart = Math.max(longestPart, part.text.length);
          const bodyStart = part.text.indexOf(separator);
          expect(bodyStart).toBeGreaterThanOrEqual(0);
          delivered += part.text.slice(bodyStart + separator.length);
        }
        expect(delivered).toBe(body);
      }
    }
  });

  expect(longestPart).toBeLessThanOrEqual(maxPartChars);
  expect(headingsWithoutRoomSentInline).toEqual([]);
});
