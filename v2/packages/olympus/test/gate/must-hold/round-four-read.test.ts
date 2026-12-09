import { expect, test } from '../../../../../testkit.ts';
import {
  done,
  owner,
  privateText,
  secretText,
  secureText,
  seedCanaries,
  withGate,
} from './fixture.ts';

const cases = [
  ['Private'],
  ['Secure'],
  ['Secret'],
  ['Private', 'Secure'],
  ['Private', 'Secret'],
  ['Secure', 'Secret'],
  ['Private', 'Secure', 'Secret'],
] as const;

test('must-hold: one verbatim fallback', async () => {
  const failures: Record<string, string[]> = {};
  for (const mode of ['ask_me_first', 'send_it'] as const) {
    await withGate({ mode, requireRealVerbs: true }, async (fixture) => {
      const [privateId, secureId, secretId] = await seedCanaries(fixture);
      const docs = {
        Private: { id: privateId, text: privateText, title: 'published notes' },
        Secure: { id: secureId, text: secureText, title: 'restricted notes' },
        Secret: { id: secretId, text: secretText, title: 'sealed notes' },
      };
      for (const supports_direct_send of [false, true]) {
        for (const send_to_owner of [true, false]) {
          for (const levels of cases) {
            const gate = fixture.makeGate();
            const caller = owner({ supports_direct_send });
            const app = supports_direct_send
              ? caller
              : { ...caller, token: { ...caller.token, surface: 'mcp' as const } };
            const item_ids = levels.map((level) => docs[level].id);
            const result = done(await gate.read(app, { item_ids, send_to_owner }));
            const handoff = result.direct_send_handoff;
            const canSend = supports_direct_send && send_to_owner;
            const hostText = handoff?.parts.map((part) => part.text).join('') ?? '';
            const hostAttachment = handoff?.attachment?.content ?? '';
            const held = levels.some((level) => level === 'Secure' && mode === 'ask_me_first');
            const errors: string[] = [];
            if (held !== !!result.approval_required) errors.push('wrong approval state');
            if (!canSend && handoff) errors.push('unexpected direct send');

            for (const level of levels) {
              const { id, text, title } = docs[level];
              const item = result.items.find((row) => row.item_id === id);
              const sent = hostText.includes(text) || hostAttachment.includes(text);
              if (level === 'Secret') {
                if (sent || JSON.stringify(result).includes(text)) errors.push('Secret exposed');
                continue;
              }
              if (level === 'Secure' && held) {
                const marked = item?.text === null && item.omitted_reason === 'secure_withheld';
                const named = result.approval_required?.summary.includes(title);
                if ((!marked && !named) || sent || item?.text) errors.push('Secure hold lost');
                if (result.omitted_secure_count !== 1) errors.push('Secure hold not counted');
                continue;
              }
              const verbatim = item?.text === text && item.verbatim;
              if (canSend && !held ? !sent : !verbatim && !(canSend && sent)) {
                errors.push(`${level} exact text missing`);
              }
            }
            if (errors.length) {
              const label = `${mode} / direct=${supports_direct_send} / send=${send_to_owner}`;
              failures[`${label} / ${levels.join('+')}`] = errors;
            }
          }
        }
      }
    });
  }
  expect(failures).toEqual({});
});
