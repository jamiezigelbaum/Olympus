import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
import { afterAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import { generateArchive } from '../../../proving-ground/archive/generate.ts';
import { GROUPS, PEOPLE, PLANTED_FACTS } from '../../../proving-ground/archive/world.ts';
import { WHATSAPP_DESCRIPTOR, createWhatsAppConnector, whatsappConnector } from '../src/index.ts';

const [owner, jose, zoe, lukasz, ana, , , unsaved] = PEOPLE;

// Generate LH's actual proving-ground archive once and replay its real whatsapp-stream.jsonl off disk.
const lhOutDir = mkdtempSync(join(tmpdir(), 'olympus-l7-lh-'));
generateArchive({ seed: 1, outDir: lhOutDir, scale: 'small' });
const lhStreamPath = join(lhOutDir, 'connectors', 'whatsapp-stream.jsonl');
const lhTranscripts = JSON.parse(
  readFileSync(join(lhOutDir, 'connectors', 'whatsapp-transcripts.json'), 'utf8'),
) as Record<string, { duration_seconds: number; lang: string; transcript: string }>;

const lhStateDir = mkdtempSync(join(tmpdir(), 'olympus-l7-state-'));
mkdirSync(join(lhStateDir, 'spool'), { recursive: true });
copyFileSync(lhStreamPath, join(lhStateDir, 'spool', '2026-12-08.jsonl'));
writeFileSync(
  join(lhStateDir, 'qr.png'),
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
);
writeFileSync(join(lhStateDir, 'pairing-status.json'), JSON.stringify({ status: 'linked' }));
writeFileSync(
  join(lhStateDir, 'native-service-readiness.json'),
  JSON.stringify({
    kind: 'whatsapp_capture_service_readiness',
    instance_id: '00000000-0000-0000-0000-000000000001',
    pid: 1,
    paired: true,
    connected: true,
  }),
);
writeFileSync(
  join(lhStateDir, 'spool', 'capture-status.json'),
  JSON.stringify({
    kind: 'whatsapp_capture_status',
    updated_at: '2026-12-08T12:00:00Z',
    connected: true,
    dropped_messages: 0,
  }),
);

const tombstoneStateDir = mkdtempSync(join(tmpdir(), 'olympus-l7-tomb-'));
mkdirSync(join(tombstoneStateDir, 'spool'), { recursive: true });
writeFileSync(
  join(tombstoneStateDir, 'spool', '2026-12-08.jsonl'),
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
  }) + '\n',
);

afterAll(() => {
  rmSync(lhOutDir, { recursive: true, force: true });
  rmSync(lhStateDir, { recursive: true, force: true });
  rmSync(tombstoneStateDir, { recursive: true, force: true });
});

function makeStateDirHttpHandler(stateDir: string) {
  const rootPrefix = `${pathToFileURL(stateDir).href.replace(/\/+$/, '')}/`;
  return (req: ConnectorHttpRequest): ConnectorHttpResponse => {
    if (!req.url.startsWith(rootPrefix) && req.url !== rootPrefix.slice(0, -1)) {
      return { outcome: 'item_bad', status: 403, message: `unexpected URL ${req.url}` };
    }
    const target = fileURLToPath(req.url);
    if (req.method !== 'GET') {
      // Only a receipt for generic connector conformance. The bridge transport
      // regression separately exercises the real unlink command under its lock.
      return { outcome: 'ok', status: 200, headers: {}, bodyText: '{"unlinked":true}' };
    }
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
    const bodyBytes = new Uint8Array(readFileSync(target));
    return {
      outcome: 'ok',
      status: 200,
      headers: {
        'content-type': target.endsWith('.png') ? 'image/png' : 'text/plain; charset=utf-8',
      },
      bodyText: new TextDecoder().decode(bodyBytes),
      bodyBytes,
    };
  };
}

const lhStateDirUrl = pathToFileURL(lhStateDir).href;
const tombStateDirUrl = pathToFileURL(tombstoneStateDir).href;

