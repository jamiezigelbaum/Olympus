import {
  createConnectorRegistry,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
  type CustomSessionContext,
  type NormalizedItem,
} from '@olympus/memory-core';
import {
  createScriptedConnectorContext,
  runConnectorConformance,
} from '@olympus/memory-core/conformance/connector';
import { describe, expect, test } from '../../../testkit.ts';
import { FIXTURE_CFG, isoOffset } from '../../../proving-ground/archive/formats.ts';
import { GROUPS, PEOPLE, PLANTED_FACTS } from '../../../proving-ground/archive/world.ts';
import {
  WHATSAPP_DESCRIPTOR,
  createWhatsAppConnector,
  whatsappConnector,
} from '../src/index.ts';

const [owner, jose, zoe, lukasz, ana, , , unsaved] = PEOPLE;

/**
 * Exact 13-event stream matching `v2/proving-ground/archive/connector-fixtures.ts:41-56`
 * built directly from LH's `PEOPLE`, `GROUPS`, `PLANTED_FACTS`, `FIXTURE_CFG`, and `isoOffset`
 * (avoids spawning macOS `/usr/bin/say` in headless test environments while keeping every event identical).
 */
function buildLhWhatsAppStreamJsonl(): string {
  const dm = zoe!.waJid!;
  const events = [
    { id: 'wa-ev-1', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waJid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-96), text: 'Checking in on the Lisbon shipment date.' },
    { id: 'wa-ev-2', chat_jid: dm, chat_name: zoe!.name, sender_jid: owner!.waJid, sender_name: owner!.name, from_me: true, timestamp: isoOffset(-95), text: `Let us ${PLANTED_FACTS.dmQuotePhrase} so the glaze cures properly.`, reply_to_id: 'wa-ev-1', quoted_author: zoe!.name, quoted_text: 'Checking in on the Lisbon shipment date.' },
    { id: 'wa-ev-3', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-92), text: 'Updated: Thursday at 14:30 works best.', message_kind: 'edit', edited_target_id: 'wa-ev-1' },
    { id: 'wa-ev-4', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-40), text: '', media_type: 'audio', media_path: 'whatsapp-media/wa-vn-en-01.wav', media_mime: 'audio/wav', media_duration_seconds: 8, download_status: 'downloaded' },
    { id: 'wa-ev-4b', chat_jid: ana!.waJid, chat_name: ana!.name, sender_jid: ana!.waJid, sender_name: ana!.name, sender_contact_name: ana!.name, from_me: false, timestamp: isoOffset(-12), text: '', media_type: 'audio', media_path: 'whatsapp-media/wa-vn-pt-long.wav', media_mime: 'audio/wav', media_duration_seconds: 26, download_status: 'downloaded' },
    { id: 'wa-ev-4c', chat_jid: ana!.waJid, chat_name: ana!.name, sender_jid: owner!.waJid, sender_name: owner!.name, from_me: true, timestamp: isoOffset(-6), text: '', media_type: 'audio', media_path: 'whatsapp-media/wa-vn-self-01.wav', media_mime: 'audio/wav', media_duration_seconds: 5, download_status: 'downloaded' },
    { id: 'wa-ev-5', chat_jid: GROUPS.studioJid, chat_name: GROUPS.studioName, sender_jid: lukasz!.waJid, sender_name: lukasz!.name, sender_contact_name: lukasz!.name, from_me: false, timestamp: isoOffset(-70), text: `We should ${PLANTED_FACTS.groupQuotePhrase} for durability.` },
    { id: 'wa-ev-6', chat_jid: GROUPS.studioJid, chat_name: GROUPS.studioName, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-69), text: '', media_type: 'reaction', reaction_target_id: 'wa-ev-5', reaction_target_chat_jid: GROUPS.studioJid, reaction_key: '👍', reaction_removed: false, reaction_sender_timestamp_ms: Date.parse(isoOffset(-69)) },
    { id: 'wa-ev-7', chat_jid: GROUPS.studioJid, chat_name: GROUPS.studioName, sender_jid: jose!.waJid, sender_name: jose!.name, sender_contact_name: jose!.name, from_me: false, timestamp: isoOffset(-60), text: 'Courier confirmed pallet delivery before noon.', forwarded_from: `${PLANTED_FACTS.carrierName} Dispatch` },
    { id: 'wa-ev-8', chat_jid: GROUPS.studioJid, chat_name: GROUPS.studioName, sender_jid: unsaved!.waLid, sender_name: '', from_me: false, timestamp: isoOffset(-50), text: 'Dropped the courier parcel at the side entrance gate.' },
    { id: 'wa-ev-9', chat_jid: GROUPS.ptJid, chat_name: GROUPS.ptName, sender_jid: jose!.waJid, sender_name: jose!.name, sender_contact_name: jose!.name, from_me: false, timestamp: isoOffset(-4100), text: String(FIXTURE_CFG.ptRecentMsgs[0]![2]) },
    { id: 'wa-ev-10', chat_jid: lukasz!.waJid, chat_name: lukasz!.name, sender_jid: lukasz!.waJid, sender_name: lukasz!.name, sender_contact_name: lukasz!.name, from_me: false, timestamp: isoOffset(-4320), text: `Hi Nadia, let us do the acoustic baffle fitting at the north warehouse on Friday at ${PLANTED_FACTS.arrangementEarlyTime}.` },
    { id: 'wa-ev-11', chat_jid: GROUPS.guildJid, chat_name: GROUPS.guildName, sender_jid: jose!.waJid, sender_name: jose!.name, sender_contact_name: jose!.name, from_me: false, timestamp: isoOffset(-200000), text: `Biochar kiln insulation bricks trial #9. Study: ${PLANTED_FACTS.guildFocalUrl}` },
  ];
  return events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

