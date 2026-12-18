import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConnectorRegistry,
  type CustomSessionContext,
  type NormalizedItem,
} from '@olympus/memory-core';
import {
  createScriptedConnectorContext,
  runConnectorConformance,
} from '@olympus/memory-core/conformance/connector';
import { generateArchive } from '../../../proving-ground/archive/generate.ts';
import { GROUPS, PEOPLE, PLANTED_FACTS } from '../../../proving-ground/archive/world.ts';
import { afterAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import { WHATSAPP_DESCRIPTOR, createWhatsAppConnector, whatsappConnector } from '../src/index.ts';
import { makeLocalHandler } from './bridge-transport-fixture.ts';

const [owner, jose, zoe, lukasz, ana, , , unsaved] = PEOPLE;

// Generate LH's actual proving-ground archive once and replay its real whatsapp-stream.jsonl off disk.
const lhTempDir = mkdtempSync(join(tmpdir(), 'olympus-l7-lh-'));
const lhOutDir = join(lhTempDir, 'archive');
const SPEECH_PROGRAM = process.platform === 'darwin' ? '/usr/bin/say' : '/usr/bin/espeak-ng';
generateArchive({ seed: 1, outDir: lhOutDir, scale: 'small', speechProgram: SPEECH_PROGRAM });
const lhStreamPath = join(lhOutDir, 'connectors', 'whatsapp-stream.jsonl');
const lhTranscripts = JSON.parse(
  readFileSync(join(lhOutDir, 'connectors', 'whatsapp-transcripts.json'), 'utf8'),
) as Record<string, { duration_seconds: number; lang: string; transcript: string }>;

const tempDirs: string[] = [lhTempDir];

function makeSeededHelperDir(streamContent?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'olympus-l7-helper-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'spool'), { recursive: true });
  if (streamContent !== undefined) {
    writeFileSync(join(dir, 'spool', '00000000000000000001.jsonl'), streamContent);
  } else {
    // Map LH's legacy whatsapp-media/ paths into the hand-over's media place (Ruling 4).
    const mapped = readFileSync(lhStreamPath, 'utf8').replaceAll(
      '"whatsapp-media/',
      '"spool/media/audio/',
    );
    writeFileSync(join(dir, 'spool', '00000000000000000001.jsonl'), mapped);
  }
  writeFileSync(
    join(dir, 'qr.png'),
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  writeFileSync(join(dir, 'pairing-status.json'), JSON.stringify({ status: 'linked' }));
  writeFileSync(
    join(dir, 'native-service-readiness.json'),
    JSON.stringify({
      kind: 'whatsapp_capture_service_readiness',
      instance_id: '00000000-0000-0000-0000-000000000001',
      pid: 1,
      paired: true,
      connected: true,
    }),
  );
  writeFileSync(
    join(dir, 'capture-status.json'),
    JSON.stringify({
      kind: 'whatsapp_capture_status',
      updated_at: '2026-12-08T12:00:00Z',
      connected: true,
      dropped_messages: 0,
    }),
  );
  return dir;
}

const tombstoneRecord =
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
  }) + '\n';

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 1. Official L0 Connector Conformance Suite (including A17 local handover + A18 aliases)
runConnectorConformance(() => {
  const lhDir = makeSeededHelperDir();
  const tombDir = makeSeededHelperDir(tombstoneRecord);
  return {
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
      local: WHATSAPP_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(lhDir),
    },
    tombstoneScript: {
      partId: 'messages',
      expectedMinItems: 1,
      local: WHATSAPP_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(tombDir),
    },
    limitsScript: {
      limitName: 'PUSH_BATCH_MAX_ITEMS',
      overrideValue: 2,
      makeScript: () => {
        const freshDir = makeSeededHelperDir();
        return {
          partId: 'messages',
          initialSessionData: {
            external_account_id: owner!.waJid!,
            display_name: owner!.name,
            paired: 'true',
          },
          local: WHATSAPP_DESCRIPTOR.local!,
          localHandler: makeLocalHandler(freshDir),
        };
      },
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
  };
}, 'WhatsApp Connector');

