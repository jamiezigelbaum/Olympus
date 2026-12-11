import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readdir, readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkLocalRelPath,
  createConnectorRegistry,
  FORWARDED_ORIGIN_UNKNOWN,
  localRelInside,
  type ConnectorHelperRunResult,
  type CustomSessionContext,
  type NormalizedItem,
} from '@olympus/memory-core';
import {
  createScriptedConnectorContext,
  runConnectorConformance,
  type ScriptedConnectorLocalHandler,
} from '@olympus/memory-core/conformance/connector';
import type { HelperTable } from '@olympus/memory-core/queue';
import { afterAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  createTelegramConnector,
  createTelegramHelperTable,
  TELEGRAM_SOURCE_DESCRIPTOR,
  telegramConnector,
} from '../src/index.ts';
import { expandEntities } from '../src/normalize.ts';

const OWNER_ID = '4503599627370495'; // 52-bit Telegram user ID
const ZOE_ID = '2251799813685249'; // 52-bit Telegram user ID
const LUKASZ_ID = '1125899906842625'; // 52-bit Telegram user ID
const FORUM_GROUP_ID = '-1001987654321';
const DM_CHAT_ID = ZOE_ID;

const tempDirs: string[] = [];

function makeLocalHandler(
  helperDir: string,
  options: {
    readonly run?: (action: string) => ConnectorHelperRunResult | Promise<ConnectorHelperRunResult>;
  } = {},
): ScriptedConnectorLocalHandler {
  const handover = 'spool';
  async function resolveChecked(rel: string, forList: boolean): Promise<string | null> {
    if (checkLocalRelPath(rel, forList) !== null) return null;
    if (rel === '') return helperDir;
    let cur = helperDir;
    for (const seg of rel.split('/')) {
      cur = join(cur, seg);
      const st = await lstat(cur);
      if (st.isSymbolicLink()) return null;
    }
    return cur;
  }
  return {
    async list(rel) {
      try {
        const target = await resolveChecked(rel, true);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        const st = await lstat(target);
        if (!st.isDirectory()) return { outcome: 'item_bad', message: `not a dir: ${rel}` };
        const inH = rel === handover || localRelInside(rel, handover);
        const names = (await readdir(target))
          .filter((n) => !inH || !n.startsWith('.'))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const entries = await Promise.all(
          names.map(async (name) => {
            const est = await lstat(join(target, name));
            const kind = est.isSymbolicLink()
              ? ('other' as const)
              : est.isDirectory()
                ? ('dir' as const)
                : est.isFile()
                  ? ('file' as const)
                  : ('other' as const);
            return {
              name,
              kind,
              size_bytes: kind === 'file' ? est.size : null,
              modified_ms: kind === 'file' ? Math.trunc(est.mtimeMs) : null,
            };
          }),
        );
        return { outcome: 'ok', entries };
      } catch (e) {
        return { outcome: 'item_bad', message: String(e) };
      }
    },
    async read(rel) {
      try {
        const target = await resolveChecked(rel, false);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        const st = await lstat(target);
        if (!st.isFile()) return { outcome: 'item_bad', message: `not a file: ${rel}` };
        return {
          outcome: 'ok',
          bytes: new Uint8Array(await readFile(target)),
          modified_ms: Math.trunc(st.mtimeMs),
        };
      } catch (e) {
        return { outcome: 'item_bad', message: String(e) };
      }
    },
    async remove(rel) {
      if (!localRelInside(rel, handover)) {
        return { outcome: 'item_bad', message: `outside handover: ${rel}` };
      }
      try {
        const target = await resolveChecked(rel, false);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        await unlink(target);
        return { outcome: 'ok', removed: true };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
          return { outcome: 'ok', removed: false };
        return { outcome: 'item_bad', message: String(e) };
      }
    },
    async run(action) {
      if (options.run) return await options.run(action);
      if (action === 'pair') return { outcome: 'ok', exit_code: null, output: '' };
      if (action === 'unlink') return { outcome: 'ok', exit_code: 0, output: '{"unlinked":true}' };
      return { outcome: 'item_bad', message: `unknown action: ${action}` };
    },
  };
}