// 1. Official L0 Connector Conformance Suite replaying LH's actual generated whatsapp-stream.jsonl
runConnectorConformance(
  () => ({
    connector: createWhatsAppConnector({ stateDirUrl: lhStateDirUrl }),
    script: {
      partId: 'messages',
      expectedMinItems: 13,
      initialSessionData: {
        state_dir_url: lhStateDirUrl,
        external_account_id: owner!.waJid!,
        display_name: owner!.name,
        paired: 'true',
      },
      authCompleteInput: { sessionId: 'pair-lh-1' },
      httpHandler: makeStateDirHttpHandler(lhStateDir),
    },
    tombstoneScript: {
      partId: 'messages',
      expectedMinItems: 1,
      initialSessionData: { state_dir_url: tombStateDirUrl },
      httpHandler: makeStateDirHttpHandler(tombstoneStateDir),
    },
    limitsScript: {
      limitName: 'PUSH_BATCH_MAX_ITEMS',
      overrideValue: 2,
      makeScript: () => ({
        partId: 'messages',
        initialSessionData: {
          state_dir_url: lhStateDirUrl,
          external_account_id: owner!.waJid!,
          display_name: owner!.name,
          paired: 'true',
        },
        httpHandler: makeStateDirHttpHandler(lhStateDir),
      }),
      assertBehaviour: (overridden, baseline) => {
        expect(overridden.result.outcome).toBe('ok');
        expect(baseline.result.outcome).toBe('ok');
        expect(overridden.result.items_emitted).toBe(13);
        expect(baseline.result.items_emitted).toBe(13);
        expect(baseline.handle.emittedBatches).toHaveLength(1);
        expect(overridden.handle.emittedBatches.length).toBeGreaterThan(1);
        expect(overridden.handle.emittedBatches.every((b) => b.items.length <= 2)).toBe(true);
        expect(overridden.handle.committedCursors).toHaveLength(1);
      },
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

  test('replays LH generated whatsapp-stream.jsonl with exact senders, LID+phone mapping, edits, reactions, forwards, quotes, voice notes, and decorated names', async () => {
    const handle = createScriptedConnectorContext('whatsapp', {
      partId: 'messages',
      includeSessionStore: true,
      initialSessionData: {
        state_dir_url: lhStateDirUrl,
        external_account_id: owner!.waJid!,
        display_name: owner!.name,
        paired: 'true',
      },
      httpHandler: makeStateDirHttpHandler(lhStateDir),
    });

    const result = await whatsappConnector.sync(handle.ctx);
    expect(result.outcome).toBe('ok');
    expect(result.items_emitted).toBe(13);

    const allItems = handle.emittedBatches.flatMap((b) => b.items);
    const byId = new Map<string, NormalizedItem>();
    for (const item of allItems) {
      if (item.message_kind !== 'edit') {
        byId.set(item.external_id, item);
      }
    }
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
    expect(ev1.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
      `phone:${zoe!.phone}`,
    );
    expect(ev1.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
      `whatsapp_lid:${zoe!.waLid}`,
    );
    expect(
      ev1.sender?.identities.some(
        (i) => i.name_source === 'contact' && i.display_name === zoe!.name,
      ),
    ).toBe(true);
    expect(
      ev1.sender?.identities.some(
        (i) => i.name_source === 'profile' && i.display_name === 'Zoe L.',
      ),
    ).toBe(true);

    // Owner's own reply + quote (wa-ev-2): quoted_text is dropped so a Secure quote never leaks
    const ev2 = byId.get('wa-ev-2')!;
    expect(ev2.sender?.is_from_me).toBe(true);
    expect(ev2.sender?.quoted_author).toBe(zoe!.name);
    expect(ev2.reply_to_external_ids).toEqual(['wa-ev-1']);
    expect(ev2.metadata?.['quoted_text']).toBeUndefined();
    expect(ev2.sender?.identities[0]?.value_norm).toBe(owner!.phone);
    expect(ev2.body_text).toContain(PLANTED_FACTS.dmQuotePhrase);
    expect((ev2.metadata?.['unknown_facts'] as string[] | undefined) ?? []).not.toContain(
      'quoted_author',
    );

    // Edit under LID (wa-ev-3): Amendment 7 targets wa-ev-1 via external_id, never parent_external_id
    const ev3 = allItems.find((i) => i.message_kind === 'edit')!;
    expect(ev3.message_kind).toBe('edit');
    expect(ev3.external_id).toBe('wa-ev-1');
    expect(ev3.parent_external_id).toBeUndefined();
    expect(ev3.metadata?.['edit_event_id']).toBe('wa-ev-3');
    expect(ev3.metadata?.['edited_target_id']).toBe('wa-ev-1');
    expect(ev3.sender?.is_from_me).toBe(false);
    expect(ev3.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
      `phone:${zoe!.phone}`,
    );
    expect(ev3.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
      `whatsapp_lid:${zoe!.waLid}`,
    );
    expect((ev3.metadata?.['unknown_facts'] as string[] | undefined) ?? []).not.toContain(
      'edit_state',
    );

    // Voice notes (W2): emitted as audio media matching LH's actual generated WAV durations
    const ev4 = byId.get('wa-ev-4')!;
    expect(ev4.media_kind).toBe('audio');
    expect(ev4.body_text).toBeNull();
    expect(ev4.sender?.is_from_me).toBe(false);
    expect(ev4.attachment_ref?.local_path).toBe('whatsapp-media/wa-vn-en-01.wav');
    expect(ev4.attachment_ref?.mime_type).toBe('audio/wav');
    expect(ev4.metadata?.['media_duration_seconds']).toBe(
      lhTranscripts['whatsapp-media/wa-vn-en-01.wav']!.duration_seconds,
    );
    expect(ev4.sender?.identities.map((i) => i.value_norm)).toContain(zoe!.phone);

    const ev4b = byId.get('wa-ev-4b')!;
    expect(ev4b.media_kind).toBe('audio');
    expect(ev4b.body_text).toBeNull();
    expect(ev4b.sender?.is_from_me).toBe(false);
    expect(ev4b.attachment_ref?.local_path).toBe('whatsapp-media/wa-vn-pt-long.wav');
    expect(ev4b.metadata?.['media_duration_seconds']).toBe(
      lhTranscripts['whatsapp-media/wa-vn-pt-long.wav']!.duration_seconds,
    );

    const ev4c = byId.get('wa-ev-4c')!;
    expect(ev4c.media_kind).toBe('audio');
    expect(ev4c.body_text).toBeNull();
    expect(ev4c.sender?.is_from_me).toBe(true);
    expect(ev4c.attachment_ref?.local_path).toBe('whatsapp-media/wa-vn-self-01.wav');
    expect(ev4c.metadata?.['media_duration_seconds']).toBe(
      lhTranscripts['whatsapp-media/wa-vn-self-01.wav']!.duration_seconds,
    );

    // Group message (wa-ev-5): sender is member (Lukasz), never the group
    const ev5 = byId.get('wa-ev-5')!;
    expect(ev5.conversation_external_id).toBe(GROUPS.studioJid);
    expect(ev5.sender?.identities[0]?.value_norm).toBe(lukasz!.phone);
    expect(ev5.sender?.identities[0]?.display_name).toBe(lukasz!.name);
    expect(ev5.sender?.identities.some((i) => i.value_norm === GROUPS.studioJid)).toBe(false);

    // Group reaction under LID (wa-ev-6): Amendment 7 uses reply_to_external_ids, never parent_external_id
    const ev6 = byId.get('wa-ev-6')!;
    expect(ev6.message_kind).toBe('reaction');
    expect(ev6.parent_external_id).toBeUndefined();
    expect(ev6.reply_to_external_ids).toEqual(['wa-ev-5']);
    expect(ev6.body_text).toBe('👍');
    expect(ev6.status).toBe('live');
    expect(ev6.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
      `phone:${zoe!.phone}`,
    );
    expect(ev6.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
      `whatsapp_lid:${zoe!.waLid}`,
    );

    // Forwarded message in group (wa-ev-7): forwarded_from kept separate from sender (Jose)
    const ev7 = byId.get('wa-ev-7')!;
    expect(ev7.sender?.forwarded_from).toBe(`${PLANTED_FACTS.carrierName} Dispatch`);
    expect(ev7.sender?.identities[0]?.value_norm).toBe(jose!.phone);
    expect(ev7.sender?.identities[0]?.display_name).toBe(jose!.name);
    expect((ev7.metadata?.['unknown_facts'] as string[] | undefined) ?? []).not.toContain(
      'forwarded_from',
    );

    // Unsaved LID in group (wa-ev-8): exact "Unsaved WhatsApp contact ·1234", marked sender_phone_jid unknown
    const ev8 = byId.get('wa-ev-8')!;
    expect(ev8.sender?.is_from_me).toBe(false);
    expect(ev8.sender?.identities).toHaveLength(1);
    expect(ev8.sender?.identities[0]?.kind).toBe('whatsapp_lid');
    expect(ev8.sender?.identities[0]?.value_norm).toBe(unsaved!.waLid);
    expect(ev8.sender?.identities[0]?.display_name).toBe('Unsaved WhatsApp contact ·1234');
    expect(ev8.sender?.identities[0]?.name_source).toBe('raw');
    expect(ev8.metadata?.['unknown_facts']).toContain('sender_phone_jid');

    // Cursor persisted file:line position, learned LID map, DM canonical IDs, and group names through emit()
    const savedCursor = await handle.ctx.getCursor();
    expect(savedCursor['spool_file']).toBe('2026-12-08.jsonl');
    expect(savedCursor['spool_line']).toBe(13);
    expect((savedCursor['lid_map'] as Record<string, string>)[zoe!.waLid!]).toBe(zoe!.waJid);
    expect((savedCursor['group_names'] as Record<string, string>)[GROUPS.ptJid]).toBe(
      GROUPS.ptName,
    );
  });

  test('resumes multi-file spool with persisted LID map, handles system/waiting-media/malformed lines, and reports passkey/logged-out session states', async () => {
    await withTempDir('olympus-l7-multi-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

      writeFileSync(
        join(spoolDir, '2026-12-08.jsonl'),
        [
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
        ].join('\n') + '\n',
      );
      writeFileSync(
        join(spoolDir, '2026-12-09.jsonl'),
        JSON.stringify({
          id: 'wa-wait-1',
          chat_jid: GROUPS.studioJid,
          sender_jid: `${zoe!.waLid!.split('@')[0]}:4@lid`,
          sender_name: 'Zoe L.',
          from_me: false,
          timestamp: '2026-12-09T11:05:00.000Z',
          text: '',
          media_type: 'audio',
          media_mime: 'audio/ogg',
          download_status: 'waiting_for_disk',
          media_key: 'bWVkaWEta2V5',
          media_direct_path: '/v/t62.7117-24/synth',
        }) + '\n',
      );

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        initialCursor: {
          spool_file: '2026-12-08.jsonl',
          spool_line: 0,
          lid_map: { [zoe!.waLid!]: zoe!.waJid! },
          group_names: { [GROUPS.studioJid]: GROUPS.studioName },
        },
        httpHandler: makeStateDirHttpHandler(stateDir),
      });

      const res = await whatsappConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(2);

      const items = handle.emittedBatches.flatMap((b) => b.items);
      expect(items[0]?.message_kind).toBe('system');
      expect(items[0]?.sender?.identities[0]?.is_shared).toBe(true);
      expect(items[0]?.sender?.identities[0]?.value_norm).toBe('system@whatsapp');

      expect(items[1]?.media_kind).toBe('audio');
      expect(items[1]?.attachment_ref).toBeUndefined();
      expect(items[1]?.metadata?.['download_status']).toBe('waiting_for_disk');
      expect(items[1]?.metadata?.['media_direct_path']).toBe('/v/t62.7117-24/synth');
      expect(items[1]?.sender?.identities.map((i) => i.value_norm)).toContain(zoe!.phone);

      // Custom session: passkey unsupported flow & logged_out validate read from pairing-status.json
      writeFileSync(
        join(stateDir, 'pairing-status.json'),
        JSON.stringify({
          status: 'unsupported_link_step',
          step: 'passkey_prologue_request',
          session_id: 'pk-1',
        }),
      );
      const passkeyHandle = createScriptedConnectorContext('whatsapp', {
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeStateDirHttpHandler(stateDir),
      });
      const sessionCtx = passkeyHandle.ctx as CustomSessionContext;
      const began = await whatsappConnector.session!.begin(sessionCtx);
      expect(began.kind).toBe('instructions');
      expect(began.prompt).toContain('passkey');

      writeFileSync(
        join(stateDir, 'pairing-status.json'),
        JSON.stringify({ logged_out: true, status: 'logged_out', message: 'Removed on phone' }),
      );
      const validated = await whatsappConnector.session!.validate(sessionCtx);
      expect(validated.status).toBe('auth_expired');
    });
  });
});
