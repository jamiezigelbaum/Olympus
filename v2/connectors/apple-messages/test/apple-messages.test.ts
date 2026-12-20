import { execFile, execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type * as Core from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  APPLE_MESSAGES_SOURCE_DESCRIPTOR,
  appleDateToUnixMs,
  appleMessagesConnector,
  buildAppleMessagesBatch,
  createAppleMessagesHelperTable,
  extractAttributedBodyText,
  normalizeHandle,
} from '../src/index.ts';

function makeTypedStreamBlob(text: string): string {
  const utf8 = Buffer.from(text, 'utf8');
  const head = Buffer.from('streamtyped...NSString\x01\x94\x84\x01+', 'latin1');
  const len = Buffer.from([utf8.length]);
  return Buffer.concat([head, len, utf8, Buffer.from('\x86\x84', 'latin1')]).toString('base64');
}

describe('@olympus/connector-apple-messages (M5)', () => {
  test('converts CoreData nanoseconds & seconds, extracts attributedBody, and resolves Mac Contacts', () => {
    expect(APPLE_MESSAGES_SOURCE_DESCRIPTOR.parts[0]?.freshness.mode).toBe('push');
    expect(appleDateToUnixMs(788_918_400)).toBe(Date.UTC(2026, 0, 1));
    expect(appleDateToUnixMs(788_918_400 * 1_000_000_000)).toBe(Date.UTC(2026, 0, 1));
    expect(normalizeHandle('+1 (415) 555-0199')).toEqual({ kind: 'phone', value: '+14155550199' });
    expect(extractAttributedBodyText(makeTypedStreamBlob('Dinner at 7?'))).toBe('Dinner at 7?');

    const batch = buildAppleMessagesBatch({
      contacts: [
        {
          display_name: 'Alice Rivera',
          phones: ['+1 (415) 555-0199'],
          emails: ['Alice@Example.com'],
        },
      ],
      chats: [
        {
          chat_guid: 'iMessage;-;+14155550199',
          display_name: null,
          is_group: false,
          participants: ['+14155550199'],
        },
      ],
      messages: [
        {
          rowid: 101,
          guid: 'msg-1',
          chat_guid: 'iMessage;-;+14155550199',
          text: null,
          attributed_body_b64: makeTypedStreamBlob('Dinner at 7?'),
          handle: '+14155550199',
          is_from_me: false,
          apple_date: 788_918_400 * 1_000_000_000,
        },
        {
          rowid: 102,
          guid: 'msg-2',
          chat_guid: 'iMessage;-;+14155550199',
          text: 'Sounds great!',
          handle: null,
          is_from_me: true,
          apple_date: 788_918_460 * 1_000_000_000,
          reply_to_guid: 'msg-1',
        },
      ],
      done: true,
    });

    expect(batch.conversations).toHaveLength(1);
    expect(batch.conversations?.[0]?.title).toBe('Alice Rivera');
    expect(batch.conversations?.[0]?.kind).toBe('dm');
    expect(batch.items).toHaveLength(2);
    expect(batch.items[0]?.body_text).toBe('Dinner at 7?');
    expect(batch.items[0]?.sender?.identities[0]?.display_name).toBe('Alice Rivera');
    expect(batch.items[0]?.sender?.identities[0]?.name_source).toBe('contact');
    expect(batch.items[1]?.reply_to_external_ids).toEqual(['msg-1']);
    expect(batch.cursor).toEqual({ last_rowid: 102 });
    expect(batch.conversations?.[0]?.roster_complete).toBe(true);
  });

  test('reader helper scans synthetic chat.db + AddressBook and pushes over /v1/ingest with full group rosters', async () => {
    const readerBin = fileURLToPath(
      new URL('../bin/olympus-apple-messages-reader', import.meta.url),
    );
    const table = createAppleMessagesHelperTable('/opt/olympus/bin');
    expect(table['apple-messages-reader'].program).toBe(
      '/opt/olympus/bin/olympus-apple-messages-reader',
    );

    await withTempDir('olympus-apple-msg-e2e-', async (dir) => {
      const chatDb = join(dir, 'chat.db');
      const contactsDir = join(dir, 'contacts');
      const stateDir = join(dir, 'state');
      const pushStateDir = join(dir, 'push-state');
      await mkdir(contactsDir, { recursive: true });
      const attrB64 = makeTypedStreamBlob('Attributed body hello');

      // Build realistic synthetic Apple chat.db + AddressBook-v22.abcddb via python3 sqlite3
      execFileSync(
        'python3',
        [
          '-c',
          `
import base64, sqlite3, sys
chat_db, contacts_db, attr_b64 = sys.argv[1], sys.argv[2], sys.argv[3]
c = sqlite3.connect(chat_db)
c.executescript("""
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT, style INTEGER);
CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER, is_from_me INTEGER, date INTEGER, thread_originator_guid TEXT, associated_message_type INTEGER);
CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, transfer_name TEXT, filename TEXT, mime_type TEXT);
CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
INSERT INTO handle VALUES (1, '+14155550101'), (2, '+14155550102');
INSERT INTO chat VALUES (10, 'iMessage;+;chat999', 'Weekend Crew', 43);
INSERT INTO chat_handle_join VALUES (10, 1), (10, 2);
INSERT INTO message VALUES (100, 'm-100', 'See you Saturday', NULL, 1, 0, 788918400000000000, NULL, 0);
INSERT INTO chat_message_join VALUES (10, 100);
""")
c.execute(
  "INSERT INTO message VALUES (101, 'm-101', NULL, ?, 1, 0, 788918460000000000, 'm-100', 0)",
  (base64.b64decode(attr_b64),)
)
c.execute("INSERT INTO chat_message_join VALUES (10, 101)")
c.commit()
c.close()

ab = sqlite3.connect(contacts_db)
ab.executescript("""
CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZNICKNAME TEXT, ZORGANIZATION TEXT);
CREATE TABLE ZABCDPHONENUMBER (ZOWNER INTEGER, ZFULLNUMBER TEXT);
CREATE TABLE ZABCDEMAILADDRESS (ZOWNER INTEGER, ZADDRESSNORMALIZED TEXT);
INSERT INTO ZABCDRECORD VALUES (1, 'Alice', 'Rivera', NULL, NULL), (2, 'Bob', 'Silent', NULL, NULL);
INSERT INTO ZABCDPHONENUMBER VALUES (1, '+1 (415) 555-0101'), (2, '+1 (415) 555-0102');
""")
ab.commit()
ab.close()
`,
          chatDb,
          join(contactsDir, 'AddressBook-v22.abcddb'),
          attrB64,
        ],
        { encoding: 'utf8' },
      );

      // 1. Test local --scan mode + appleMessagesConnector.sync()
      const scanOut = execFileSync(readerBin, ['--scan'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          OLYMPUS_APPLE_MESSAGES_CHAT_DB: chatDb,
          OLYMPUS_APPLE_MESSAGES_CONTACTS_DIR: contactsDir,
          OLYMPUS_APPLE_MESSAGES_STATE_DIR: stateDir,
        },
      });
      const scanJson = JSON.parse(scanOut.trim()) as { status: string; messages: number };
      expect(scanJson.status).toBe('ok');
      expect(scanJson.messages).toBe(2);

      const emitted: Core.NormalizedBatch[] = [];
      const local: Core.ConnectorLocal = {
        run: async () => ({ outcome: 'ok', exit_code: 0, output: scanOut }),
        list: async (rel) => {
          const entries = await readdir(join(stateDir, rel), { withFileTypes: true });
          return {
            outcome: 'ok',
            entries: entries.map((e) => ({
              name: e.name,
              kind: e.isDirectory() ? 'dir' : 'file',
              size_bytes: 0,
              modified_ms: Date.now(),
            })),
          };
        },
        read: async (rel) => ({
          outcome: 'ok',
          bytes: new Uint8Array(await readFile(join(stateDir, rel))),
          modified_ms: Date.now(),
        }),
        remove: async (rel) => {
          await rm(join(stateDir, rel), { force: true });
          return { outcome: 'ok', removed: true };
        },
      };
      const syncRes = await appleMessagesConnector.sync({
        accountId: 'acct-imsg',
        sourceId: 'apple-messages',
        partId: 'messages',
        limits: DEFAULT_LIMITS,
        signal: new AbortController().signal,
        nowMs: () => Date.now(),
        getCursor: async () => ({}),
        isKnownExternalId: async () => false,
        http: async () => {
          throw new Error('unused');
        },
        local,
        emit: async (b) => {
          emitted.push(b);
          return { accepted: b.items.length };
        },
      });
      expect(syncRes.outcome).toBe('ok');
      expect(syncRes.items_emitted).toBe(2);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.conversations?.[0]?.title).toBe('Weekend Crew');
      expect(emitted[0]?.conversations?.[0]?.roster_complete).toBe(true);
      expect(emitted[0]?.conversations?.[0]?.participants?.map((p) => p.display_name)).toEqual([
        'Alice Rivera',
        'Bob Silent',
      ]);
      expect(emitted[0]?.items.map((i) => i.body_text)).toEqual([
        'See you Saturday',
        'Attributed body hello',
      ]);

      // 2. Test --push mode to a local HTTP /v1/ingest server
      const pushedPayloads: Array<Record<string, unknown>> = [];
      const srv = createServer((req, res) => {
        if (req.url === '/v1/ingest' && req.method === 'POST') {
          expect(req.headers.authorization).toBe('Bearer oly_test_push_tok');
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(Buffer.from(c)));
          req.on('end', () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
              string,
              unknown
            >;
            pushedPayloads.push(parsed);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ accepted: 2, created: 2, updated: 0, rejected: 0 }));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      try {
        const { stdout: pushOut } = await execFileAsync(
          readerBin,
          [
            '--push',
            '--url',
            `http://127.0.0.1:${port}`,
            '--token',
            'oly_test_push_tok',
            '--account-id',
            'acct-remote-1',
            '--state-dir',
            pushStateDir,
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              OLYMPUS_APPLE_MESSAGES_CHAT_DB: chatDb,
              OLYMPUS_APPLE_MESSAGES_CONTACTS_DIR: contactsDir,
            },
          },
        );
        const pushJson = JSON.parse(pushOut.trim()) as { status: string; items_pushed: number };
        expect(pushJson.status).toBe('ok');
        expect(pushJson.items_pushed).toBe(2);
        expect(pushedPayloads.length).toBeGreaterThanOrEqual(2); // roster + messages
        expect(pushedPayloads[0]?.['source']).toBe('apple-messages');
        expect(pushedPayloads[0]?.['account_id']).toBe('acct-remote-1');
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    });
  });

  test('stages local attachments into spool/media, emits attachment_ref + multi-attachment child items, and declares local scheduled sync', () => {
    const freshness = APPLE_MESSAGES_SOURCE_DESCRIPTOR.parts[0]?.freshness;
    expect(freshness?.mode).toBe('push');
    if (freshness?.mode === 'push') {
      expect(freshness.localScheduledIntervalLimit).toBe('SYNC_INTERVAL_FREQUENT_MS');
    }

    const batch = buildAppleMessagesBatch({
      contacts: [{ display_name: 'Alice Rivera', phones: ['+14155550199'] }],
      chats: [
        {
          chat_guid: 'iMessage;-;+14155550199',
          display_name: null,
          is_group: false,
          participants: ['+14155550199'],
        },
      ],
      messages: [
        {
          rowid: 201,
          guid: 'msg-att-1',
          chat_guid: 'iMessage;-;+14155550199',
          text: 'Check these two files',
          handle: '+14155550199',
          is_from_me: false,
          apple_date: 788_918_400 * 1_000_000_000,
          attachments: [
            {
              filename: 'receipt.heic',
              mime: 'image/heic',
              local_rel: 'spool/media/201-0-receipt.heic',
              size_bytes: 2048,
            },
            {
              filename: 'invoice.pdf',
              mime: 'application/pdf',
              local_rel: 'spool/media/201-1-invoice.pdf',
              size_bytes: 4096,
            },
          ],
        },
        {
          rowid: 202,
          guid: 'msg-att-2',
          chat_guid: 'iMessage;-;+14155550199',
          text: null,
          handle: '+14155550199',
          is_from_me: false,
          apple_date: 788_918_460 * 1_000_000_000,
          attachment_filename: 'voice.caf',
          attachment_mime: 'audio/x-caf',
          attachment_local_rel: 'spool/media/202-0-voice.caf',
          attachment_size_bytes: 1024,
        },
      ],
      done: true,
    });

    expect(batch.items).toHaveLength(3);
    // Captioned multi-attachment primary item keeps caption + attachment_ref
    expect(batch.items[0]?.external_id).toBe('msg-att-1');
    expect(batch.items[0]?.media_kind).toBe('image');
    expect(batch.items[0]?.body_text).toBe('Check these two files');
    expect(batch.items[0]?.attachment_ref).toEqual({
      local_path: 'spool/media/201-0-receipt.heic',
      mime_type: 'image/heic',
      filename: 'receipt.heic',
      size_bytes: 2048,
    });
    // Secondary attachment emitted as child item
    expect(batch.items[1]?.external_id).toBe('msg-att-1:att:1');
    expect(batch.items[1]?.parent_external_id).toBe('msg-att-1');
    expect(batch.items[1]?.media_kind).toBe('document');
    expect(batch.items[1]?.body_text).toBeNull();
    expect(batch.items[1]?.attachment_ref?.local_path).toBe('spool/media/201-1-invoice.pdf');
    // Uncaptioned local audio attachment sets body_text=null so @olympus/extract transcribes it
    expect(batch.items[2]?.external_id).toBe('msg-att-2');
    expect(batch.items[2]?.media_kind).toBe('audio');
    expect(batch.items[2]?.body_text).toBeNull();
    expect(batch.items[2]?.attachment_ref?.local_path).toBe('spool/media/202-0-voice.caf');
  });
});