function buildSampleSpoolLines(): string {
  const lines = [
    // 1. Carried Telethon gateway envelope: DM with hidden anchor link + 52-bit sender ID
    JSON.stringify({
      schema_version: 1,
      capture_id: 'cap-1',
      captured_at: '2026-12-08T10:00:05Z',
      capture_seq: 1,
      provider: 'telegram',
      conversation_id: DM_CHAT_ID,
      sync_direction: 'forward',
      message: {
        id: '101',
        chatId: DM_CHAT_ID,
        conversationId: DM_CHAT_ID,
        chatTitle: 'Zoë Laurent',
        chatType: 'dm',
        sentAt: '2026-12-08T10:00:00Z',
        senderId: ZOE_ID,
        senderDisplayName: 'Zoë Laurent',
        senderUsername: 'Zoe_Laurent',
        senderIsOwner: false,
        boundedText: 'Review the gallery plan before Friday.',
        entities: [
          { type: 'text_url', offset: 11, length: 12, url: 'https://studio.example/floorplan' },
        ],
        sourceVersion: `tg:${DM_CHAT_ID}:101`,
      },
    }),
    // 2. Owner reply in DM (is_from_me + reply_to_message_id)
    JSON.stringify({
      id: '102',
      chat_id: DM_CHAT_ID,
      chat_title: 'Zoë Laurent',
      chat_type: 'dm',
      sender_id: OWNER_ID,
      sender_username: 'owner_handle',
      sender_name: 'Alex Owner',
      is_from_me: true,
      date: '2026-12-08T10:02:00Z',
      text: 'Looks solid, bringing the laser measure.',
      reply_to_message_id: '101',
    }),
    // 3. Forum topic message with group + topic title and folder membership
    JSON.stringify({
      id: '501',
      chat_id: FORUM_GROUP_ID,
      chat_title: '🌿 Studio Guild',
      chat_type: 'supergroup',
      topic_id: '77',
      topic_title: 'Marseille Floorplans',
      sender_id: LUKASZ_ID,
      sender_username: 'lukasz_k',
      sender_name: 'Łukasz Kowalski',
      is_from_me: false,
      date: '2026-12-08T10:10:00Z',
      text: 'Uploaded drawings and budget.',
      entities: [
        { offset: 9, length: 8, url: 'https://files.example/drawings.pdf' },
        { offset: 22, length: 6, url: 'https://files.example/budget.xlsx' },
      ],
      folder_id: 'folder-work',
      folder_name: 'Work',
    }),
    // 4. Forwarded message in forum topic
    JSON.stringify({
      id: '502',
      chat_id: FORUM_GROUP_ID,
      chat_title: '🌿 Studio Guild',
      topic_id: '77',
      topic_title: 'Marseille Floorplans',
      sender_id: ZOE_ID,
      sender_name: 'Zoë Laurent',
      is_from_me: false,
      date: '2026-12-08T10:15:00Z',
      text: 'Carrier confirmed Tuesday morning delivery.',
      forwarded_from: 'Nordic Freight Dispatch',
      reply_to_message_id: '501',
    }),
    // 5. Voice note with local media inside spool/
    JSON.stringify({
      id: '103',
      chat_id: DM_CHAT_ID,
      chat_title: 'Zoë Laurent',
      chat_type: 'dm',
      sender_id: ZOE_ID,
      sender_name: 'Zoë Laurent',
      is_from_me: false,
      date: '2026-12-08T10:20:00Z',
      text: '',
      media_type: 'voice_note',
      media_path: 'spool/media/audio/vn-103.ogg',
      media_mime: 'audio/ogg',
      media_filename: 'vn-103.ogg',
      media_size_bytes: 2048,
      media_duration_seconds: 14,
    }),
  ];
  return `${lines.join('\n')}\n`;
}