const lhStreamJsonl = buildLhWhatsAppStreamJsonl();

function okJson(body: unknown, headers: Record<string, string> = {}): ConnectorHttpResponse {
  return {
    outcome: 'ok',
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
    bodyText: JSON.stringify(body),
  };
}

function makeBridgeHttpHandler(streamBody: () => string, nextCursor = '2026-12-08.jsonl:13') {
  return (req: ConnectorHttpRequest): ConnectorHttpResponse => {
    const url = new URL(req.url);
    if (req.method === 'POST' && url.pathname.endsWith('/session/pair')) {
      return okJson({
        event: 'qr',
        session_id: 'pair-lh-1',
        qr_code: '2@synthetic-whatsapp-qr-payload',
      });
    }
    if (req.method === 'POST' && url.pathname.endsWith('/session/complete')) {
      return okJson({
        event: 'ready',
        status: 'ready',
        proof: { authenticated: true, device_persisted: true },
        external_account_id: owner!.waJid,
        display_name: owner!.name,
      });
    }
    if (req.method === 'GET' && url.pathname.endsWith('/session/status')) {
      return okJson({
        status: 'ok',
        paired: true,
        connected: true,
        external_account_id: owner!.waJid,
        display_name: owner!.name,
      });
    }
    if (req.method === 'POST' && url.pathname.endsWith('/session/unlink')) {
      return okJson({ status: 'unlinked' });
    }
    if (req.method === 'GET' && url.pathname.endsWith('/events')) {
      return {
        outcome: 'ok',
        status: 200,
        headers: {
          'content-type': 'application/x-ndjson',
          'x-wa-next-cursor': nextCursor,
          'x-wa-done': 'true',
          'x-wa-self-jid': owner!.waJid!,
        },
        bodyText: streamBody(),
      };
    }
    return { outcome: 'item_bad', status: 404, message: `unexpected route ${req.method} ${url.pathname}` };
  };
}

// 1. Official L0 Connector Conformance Suite driven with LH's WhatsApp fixtures
runConnectorConformance(
  () => ({
    connector: createWhatsAppConnector(),
    script: {
      partId: 'messages',
      expectedMinItems: 13,
      initialSessionData: {
        external_account_id: owner!.waJid!,
        display_name: owner!.name,
        paired: 'true',
      },
      authCompleteInput: { sessionId: 'pair-lh-1' },
      httpHandler: makeBridgeHttpHandler(() => lhStreamJsonl),
    },
    tombstoneScript: {
      partId: 'messages',
      expectedMinItems: 1,
      httpHandler: makeBridgeHttpHandler(() =>
        JSON.stringify({
          id: 'wa-ev-6-remove',
          chat_jid: GROUPS.studioJid,
          chat_name: GROUPS.studioName,
          sender_jid: zoe!.waLid,
          sender_name: 'Zoe L.',
          sender_contact_name: zoe!.name,
          from_me: false,
          timestamp: '2026-12-08T10:55:00.000Z',
          text: '',
          media_type: 'reaction',
          reaction_target_id: 'wa-ev-5',
          reaction_target_chat_jid: GROUPS.studioJid,
          reaction_key: '👍',
          reaction_removed: true,
        }),
      ),
    },
  }),
  'WhatsApp Connector',
);