// 2. LH Fixture Semantics: R42 Senders, Aliases, Group/DM, Edits, Reactions, Forwards, Quotes, Voice Notes, Accents
describe('WhatsApp connector LH fixture replay (Plan 8, 9, R42, W1, W2)', () => {
  test('registers cleanly in createConnectorRegistry with local handover spec', () => {
    const registry = createConnectorRegistry([WHATSAPP_DESCRIPTOR]);
    expect(registry.find('whatsapp')?.displayName).toBe('WhatsApp');
    expect(registry.listSourceIds()).toEqual(['whatsapp']);
    expect(whatsappConnector.descriptor.auth.kind).toBe('custom_session');
    expect(whatsappConnector.descriptor.local).toEqual({
      helper: 'whatsapp-bridge',
      handover: 'spool',
    });
    expect(whatsappConnector.descriptor.ruleGroupings).toContain('conversation');
    expect(whatsappConnector.descriptor.ruleGroupings).toContain('person');
  });

  test('replays LH generated whatsapp-stream.jsonl with exact senders, aliases, edits, reactions, forwards, quotes, voice notes, and decorated names', async () => {
    const lhDir = makeSeededHelperDir();
    const handle = createScriptedConnectorContext('whatsapp', {
      partId: 'messages',
      includeSessionStore: true,
      initialSessionData: {
        external_account_id: owner!.waJid!,
        display_name: owner!.name,
        paired: 'true',
      },
      local: WHATSAPP_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(lhDir),
    });

    const result = await whatsappConnector.sync(handle.ctx);
    expect(result.outcome).toBe('ok');
    expect(result.items_emitted).toBe(13);
    expect(handle.httpCalls).toHaveLength(0);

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
    expect(convById.get(zoe!.waJid!)?.alias_external_ids).toEqual([zoe!.waLid]);
    expect(convById.get(lukasz!.waJid!)?.title).toBe('Łukasz Kowalski');
    expect(convById.get(ana!.waJid!)?.title).toBe('Ana Sofía Herrera');

    // 1:1 DM: peer vs owner (is_from_me strictly from bridge flag)
    const ev1 = byId.get('wa-ev-1')!;
    expect(ev1.sender?.is_from_me).toBe(false);
    expect(ev1.message_kind).toBe('message');
    expect(ev1.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
      `phone:${zoe!.phone}`,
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

    // Edit under LID in DM (wa-ev-3): carries both LID + phone on the record, targets wa-ev-1 via external_id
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
    expect(ev4.attachment_ref?.local_path).toBe('spool/media/audio/wa-vn-en-01.wav');
    expect(ev4.attachment_ref?.mime_type).toBe('audio/wav');
    expect(ev4.metadata?.['media_duration_seconds']).toBe(
      lhTranscripts['whatsapp-media/wa-vn-en-01.wav']!.duration_seconds,
    );
    expect(ev4.sender?.identities.map((i) => i.value_norm)).toContain(zoe!.phone);
    expect(ev4.sender?.identities.map((i) => i.value_norm)).toContain(zoe!.waLid);

    const ev4b = byId.get('wa-ev-4b')!;
    expect(ev4b.media_kind).toBe('audio');
    expect(ev4b.body_text).toBeNull();
    expect(ev4b.sender?.is_from_me).toBe(false);
    expect(ev4b.attachment_ref?.local_path).toBe('spool/media/audio/wa-vn-pt-long.wav');
    expect(ev4b.metadata?.['media_duration_seconds']).toBe(
      lhTranscripts['whatsapp-media/wa-vn-pt-long.wav']!.duration_seconds,
    );

    const ev4c = byId.get('wa-ev-4c')!;
    expect(ev4c.media_kind).toBe('audio');
    expect(ev4c.body_text).toBeNull();
    expect(ev4c.sender?.is_from_me).toBe(true);
    expect(ev4c.attachment_ref?.local_path).toBe('spool/media/audio/wa-vn-self-01.wav');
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

    // Cursor holds no spool_file, spool_line, lid_map, dm_conv_ids, or group_names
    const savedCursor = await handle.ctx.getCursor();
    expect(savedCursor['spool_file']).toBeUndefined();
    expect(savedCursor['spool_line']).toBeUndefined();
    expect(savedCursor['lid_map']).toBeUndefined();
    expect(savedCursor['dm_conv_ids']).toBeUndefined();
    expect(savedCursor['group_names']).toBeUndefined();
  });

  test('drains multi-file hand-over in byte order, drops all five media fetch fields from metadata, and reports passkey/logged-out/idle session states', async () => {
    await withTempDir('olympus-l7-multi-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });

      writeFileSync(
        join(spoolDir, '00000000000000000001.jsonl'),
        JSON.stringify({
          id: 'wa-sys-1',
          chat_jid: GROUPS.studioJid,
          chat_name: GROUPS.studioName,
          from_me: false,
          timestamp: '2026-12-08T11:00:00.000Z',
          text: 'Group subject updated',
          message_kind: 'system',
        }) + '\n',
      );
      writeFileSync(
        join(spoolDir, '00000000000000000002.jsonl'),
        JSON.stringify({
          id: 'wa-wait-1',
          chat_jid: GROUPS.studioJid,
          sender_jid: `${zoe!.waLid!.split('@')[0]}:4@lid`,
          sender_alt_jid: zoe!.waJid,
          sender_alt_source: 'bridge_map',
          sender_name: 'Zoe L.',
          from_me: false,
          timestamp: '2026-12-09T11:05:00.000Z',
          text: '',
          media_type: 'audio',
          media_mime: 'audio/ogg',
          download_status: 'waiting_for_disk',
          media_key: 'bWVkaWEta2V5',
          media_direct_path: '/v/t62.7117-24/synth',
          media_file_sha256: 'c2hh',
          media_file_enc_sha256: 'ZW5j',
          media_key_timestamp: 123456,
        }) + '\n',
      );

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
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
      // All five media fetch/decrypt fields MUST be stripped from item.metadata
      for (const forbidden of [
        'media_key',
        'media_direct_path',
        'media_file_sha256',
        'media_file_enc_sha256',
        'media_key_timestamp',
      ]) {
        expect(items[1]?.metadata?.[forbidden]).toBeUndefined();
      }
      expect(items[1]?.sender?.identities.map((i) => i.value_norm)).toContain(zoe!.phone);

      // Custom session: passkey unsupported flow & logged_out validate read from pairing-status.json
      writeFileSync(
        join(helperDir, 'pairing-status.json'),
        JSON.stringify({
          status: 'unsupported_link_step',
          step: 'passkey_prologue_request',
          session_id: 'pk-1',
        }),
      );
      const passkeyHandle = createScriptedConnectorContext('whatsapp', {
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const sessionCtx = passkeyHandle.ctx as CustomSessionContext;
      const began = await whatsappConnector.session!.begin(sessionCtx);
      expect(began.kind).toBe('instructions');
      expect(began.prompt).toContain('passkey');

      writeFileSync(
        join(helperDir, 'pairing-status.json'),
        JSON.stringify({ logged_out: true, status: 'logged_out', message: 'Removed on phone' }),
      );
      const validated = await whatsappConnector.session!.validate(sessionCtx);
      expect(validated.status).toBe('auth_expired');
    });
  });

  test('Wave 2: tolerates blank JSONL lines and skips/removes poison-pill spool files without blocking valid batches', async () => {
    await withTempDir('olympus-wa-poison-', async (helperDir) => {
      mkdirSync(join(helperDir, 'spool'), { recursive: true });
      writeFileSync(join(helperDir, 'spool', '0001.jsonl'), '{corrupt json\n');
      writeFileSync(
        join(helperDir, 'spool', '0002.jsonl'),
        `\n${JSON.stringify({
          type: 'message',
          id: 'wa-valid-1',
          chat_jid: '15551234567@s.whatsapp.net',
          sender_jid: '15551234567@s.whatsapp.net',
          from_me: false,
          timestamp: 1_700_000_000,
          text: 'after poison pill',
        })}\n\n`,
      );
      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const res = await whatsappConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(1);
      expect(res.items_skipped).toBe(1);
      expect(handle.emittedBatches.flatMap((b) => b.items)[0]?.external_id).toBe('wa-valid-1');
    });
  });
});