function makeSeededHelperDir(spoolContent?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'olympus-tg-test-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'spool', 'media', 'audio'), { recursive: true });
  writeFileSync(
    join(dir, 'spool', 'media', 'audio', 'vn-103.ogg'),
    new Uint8Array([0x4f, 0x67, 0x67, 0x53]),
  );
  writeFileSync(join(dir, 'spool', '2026-12-08.jsonl'), spoolContent ?? buildSampleSpoolLines());
  writeFileSync(join(dir, 'spool', '.capture-seq'), '5\n');
  writeFileSync(
    join(dir, 'qr.png'),
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  writeFileSync(join(dir, 'pairing-status.json'), JSON.stringify({ status: 'linked' }));
  writeFileSync(
    join(dir, 'native-service-readiness.json'),
    JSON.stringify({
      kind: 'telegram_capture_service_readiness',
      authenticated: true,
      approved_chats: 2,
    }),
  );
  writeFileSync(
    join(dir, 'capture-status.json'),
    JSON.stringify({ connected: true, updated_at: '2026-12-08T12:00:00Z' }),
  );
  return dir;
}

const tombstoneSpool = `${JSON.stringify({
  id: '104',
  chat_id: DM_CHAT_ID,
  chat_title: 'Zoë Laurent',
  sender_id: ZOE_ID,
  sender_name: 'Zoë Laurent',
  is_from_me: false,
  date: '2026-12-08T10:30:00Z',
  text: '',
  deleted: true,
})}\n`;

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// 1. Official L0 Connector Conformance Suite (all 9 checks including A8, A17, A18)
runConnectorConformance(() => {
  const dir = makeSeededHelperDir();
  const tombDir = makeSeededHelperDir(tombstoneSpool);
  return {
    connector: createTelegramConnector(),
    script: {
      partId: 'messages',
      expectedMinItems: 5,
      initialSessionData: {
        external_account_id: OWNER_ID,
        display_name: 'Alex Owner',
        paired: 'true',
      },
      authCompleteInput: { sessionId: 'tg-pair-1' },
      local: TELEGRAM_SOURCE_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(dir),
    },
    tombstoneScript: {
      partId: 'messages',
      expectedMinItems: 1,
      local: TELEGRAM_SOURCE_DESCRIPTOR.local!,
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
            external_account_id: OWNER_ID,
            display_name: 'Alex Owner',
            paired: 'true',
          },
          local: TELEGRAM_SOURCE_DESCRIPTOR.local!,
          localHandler: makeLocalHandler(freshDir),
        };
      },
      assertBehaviour: (overridden, baseline) => {
        expect(overridden.result.outcome).toBe('ok');
        expect(baseline.result.outcome).toBe('ok');
        expect(overridden.result.items_emitted).toBe(5);
        expect(baseline.result.items_emitted).toBe(5);
        expect(baseline.handle.emittedBatches).toHaveLength(1);
        expect(overridden.handle.emittedBatches.length).toBeGreaterThan(1);
        expect(overridden.handle.emittedBatches.every((b) => b.items.length <= 2)).toBe(true);
        expect(overridden.handle.committedCursors).toEqual([
          { last_spool_file: '2026-12-08.jsonl' },
        ]);
      },
    },
  };
}, 'Telegram Connector');

