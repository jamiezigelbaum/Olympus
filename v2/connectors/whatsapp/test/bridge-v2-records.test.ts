import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  FORWARDED_ORIGIN_UNKNOWN,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
} from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { whatsappConnector } from '../src/index.ts';

function makeHandler(stateDir: string) {
  return (req: ConnectorHttpRequest): ConnectorHttpResponse => {
    const target = fileURLToPath(req.url);
    if (!existsSync(target)) {
      return { outcome: 'item_bad', status: 404, message: `not found: ${target}` };
    }
    if (statSync(target).isDirectory()) {
      return {
        outcome: 'ok',
        status: 200,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify(readdirSync(target).sort()),
      };
    }
    return {
      outcome: 'ok',
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      bodyText: readFileSync(target, 'utf8'),
    };
  };
}

describe('WhatsApp bridge v2 versioned spool records (R42, Amendment 7)', () => {
  test('distinguishes version-2 absent facts from unversioned v1 unknown facts, reads alt IDs with provenance, drops quoted_text, and handles channel/unknown forwards, edits, and reactions', async () => {
    await withTempDir('olympus-l7-v2rec-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

      const records = [
        // 1. Plain v2 record (no quote/forward/edit): zero unknown_facts
        {
          record_version: 2,
          id: 'v2-plain',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '420001@lid',
          sender_alt_jid: '15550100@s.whatsapp.net',
          sender_alt_source: 'message',
          sender_name: 'Zoe L.',
          sender_contact_name: 'Zoë Laurent',
          from_me: false,
          timestamp: '2026-12-08T10:00:00Z',
          text: 'Plain v2 message',
        },
        // 2. v2 record from unmapped LID: ONLY sender_phone_jid is unknown
        {
          record_version: 2,
          id: 'v2-unmapped',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '999999@lid',
          sender_name: '',
          from_me: false,
          timestamp: '2026-12-08T10:01:00Z',
          text: 'Unmapped LID in v2',
        },
        // 3. v2 record from phone with bridge_map LID + 1:1 DM chat_alt_jid
        {
          record_version: 2,
          id: 'v2-dm-alt',
          chat_jid: '420002@lid',
          chat_alt_jid: '15550200@s.whatsapp.net',
          chat_alt_source: 'message',
          chat_name: 'Sam',
          sender_jid: '15550200@s.whatsapp.net',
          sender_alt_jid: '420002@lid',
          sender_alt_source: 'bridge_map',
          sender_name: 'Sam',
          from_me: false,
          timestamp: '2026-12-08T10:02:00Z',
          text: 'DM with chat_alt_jid',
        },
        // 4. v2 quote with author IDs (no quoted_text)
        {
          record_version: 2,
          id: 'v2-quote',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:03:00Z',
          text: 'Replying to Zoe',
          quoted_message_id: 'v2-plain',
          quoted_author_jid: '420001@lid',
          quoted_author_alt_jid: '15550100@s.whatsapp.net',
          quoted_author_alt_source: 'bridge_map',
        },
        // 5. v2 quote without participant -> quoted_author is unknown
        {
          record_version: 2,
          id: 'v2-quote-no-author',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:04:00Z',
          text: 'Replying without participant',
          quoted_message_id: 'v2-plain',
        },
        // 6. Legacy v1 quote containing quoted_text -> quoted_text MUST be dropped
        {
          id: 'v1-legacy-quote',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:05:00Z',
          text: 'Legacy reply',
          reply_to_id: 'v2-plain',
          quoted_author: 'Zoë Laurent',
          quoted_text: 'SECURE_MESSAGE_MUST_NOT_LEAK',
        },
        // 7. v2 plain forward (no origin -> FORWARDED_ORIGIN_UNKNOWN)
        {
          record_version: 2,
          id: 'v2-fwd-plain',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:06:00Z',
          text: 'Forwarded text',
          forwarded: true,
        },
        // 8. v2 channel forward
        {
          record_version: 2,
          id: 'v2-fwd-channel',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:07:00Z',
          text: 'Channel bulletin',
          forwarded: true,
          forwarded_channel_jid: '120363999@newsletter',
          forwarded_channel_name: 'Meridian Dispatch',
        },
        // 9. v2 edit
        {
          record_version: 2,
          id: 'v2-edit-evt',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '420001@lid',
          sender_alt_jid: '15550100@s.whatsapp.net',
          sender_alt_source: 'message',
          sender_name: 'Zoe L.',
          from_me: false,
          timestamp: '2026-12-08T10:08:00Z',
          text: 'Edited plain v2 message',
          message_kind: 'edit',
          edited_target_id: 'v2-plain',
        },
        // 10. v2 reaction
        {
          record_version: 2,
          id: 'v2-react-evt',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:09:00Z',
          text: '',
          media_type: 'reaction',
          reaction_target_id: 'v2-plain',
          reaction_target_chat_jid: '1203630111@g.us',
          reaction_key: '🔥',
          reaction_removed: false,
        },
        // 11. Old unversioned v1 record without extra fields -> still reads & marks unknown_facts
        {
          id: 'v1-old',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:10:00Z',
          text: 'Old v1 spool line',
        },
      ];

      writeFileSync(
        join(spoolDir, '2026-12-08.jsonl'),
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeHandler(stateDir),
      });
      const res = await whatsappConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(records.length);

      const items = handle.emittedBatches.flatMap((b) => b.items);
      const findLive = (id: string) =>
        items.find((i) => i.external_id === id && i.message_kind !== 'edit')!;

      // 1. Plain v2 record: provenance preserved, zero unknown_facts
      const plain = findLive('v2-plain');
      expect(plain.metadata?.['unknown_facts']).toBeUndefined();
      expect(plain.metadata?.['record_version']).toBe(2);
      expect(plain.metadata?.['sender_alt_source']).toBe('message');
      expect(plain.sender?.identities.find((i) => i.kind === 'phone')?.link_reason).toBe(
        'whatsapp_alt_message',
      );
      expect(plain.sender?.identities.find((i) => i.kind === 'whatsapp_lid')?.link_reason).toBe(
        'whatsapp_lid',
      );

      // 2. Unmapped LID in v2: only sender_phone_jid is unknown
      const unmapped = findLive('v2-unmapped');
      expect(unmapped.metadata?.['unknown_facts']).toEqual(['sender_phone_jid']);

      // 3. DM with chat_alt_jid resolves canonical phone DM conversation + bridge_map link_reason
      const dmAlt = findLive('v2-dm-alt');
      expect(dmAlt.conversation_external_id).toBe('15550200@s.whatsapp.net');
      expect(dmAlt.metadata?.['chat_alt_jid']).toBe('15550200@s.whatsapp.net');
      expect(dmAlt.metadata?.['chat_alt_source']).toBe('message');
      expect(dmAlt.sender?.identities.find((i) => i.kind === 'whatsapp_lid')?.link_reason).toBe(
        'whatsapp_alt_bridge_map',
      );

      // 4. v2 quote: reply_to_external_ids + author IDs, no quoted_text, no unknown_facts
      const quote = findLive('v2-quote');
      expect(quote.reply_to_external_ids).toEqual(['v2-plain']);
      expect(quote.sender?.quoted_author).toBe('+15550100');
      expect(quote.metadata?.['quoted_author_jid']).toBe('420001@lid');
      expect(quote.metadata?.['quoted_author_alt_jid']).toBe('15550100@s.whatsapp.net');
      expect(quote.metadata?.['quoted_author_alt_source']).toBe('bridge_map');
      expect(quote.metadata?.['quoted_text']).toBeUndefined();
      expect(quote.metadata?.['unknown_facts']).toBeUndefined();

      // 5. v2 quote without participant marks quoted_author unknown
      const quoteNoAuth = findLive('v2-quote-no-author');
      expect(quoteNoAuth.reply_to_external_ids).toEqual(['v2-plain']);
      expect(quoteNoAuth.sender?.quoted_author).toBeUndefined();
      expect(quoteNoAuth.metadata?.['unknown_facts']).toEqual(['quoted_author']);

      // 6. Legacy v1 quote drops quoted_text completely
      const legacyQuote = findLive('v1-legacy-quote');
      expect(legacyQuote.reply_to_external_ids).toEqual(['v2-plain']);
      expect(legacyQuote.sender?.quoted_author).toBe('Zoë Laurent');
      expect(legacyQuote.metadata?.['quoted_text']).toBeUndefined();
      expect(JSON.stringify(legacyQuote)).not.toContain('SECURE_MESSAGE_MUST_NOT_LEAK');

      // 7. v2 plain forward -> FORWARDED_ORIGIN_UNKNOWN, sender stays forwarder
      const fwdPlain = findLive('v2-fwd-plain');
      expect(fwdPlain.sender?.forwarded_from).toBe(FORWARDED_ORIGIN_UNKNOWN);
      expect(fwdPlain.sender?.identities[0]?.value_norm).toBe('+15550102');
      expect(fwdPlain.metadata?.['unknown_facts']).toBeUndefined();

      // 8. v2 channel forward -> channel name + channel JID in metadata
      const fwdChan = findLive('v2-fwd-channel');
      expect(fwdChan.sender?.forwarded_from).toBe('Meridian Dispatch');
      expect(fwdChan.sender?.identities[0]?.value_norm).toBe('+15550102');
      expect(fwdChan.metadata?.['forwarded_channel_jid']).toBe('120363999@newsletter');
      expect(fwdChan.metadata?.['forwarded_channel_name']).toBe('Meridian Dispatch');
      expect(fwdChan.metadata?.['unknown_facts']).toBeUndefined();

      // 9. v2 edit -> targets edited external_id, message_kind 'edit', no parent_external_id
      const edit = items.find((i) => i.message_kind === 'edit')!;
      expect(edit.external_id).toBe('v2-plain');
      expect(edit.parent_external_id).toBeUndefined();
      expect(edit.body_text).toBe('Edited plain v2 message');
      expect(edit.metadata?.['edit_event_id']).toBe('v2-edit-evt');

      // 10. v2 reaction -> reply_to_external_ids, never parent_external_id
      const react = findLive('v2-react-evt');
      expect(react.message_kind).toBe('reaction');
      expect(react.parent_external_id).toBeUndefined();
      expect(react.reply_to_external_ids).toEqual(['v2-plain']);
      expect(react.body_text).toBe('🔥');

      // 11. Old unversioned v1 record still reads and marks unrecorded facts as unknown
      const oldV1 = findLive('v1-old');
      expect(oldV1.body_text).toBe('Old v1 spool line');
      expect(oldV1.metadata?.['unknown_facts']).toEqual([
        'forwarded_from',
        'quoted_author',
        'edit_state',
      ]);
    });
  });
});