// 2. LH Fixture Semantics: R42 Senders, LID<->Phone, Group/DM, Edits, Reactions, Forwards, Quotes, Voice Notes, Accents
describe('WhatsApp connector LH fixture replay (Plan 8, 9, R42, W1, W2)', () => {
  test('registers cleanly in createConnectorRegistry without duplicates', () => {
    const registry = createConnectorRegistry([WHATSAPP_DESCRIPTOR]);
    expect(registry.find('whatsapp')?.displayName).toBe('WhatsApp');
    expect(registry.listSourceIds()).toEqual(['whatsapp']);
    expect(whatsappConnector.descriptor.auth.kind).toBe('custom_session');
    expect(whatsappConnector.descriptor.ruleGroupings).toContain('conversation');
    expect(whatsappConnector.descriptor.ruleGroupings).toContain('person');
  });

  test('replays LH whatsapp-stream.jsonl with exact senders, LID+phone mapping, edits, reactions, forwards, quotes, voice notes, and decorated names', async () => {
    const handle = createScriptedConnectorContext('whatsapp', {
      partId: 'messages',
      includeSessionStore: true,
      initialSessionData: {
        external_account_id: owner!.waJid!,
        display_name: owner!.name,
        paired: 'true',
      },
      httpHandler: makeBridgeHttpHandler(() => lhStreamJsonl),
    });

    const result = await whatsappConnector.sync(handle.ctx);
    expect(result.outcome).toBe('ok');
    expect(result.items_emitted).toBe(13);

    const allItems = handle.emittedBatches.flatMap((b) => b.items);
    const byId = new Map<string, NormalizedItem>(allItems.map((i) => [i.external_id, i]));
    const allConvs = handle.emittedBatches.flatMap((b) => b.conversations ?? []);
    const convById = new Map(allConvs.map((c) => [c.external_id, c]));

    // Group & chat names preserve accents and emoji decoration verbatim (W1)
    expect(convById.get(GROUPS.ptJid)?.title).toBe(GROUPS.ptName);
    expect(convById.get(GROUPS.ptJid)?.title).toBe('🌿 Café & Cerâmica — Oficina São Bento! 🏺');
    expect(convById.get(GROUPS.ptJid)?.kind).toBe('group');
    expect(convById.get(zoe!.waJid!)?.title).toBe('Zoë Laurent');
    expect(convById.get(zoe!.waJid!)?.kind).toBe('dm');
    expect(convById.get(lukasz!.waJid!)?.title).toBe('Łukasz Kowalski');
    expect(convById.get(ana!.waJid!)?.title).toBe('Ana Sofía Herrera');

    // 1:1 DM: peer vs owner (is_from_me strictly from bridge flag)
    const ev1 = byId.get('wa-ev-1')!;
    expect(ev1.sender?.is_from_me).toBe(false);
    expect(ev1.message_kind).toBe('message');
    expect(ev1.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(`phone:${zoe!.phone}`);
    expect(ev1.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(`whatsapp_lid:${zoe!.waLid}`);
    expect(ev1.sender?.identities.some((i) => i.name_source === 'contact' && i.display_name === zoe!.name)).toBe(true);
    expect(ev1.sender?.identities.some((i) => i.name_source === 'profile' && i.display_name === 'Zoe L.')).toBe(true);

    // Owner's own reply + quote (wa-ev-2)
    const ev2 = byId.get('wa-ev-2')!;
    expect(ev2.sender?.is_from_me).toBe(true);
    expect(ev2.sender?.quoted_author).toBe(zoe!.name);
    expect(ev2.reply_to_external_ids).toEqual(['wa-ev-1']);
    expect(ev2.sender?.identities[0]?.value_norm).toBe(owner!.phone);
    expect(ev2.body_text).toContain(PLANTED_FACTS.dmQuotePhrase);

    // Edit under LID (wa-ev-3): linked to Zoe's phone JID + parent_external_id = wa-ev-1
    const ev3 = byId.get('wa-ev-3')!;
    expect(ev3.message_kind).toBe('edit');
    expect(ev3.parent_external_id).toBe('wa-ev-1');
    expect(ev3.sender?.is_from_me).toBe(false);
    expect(ev3.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(`phone:${zoe!.phone}`);
    expect(ev3.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(`whatsapp_lid:${zoe!.waLid}`);

    // Voice notes (W2): emitted as audio media for `transcribe` job, NOT transcribed, with exact is_from_me
    const ev4 = byId.get('wa-ev-4')!;
    expect(ev4.media_kind).toBe('audio');
    expect(ev4.body_text).toBeNull();
    expect(ev4.sender?.is_from_me).toBe(false);
    expect(ev4.attachment_ref?.local_path).toBe('whatsapp-media/wa-vn-en-01.wav');
    expect(ev4.attachment_ref?.mime_type).toBe('audio/wav');
    expect(ev4.sender?.identities.map((i) => i.value_norm)).toContain(zoe!.phone);

    const ev4b = byId.get('wa-ev-4b')!;
    expect(ev4b.media_kind).toBe('audio');
    expect(ev4b.body_text).toBeNull();
    expect(ev4b.sender?.is_from_me).toBe(false);
    expect(ev4b.attachment_ref?.local_path).toBe('whatsapp-media/wa-vn-pt-long.wav');

    const ev4c = byId.get('wa-ev-4c')!;
    expect(ev4c.media_kind).toBe('audio');
    expect(ev4c.body_text).toBeNull();
    expect(ev4c.sender?.is_from_me).toBe(true);
    expect(ev4c.attachment_ref?.local_path).toBe('whatsapp-media/wa-vn-self-01.wav');

    // Group message (wa-ev-5): sender is member (Lukasz), never the group
    const ev5 = byId.get('wa-ev-5')!;
    expect(ev5.conversation_external_id).toBe(GROUPS.studioJid);
    expect(ev5.sender?.identities[0]?.value_norm).toBe(lukasz!.phone);
    expect(ev5.sender?.identities[0]?.display_name).toBe(lukasz!.name);
    expect(ev5.sender?.identities.some((i) => i.value_norm === GROUPS.studioJid)).toBe(false);

    // Group reaction under LID (wa-ev-6): Zoe's LID still resolves to her phone across chats
    const ev6 = byId.get('wa-ev-6')!;
    expect(ev6.message_kind).toBe('reaction');
    expect(ev6.parent_external_id).toBe('wa-ev-5');
    expect(ev6.body_text).toBe('👍');
    expect(ev6.status).toBe('live');
    expect(ev6.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(`phone:${zoe!.phone}`);
    expect(ev6.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(`whatsapp_lid:${zoe!.waLid}`);

    // Forwarded message in group (wa-ev-7): forwarded_from kept separate from sender (Jose)
    const ev7 = byId.get('wa-ev-7')!;
    expect(ev7.sender?.forwarded_from).toBe(`${PLANTED_FACTS.carrierName} Dispatch`);
    expect(ev7.sender?.identities[0]?.value_norm).toBe(jose!.phone);
    expect(ev7.sender?.identities[0]?.display_name).toBe(jose!.name);

    // Unsaved LID in group (wa-ev-8): exact "Unsaved WhatsApp contact ·1234", never merged or mislabelled
    const ev8 = byId.get('wa-ev-8')!;
    expect(ev8.sender?.is_from_me).toBe(false);
    expect(ev8.sender?.identities).toHaveLength(1);
    expect(ev8.sender?.identities[0]?.kind).toBe('whatsapp_lid');
    expect(ev8.sender?.identities[0]?.value_norm).toBe(unsaved!.waLid);
    expect(ev8.sender?.identities[0]?.display_name).toBe('Unsaved WhatsApp contact ·1234');
    expect(ev8.sender?.identities[0]?.name_source).toBe('raw');

    // Cursor persisted learned LID map and group names through emit()
    const savedCursor = await handle.ctx.getCursor();
    expect(savedCursor['spool_cursor']).toBe('2026-12-08.jsonl:13');
    expect((savedCursor['lid_map'] as Record<string, string>)[zoe!.waLid!]).toBe(zoe!.waJid);
    expect((savedCursor['group_names'] as Record<string, string>)[GROUPS.ptJid]).toBe(GROUPS.ptName);
  });

  test('resumes multi-page cursor with persisted LID map, handles system/waiting-media/malformed lines, and reports passkey/logged-out session states', async () => {
    const pages = [
      {
        body: [
          'not-valid-json-line',
          JSON.stringify({
            id: 'wa-sys-1',
            chat_jid: GROUPS.studioJid,
            chat_name: GROUPS.studioName,
            from_me: false,
            timestamp: '2026-12-08T11:00:00.000Z',
            text: 'Group subject updated',
            message_kind: 'system',
          }),
        ].join('\n'),
        next: '2026-12-08.jsonl:2',
        done: false,
      },
      {
        body: JSON.stringify({
          events: [
            {
              id: 'wa-wait-1',
              chat_jid: GROUPS.studioJid,
              sender_jid: `${zoe!.waLid!.split('@')[0]}:4@lid`,
              sender_name: 'Zoe L.',
              from_me: false,
              timestamp: '2026-12-08T11:05:00.000Z',
              text: '',
              media_type: 'audio',
              media_mime: 'audio/ogg',
              download_status: 'waiting_for_disk',
              media_key: 'bWVkaWEta2V5',
              media_direct_path: '/v/t62.7117-24/synth',
            },
          ],
          next_cursor: '2026-12-08.jsonl:3',
          done: true,
        }),
        next: '2026-12-08.jsonl:3',
        done: true,
      },
    ];

    const handle = createScriptedConnectorContext('whatsapp', {
      partId: 'messages',
      includeSessionStore: true,
      initialCursor: {
        spool_cursor: '2026-12-08.jsonl:0',
        lid_map: { [zoe!.waLid!]: zoe!.waJid! },
        group_names: { [GROUPS.studioJid]: GROUPS.studioName },
      },
      httpHandler: (req, idx) => {
        const p = pages[idx]!;
        expect(req.url).toContain('cursor=');
        return {
          outcome: 'ok',
          status: 200,
          headers: { 'x-wa-next-cursor': p.next, 'x-wa-done': String(p.done) },
          bodyText: p.body,
        };
      },
    });

    const res = await whatsappConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(2);

    const items = handle.emittedBatches.flatMap((b) => b.items);
    // System message has shared system identity, never group JID
    expect(items[0]?.message_kind).toBe('system');
    expect(items[0]?.sender?.identities[0]?.is_shared).toBe(true);
    expect(items[0]?.sender?.identities[0]?.value_norm).toBe('system@whatsapp');

    // Waiting-for-disk audio preserves retry metadata, has no broken local_path, and resolves device-suffixed LID from persisted cursor
    expect(items[1]?.media_kind).toBe('audio');
    expect(items[1]?.attachment_ref).toBeUndefined();
    expect(items[1]?.metadata?.['download_status']).toBe('waiting_for_disk');
    expect(items[1]?.metadata?.['media_direct_path']).toBe('/v/t62.7117-24/synth');
    expect(items[1]?.sender?.identities.map((i) => i.value_norm)).toContain(zoe!.phone);

    // Custom session: passkey unsupported flow & logged_out validate
    const passkeyHandle = createScriptedConnectorContext('whatsapp', {
      includeSessionStore: true,
      httpHandler: (req) => {
        if (req.url.endsWith('/session/pair')) {
          return okJson({ status: 'unsupported_link_step', step: 'passkey_prologue_request', session_id: 'pk-1' });
        }
        return okJson({ logged_out: true, status: 'logged_out', message: 'Removed on phone' });
      },
    });
    const sessionCtx = passkeyHandle.ctx as CustomSessionContext;
    const began = await whatsappConnector.session!.begin(sessionCtx);
    expect(began.kind).toBe('instructions');
    expect(began.prompt).toContain('passkey');
    const validated = await whatsappConnector.session!.validate(sessionCtx);
    expect(validated.status).toBe('auth_expired');
  });
});
