// Class door: Gate.read and Gate.acknowledgeDelivery, on the real store and verbs.
import { expect, test } from '../../../../../testkit.ts';
import { LEVEL_PRIVATE, type ReadInput } from '../../../../memory-core/src/index.ts';
import { EngineApiError } from '../../../src/contracts.ts';
import { done, limits, owner, required, withGate } from './fixture.ts';

const marker = 'Secure, sent at your request';

test('must-hold: only an acknowledged send says Secure text was sent', async () => {
  const unexpected: Record<string, string[]> = {};
  const window = limits.TURN_FALLBACK_WINDOW_MS;
  for (const mode of ['send_it', 'ask_me_first'] as const) {
    await withGate({ mode, requireRealVerbs: true }, async (fixture) => {
      let now = 1;
      const { gate } = fixture.makeGateBundle(() => now);
      const account = required((await fixture.store.listAccounts())[0]);
      const conversation = await fixture.store.upsertConversation({
        account_id: account.id,
        external_id: 'orchard chat',
        kind: 'dm',
        title: 'Orchard chat',
      });
      const secureDocument = 'Canary in the orchard ledger';
      const secureMessage = 'Canary in the morning message';
      const secondSecureMessage = 'Canary in the evening message';
      const secureParagraph = 'Canary in the long archive';
      const paragraph = secureParagraph.padEnd(limits.DIRECT_SEND_PART_MAX_CHARS / 2, '·');
      const archive = (paragraph + '\n\n').repeat(limits.DIRECT_SEND_MAX_INLINE_PARTS * 2 + 1);
      const document = await fixture.put('Orchard ledger', secureDocument);
      const message = await fixture.put('Morning', secureMessage, {
        conversation_id: conversation.id,
        authored_at: 1,
      });
      await fixture.put('Evening', secondSecureMessage, {
        conversation_id: conversation.id,
        authored_at: 2,
      });
      const plain = await fixture.put('Orchard index', 'Public notes for the owner');
      await fixture.judge(plain, LEVEL_PRIVATE);
      const long = await fixture.put('Orchard archive', archive);
      const shapes: { name: string; input: ReadInput; secrets: string[] }[] = [
        { name: 'document', input: { item_ids: [document.item_id] }, secrets: [secureDocument] },
        {
          name: 'messages',
          input: { conversation_id: conversation.id },
          secrets: [secureMessage, secondSecureMessage],
        },
        {
          name: 'mixed',
          input: { item_ids: [document.item_id, plain.item_id] },
          secrets: [secureDocument],
        },
        {
          name: 'filtered messages',
          input: { filter: { conversation_id: conversation.id } },
          secrets: [secureMessage, secondSecureMessage],
        },
        {
          name: 'attachment',
          input: { item_ids: [long.item_id] },
          secrets: [secureParagraph],
        },
        {
          name: 'span',
          input: {
            span: { item_id: message.item_id, start_char: 0, end_char: secureMessage.length },
          },
          secrets: [secureMessage],
        },
      ];
      for (const { name, input, secrets } of shapes) {
        for (const ending of ['failed', 'not confirmed', 'late ack', 'no ack', 'sent'] as const) {
          const caller = owner({ turn_id: `${name}/${ending}` });
          const request = { ...input, send_to_owner: true };
          if (mode === 'ask_me_first') {
            const prompt = required(
              await gate.checkApproval(caller, {
                verb: 'read',
                input: request,
                turn: required(caller.turn),
              }),
            );
            await gate.decideApproval(caller, prompt.approval_id, 'approve', 'openclaw');
          }
          const read = done(await gate.read(caller, request));
          const { direct_send_handoff: handoffField, ...unconfirmed } = read;
          const handoff = required(handoffField);
          const hostPayload = JSON.stringify(handoff);
          for (const secret of secrets) {
            expect(hostPayload).toContain(secret);
          }
          expect(handoff.mode).toBe(name === 'attachment' ? 'text_attachment' : 'inline_parts');

          let reply = unconfirmed;
          if (ending === 'failed' || ending === 'sent') {
            const ack = await gate.acknowledgeDelivery(caller, handoff.delivery_id, {
              status: ending,
              parts_sent: ending === 'failed' ? 0 : handoff.attachment ? 1 : handoff.parts.length,
            });
            expect(ack.acknowledged).toBe(true);
            reply = { ...ack.result, status: 'done' };
          }
          if (ending === 'not confirmed' || ending === 'late ack') {
            now += window + 1;
          }
          if (ending === 'not confirmed') {
            const nextTurn = owner({ turn_id: `${name}/after delivery window` });
            done(await gate.list(nextTurn, { kind: 'items' }));
          }
          if (ending === 'late ack') {
            let reason: unknown;
            try {
              await gate.acknowledgeDelivery(caller, handoff.delivery_id, { status: 'sent' });
            } catch (error) {
              if (!(error instanceof EngineApiError)) throw error;
              reason = error.detail?.reason;
            }
            expect(reason).toBe('expired');
          }

          const sent = ending === 'sent';
          const serialized = JSON.stringify(reply);
          const issues: string[] = [];
          if (serialized.includes(marker) !== sent) issues.push('Secure sent marker');
          if (serialized.includes('sent_to_owner') !== sent) issues.push('sent_to_owner');
          if (serialized.includes('"direct_send"') !== sent) issues.push('direct_send');
          if (secrets.some((secret) => serialized.includes(secret))) issues.push('Secure text');
          if (sent) {
            expect(reply.direct_send?.sent).toBe(true);
          } else {
            expect(serialized).toContain('send_not_confirmed');
          }
          if (issues.length > 0) unexpected[`${mode}/${name}/${ending}`] = issues;
        }
      }
    });
  }
  expect(unexpected).toEqual({});
});