describe('Telegram connector features and edge cases', () => {
  test('registers descriptor and creates HelperTable matching memory-core contract', () => {
    const registry = createConnectorRegistry([TELEGRAM_SOURCE_DESCRIPTOR]);
    expect(registry.find('telegram')?.displayName).toBe('Telegram');
    expect(telegramConnector.descriptor.auth).toEqual({
      kind: 'custom_session',
      label: 'Telegram (Telethon MTProto)',
    });
    expect(telegramConnector.descriptor.capabilities).toEqual({
      folders: true,
      conversations: true,
      labels: false,
      senders: true,
      media: true,
      children: true,
    });
    expect(telegramConnector.descriptor.ruleGroupings).toEqual([
      'source',
      'account',
      'conversation',
      'folder',
      'person',
    ]);
    expect(telegramConnector.descriptor.local).toEqual({
      helper: 'telegram-reader',
      handover: 'spool',
    });

    const table: HelperTable = createTelegramHelperTable('/opt/olympus/bin/', '/usr/bin/python3');
    const spec = table['telegram-reader']!;
    expect(spec.program).toBe('/usr/bin/python3');
    expect(spec.stateDirEnv).toBe('OLYMPUS_TELEGRAM_STATE_DIR');
    expect(spec.actions['pair']).toEqual({
      args: ['/opt/olympus/bin/telegram-telethon-reader.py', '--pair-only'],
      wait: false,
    });
    expect(spec.actions['unlink']).toEqual({
      args: ['/opt/olympus/bin/telegram-telethon-reader.py', '--unlink'],
      wait: true,
    });
    expect(spec.actions['capture']).toEqual({
      args: ['/opt/olympus/bin/telegram-telethon-reader.py', '--gateway'],
      wait: false,
      envFromConfig: { capture_scope: 'OLYMPUS_TELEGRAM_ALLOWED_CHAT_SCOPES' },
    });
  });

  test('normalizes forum topics, 52-bit IDs, hidden links, replies, forwards, media, and removes spool post-commit', async () => {
    await withTempDir('olympus-tg-full-', async (dir) => {
      mkdirSync(join(dir, 'spool', 'media', 'audio'), { recursive: true });
      const audioPath = join(dir, 'spool', 'media', 'audio', 'vn-103.ogg');
      const spoolPath = join(dir, 'spool', '2026-12-08.jsonl');
      writeFileSync(audioPath, new Uint8Array([1, 2, 3, 4]));
      writeFileSync(spoolPath, buildSampleSpoolLines());

      const handle = createScriptedConnectorContext('telegram', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { external_account_id: OWNER_ID, display_name: 'Alex Owner' },
        local: TELEGRAM_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir),
      });

      const res = await telegramConnector.sync(handle.ctx);
      expect(res).toEqual({ outcome: 'ok', items_emitted: 5 });
      expect(handle.httpCalls).toHaveLength(0);
      expect(await handle.ctx.getCursor()).toEqual({ last_spool_file: '2026-12-08.jsonl' });

      // Both media file and spool file removed after commit
      expect(existsSync(audioPath)).toBe(false);
      expect(existsSync(spoolPath)).toBe(false);

      const items = handle.emittedBatches.flatMap((b) => b.items);
      const byId = new Map<string, NormalizedItem>(items.map((i) => [i.external_id, i]));
      const convs = handle.emittedBatches.flatMap((b) => b.conversations ?? []);
      const convById = new Map(convs.map((c) => [c.external_id, c]));
      const folders = handle.emittedBatches.flatMap((b) => b.folders ?? []);

      // DM message: hidden anchor link expanded inline + 52-bit ID + @username
      const m101 = byId.get(`${DM_CHAT_ID}:101`)!;
      expect(m101.body_text).toBe(
        'Review the gallery plan (https://studio.example/floorplan) before Friday.',
      );
      expect(m101.sender?.is_from_me).toBe(false);
      expect(m101.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toEqual([
        `provider_id:${ZOE_ID}`,
        'handle:@zoe_laurent',
      ]);

      // Owner reply: is_from_me + reply_to_external_ids
      const m102 = byId.get(`${DM_CHAT_ID}:102`)!;
      expect(m102.sender?.is_from_me).toBe(true);
      expect(m102.reply_to_external_ids).toEqual([`${DM_CHAT_ID}:101`]);
      expect(m102.sender?.identities[0]?.value_norm).toBe(OWNER_ID);

      // Forum topic: parent group + child topic with parent_external_id and "Group — Topic" title
      const parentConv = convById.get(FORUM_GROUP_ID)!;
      expect(parentConv.kind).toBe('group');
      expect(parentConv.title).toBe('🌿 Studio Guild');
      expect(parentConv.parent_external_id).toBeUndefined();

      const topicConvId = `${FORUM_GROUP_ID}:topic:77`;
      const topicConv = convById.get(topicConvId)!;
      expect(topicConv.kind).toBe('topic');
      expect(topicConv.parent_external_id).toBe(FORUM_GROUP_ID);
      expect(topicConv.title).toBe('🌿 Studio Guild — Marseille Floorplans');

      const m501 = byId.get(`${FORUM_GROUP_ID}:501`)!;
      expect(m501.conversation_external_id).toBe(topicConvId);
      expect(m501.body_text).toBe(
        'Uploaded drawings (https://files.example/drawings.pdf) and budget (https://files.example/budget.xlsx).',
      );
      expect(m501.folder_external_ids).toEqual(['folder-work']);
      expect(folders).toEqual([
        { external_id: 'folder-work', grouping_kind: 'folder', name: 'Work' },
      ]);

      // Forwarded reply in topic
      const m502 = byId.get(`${FORUM_GROUP_ID}:502`)!;
      expect(m502.sender?.forwarded_from).toBe('Nordic Freight Dispatch');
      expect(m502.reply_to_external_ids).toEqual([`${FORUM_GROUP_ID}:501`]);

      // Voice note attachment handoff
      const m103 = byId.get(`${DM_CHAT_ID}:103`)!;
      expect(m103.media_kind).toBe('audio');
      expect(m103.body_text).toBeNull();
      expect(m103.attachment_ref).toEqual({
        local_path: 'spool/media/audio/vn-103.ogg',
        mime_type: 'audio/ogg',
        filename: 'vn-103.ogg',
        size_bytes: 2048,
      });
    });
  });

  test('expands hidden links without duplicating URLs already in text and ignores bad spans', () => {
    expect(
      expandEntities('Check docs at https://a.test/docs now', [
        { offset: 6, length: 4, url: 'https://a.test/docs' },
      ]),
    ).toBe('Check docs at https://a.test/docs now');

    expect(
      expandEntities('Short text', [
        { offset: -1, length: 3, url: 'https://bad.test' },
        { offset: 0, length: 99, url: 'https://bad2.test' },
        { offset: 0, length: 5, url: 'https://ok.test' },
        { offset: 2, length: 4, url: 'https://overlap.test' },
      ]),
    ).toBe('Short (https://ok.test) text');
  });

  test('skips malformed lines, normalizes carried mediaFile paths, rejects escaping media paths, handles edits/bare forwards/deletions', async () => {
    await withTempDir('olympus-tg-edge-', async (dir) => {
      mkdirSync(join(dir, 'spool', 'media', '-1009'), { recursive: true });
      const carriedMedia = join(dir, 'spool', 'media', '-1009', '10.abc.jpg');
      writeFileSync(carriedMedia, new Uint8Array([0xff, 0xd8, 0xff]));
      const spoolPath = join(dir, 'spool', '0001.jsonl');
      writeFileSync(
        spoolPath,
        [
          '{not-json',
          JSON.stringify({ missing_id_and_chat: true }),
          // Carried reader attachment with relative media/... path + bare forward
          JSON.stringify({
            schema_version: 1,
            captured_at: '2026-12-08T11:00:00Z',
            conversation_id: '-1009',
            message: {
              id: '10',
              chatId: '-1009',
              chatTitle: 'Field Notes',
              chatType: 'channel',
              sentAt: '2026-12-08T10:59:00Z',
              forwardSource: 'telegram_forward',
              boundedText: 'Site photo',
              attachments: [
                {
                  attachmentId: 'photo:1',
                  type: 'image',
                  mimeType: 'image/jpeg',
                  sizeBytes: 3,
                  mediaFile: 'media/-1009/10.abc.jpg',
                },
              ],
            },
          }),
          // Edit event targeting message 10 + escaping media path rejected
          JSON.stringify({
            id: '11',
            chat_id: '-1009',
            edited_target_id: '10',
            message_kind: 'edit',
            sender_id: ZOE_ID,
            sender_name: 'Zoë Laurent',
            date: '2026-12-08T11:02:00Z',
            text: 'Site photo (updated caption)',
            media_path: '../outside-secret.jpg',
          }),
          // Deletion tombstone
          JSON.stringify({
            id: '12',
            chat_id: '-1009',
            date: '2026-12-08T11:05:00Z',
            status: 'deleted',
            text: 'should be nulled',
          }),
        ].join('\n') + '\n',
      );

      const handle = createScriptedConnectorContext('telegram', {
        partId: 'messages',
        includeSessionStore: true,
        local: TELEGRAM_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir),
      });

      const res = await telegramConnector.sync(handle.ctx);
      expect(res).toEqual({ outcome: 'ok', items_emitted: 3, items_skipped: 2 });
      expect(existsSync(carriedMedia)).toBe(false);
      expect(existsSync(spoolPath)).toBe(false);

      const items = handle.emittedBatches.flatMap((b) => b.items);
      expect(items[0]?.external_id).toBe('-1009:10');
      expect(items[0]?.sender?.forwarded_from).toBe(FORWARDED_ORIGIN_UNKNOWN);
      expect(items[0]?.attachment_ref).toEqual({
        local_path: 'spool/media/-1009/10.abc.jpg',
        mime_type: 'image/jpeg',
        size_bytes: 3,
      });

      expect(items[1]?.external_id).toBe('-1009:10');
      expect(items[1]?.message_kind).toBe('edit');
      expect(items[1]?.parent_external_id).toBeUndefined();
      expect(items[1]?.metadata?.['edit_event_id']).toBe('11');
      expect(items[1]?.attachment_ref).toBeUndefined();

      expect(items[2]?.external_id).toBe('-1009:12');
      expect(items[2]?.status).toBe('deleted');
      expect(items[2]?.body_text).toBeNull();
    });
  });

  test('does NOT remove spool file when ctx.emit throws', async () => {
    await withTempDir('olympus-tg-crash-', async (dir) => {
      mkdirSync(join(dir, 'spool'), { recursive: true });
      const spoolPath = join(dir, 'spool', '2026-12-08.jsonl');
      writeFileSync(
        spoolPath,
        `${JSON.stringify({ id: '1', chat_id: DM_CHAT_ID, sender_id: ZOE_ID, text: 'hi', date: '2026-12-08T10:00:00Z' })}\n`,
      );
      const handle = createScriptedConnectorContext('telegram', {
        partId: 'messages',
        includeSessionStore: true,
        local: TELEGRAM_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir),
      });
      const failingCtx = {
        ...handle.ctx,
        async emit() {
          throw new Error('disk full on commit');
        },
      };
      await expect(telegramConnector.sync(failingCtx)).rejects.toThrow('disk full on commit');
      expect(existsSync(spoolPath)).toBe(true);
      expect(handle.localCalls.filter((c) => c.kind === 'remove')).toHaveLength(0);
    });
  });

  test('handles idle No chats chosen state and full custom session lifecycle (begin/complete/validate/revoke)', async () => {
    await withTempDir('olympus-tg-session-', async (dir) => {
      // Linked with 0 approved chats and no spool dir yet -> idle ok ("No chats chosen")
      writeFileSync(join(dir, 'pairing-status.json'), JSON.stringify({ status: 'linked' }));
      writeFileSync(
        join(dir, 'native-service-readiness.json'),
        JSON.stringify({ authenticated: true, approved_chats: 0 }),
      );

      const idleHandle = createScriptedConnectorContext('telegram', {
        partId: 'messages',
        includeSessionStore: true,
        local: TELEGRAM_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir),
      });
      const idleSync = await telegramConnector.sync(idleHandle.ctx);
      expect(idleSync).toEqual({ outcome: 'ok', items_emitted: 0, message: 'No chats chosen' });

      const sessionCtx = idleHandle.ctx as CustomSessionContext;
      const valIdle = await telegramConnector.session!.validate(sessionCtx);
      expect(valIdle).toEqual({ status: 'ok', message: 'No chats chosen' });

      // begin() without qr.png falls back to code prompt
      writeFileSync(
        join(dir, 'pairing-status.json'),
        JSON.stringify({
          status: 'code_sent',
          prompt: 'Enter 5-digit Telegram code',
          session_id: 's-42',
        }),
      );
      const codeBegin = await telegramConnector.session!.begin(sessionCtx);
      expect(codeBegin).toEqual({
        kind: 'code',
        prompt: 'Enter 5-digit Telegram code',
        sessionId: 's-42',
      });

      // begin() with qr.png returns QR data URI
      writeFileSync(join(dir, 'qr.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
      const qrBegin = await telegramConnector.session!.begin(sessionCtx);
      expect(qrBegin.kind).toBe('qr');
      expect(qrBegin.data?.startsWith('data:image/png;base64,')).toBe(true);

      // complete() with ready receipt persists 52-bit account ID and display name
      writeFileSync(join(dir, 'pairing-status.json'), JSON.stringify({ status: 'linked' }));
      const completed = await telegramConnector.session!.complete(sessionCtx, {
        params: {
          receipt: JSON.stringify({
            status: 'ready',
            event: 'ready',
            proof: { authenticated: true },
            user_id: OWNER_ID,
            display_name: 'Alex Owner',
            username: 'alex_tg',
          }),
        },
      });
      expect(completed).toEqual({
        status: 'ok',
        external_account_id: OWNER_ID,
        display_name: 'Alex Owner',
      });
      expect(await telegramConnector.identify!(sessionCtx)).toEqual({
        external_account_id: OWNER_ID,
        display_name: 'Alex Owner',
      });

      // validate() detects logged_out / revoked session as auth_expired
      writeFileSync(
        join(dir, 'pairing-status.json'),
        JSON.stringify({ status: 'logged_out', logged_out: true, message: 'Session terminated' }),
      );
      const expired = await telegramConnector.session!.validate(sessionCtx);
      expect(expired).toEqual({ status: 'auth_expired', message: 'Session terminated' });

      // revoke() throws if unlink fails, and clears sessionStore on success
      const failRevokeHandle = createScriptedConnectorContext('telegram', {
        includeSessionStore: true,
        initialSessionData: { external_account_id: OWNER_ID, paired: 'true' },
        local: TELEGRAM_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir, {
          run: () => ({ outcome: 'ok', exit_code: 1, output: '{"unlinked":false}' }),
        }),
      });
      await expect(
        telegramConnector.session!.revoke(failRevokeHandle.ctx as CustomSessionContext),
      ).rejects.toThrow('unlink failed');
      expect(await failRevokeHandle.ctx.sessionStore!.get('paired')).toBe('true');

      await telegramConnector.session!.revoke(sessionCtx);
      expect(await sessionCtx.sessionStore.keys()).toEqual([]);
    });
  });
});
