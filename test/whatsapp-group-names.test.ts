import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalConnectorStore } from '../src/workers/connector-store/local-index.ts';
import { WHATSAPP_GROUP_NAMES_FILE, readWhatsAppGroupNames } from '../src/workers/whatsapp/live-connector.ts';
import {
  WHATSAPP_LIVE_CORPUS_ID,
  createWhatsAppConnectorStoreSyncHandler,
  createWhatsAppTierLane,
} from '../src/workers/whatsapp/store-sync.ts';

describe('WhatsApp group-name resolution and conversation-title backfill', () => {
  test('backfills existing group messages indexed with raw JIDs once spool/group-names.json appears and labels new lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'olympus-wa-group-names-'));
    const spoolDir = join(dir, 'spool');
    const dataDir = join(dir, 'data');
    mkdirSync(spoolDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const env = { OLYMPUS_DATA_DIR: dataDir };
    const groupJid = '120363000000000999@g.us';

    // Spool two messages captured before group names existed (empty chat_name).
    const spoolFile = join(spoolDir, '2026-11-28.jsonl');
    const line1 = JSON.stringify({
      id: 'WA_MSG_1',
      chat_jid: groupJid,
      chat_name: '',
      sender_jid: '351910000001@s.whatsapp.net',
      sender_name: 'Teacher',
      from_me: false,
      timestamp: '2026-11-28T10:00:00Z',
      text: 'Reminder: please pack rain boots for tomorrow field trip.',
    });
    const line2 = JSON.stringify({
      id: 'WA_MSG_2',
      chat_jid: groupJid,
      chat_name: '',
      sender_jid: '351910000002@s.whatsapp.net',
      sender_name: 'Parent',
      from_me: false,
      timestamp: '2026-11-28T10:05:00Z',
      text: 'Thanks for the update, we will bring them!',
    });
    writeFileSync(spoolFile, `${line1}\n${line2}\n`, 'utf8');

    const store = new LocalConnectorStore({
      dbPath: join(dataDir, 'wa-secure.sqlite'),
      corpusId: WHATSAPP_LIVE_CORPUS_ID,
      family: 'chat',
      trustDomain: 'secure_local',
    });
    const lane = createWhatsAppTierLane({ store, env });
    const handler = createWhatsAppConnectorStoreSyncHandler({
      store,
      spoolDir,
      env,
      tierSet: lane.set,
    });

    try {
      await handler.pull();

      const searchAll = (query: string) => [
        ...store.searchItemsDetailed(query, 10).rows,
        ...(lane.newStores.internal?.current()?.searchItemsDetailed(query, 10).rows ?? []),
      ];

      // Before group-names.json exists, searching by group name misses completely.
      expect(searchAll('Sala Amor')).toHaveLength(0);

      // Bridge connects and writes spool/group-names.json.
      writeFileSync(
        join(spoolDir, WHATSAPP_GROUP_NAMES_FILE),
        `${JSON.stringify({
          version: 1,
          updated_at: '2026-11-28T22:00:00Z',
          groups: { [groupJid]: 'Sala Amor' },
        })}\n`,
        'utf8',
      );
      expect(readWhatsAppGroupNames(spoolDir)?.names.get(groupJid)).toBe('Sala Amor');

      // Next pull backfills existing rows even with zero new spool lines.
      await handler.pull();

      const after = searchAll('Sala Amor');
      expect(after.map((row) => row.sourceItem.providerItemId).sort()).toEqual(['WA_MSG_1', 'WA_MSG_2']);
      for (const row of after) {
        expect(row.title).toBe('Sala Amor');
        expect(row.conversationLabel).toBe('Sala Amor');
      }

      // A newly spooled line with empty chat_name also resolves its group name immediately on ingest.
      const line3 = JSON.stringify({
        id: 'WA_MSG_3',
        chat_jid: groupJid,
        chat_name: '',
        sender_jid: '351910000001@s.whatsapp.net',
        sender_name: 'Teacher',
        from_me: false,
        timestamp: '2026-11-28T10:10:00Z',
        text: 'Bus leaves at 9am sharp.',
      });
      writeFileSync(spoolFile, `${line1}\n${line2}\n${line3}\n`, 'utf8');
      await handler.pull();

      const afterThird = searchAll('Sala Amor');
      expect(afterThird.map((row) => row.sourceItem.providerItemId).sort()).toEqual([
        'WA_MSG_1',
        'WA_MSG_2',
        'WA_MSG_3',
      ]);
      expect(afterThird.every((row) => row.title === 'Sala Amor')).toBe(true);
    } finally {
      lane.newStores.internal?.current()?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
