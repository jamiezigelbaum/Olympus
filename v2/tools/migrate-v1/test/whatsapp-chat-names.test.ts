import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LIMITS, createPrivateReadScope } from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { migrateV1 } from '../src/main.ts';
import { V1_LEGACY_WHATSAPP_SOURCE_ID } from '../src/read/v1-levels.ts';
import { V1_DOMAINS, V1_TRUST } from '../../../proving-ground/archive/v1-names.ts';
import { writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { TIMESTAMP } from './reader-door-fixtures.ts';

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

describe('migrate-v1 WhatsApp chat name preservation and sign-in summary', () => {
  test('uses whatsapp-live/group-names.json and DM sender labels instead of attachment filenames or raw JIDs, and reports sources needing sign-in', async () => {
    await withTempDir('migrate-v1-wa-names-', async (tmp) => {
      const root = join(tmp, 'v1-root');
      const dataDir = join(tmp, 'v2-data');
      const workDir = join(tmp, 'work');
      const backupDir = join(tmp, 'backup');
      const waDir = join(root, 'sources', V1_LEGACY_WHATSAPP_SOURCE_ID, '1', 'stores');
      const waLiveDir = join(root, 'whatsapp-live');
      mkdirSync(waDir, { recursive: true, mode: 0o700 });
      mkdirSync(waLiveDir, { recursive: true, mode: 0o700 });
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });

      const groupJid = '120363012345678@g.us';
      const dmJid = '15552223333@s.whatsapp.net';

      writeFileSync(
        join(waLiveDir, 'group-names.json'),
        JSON.stringify({
          version: 1,
          updated_at: '2026-12-23T00:00:00Z',
          groups: {
            [groupJid]: 'Founders Group',
          },
        }),
      );

      const h1 = sha256Hex('Photo attachment in group');
      const h2 = sha256Hex('Voice memo in DM');
      const h3 = sha256Hex('Hello from Sarah');

      writeV1Store(join(waDir, `${V1_DOMAINS.internal}.sqlite`), {
        sync_runs: [
          {
            sync_run_id: 'wa-run-1',
            corpus_id: 'wa-corpus',
            connector_id: 'whatsapp',
            status: 'completed',
            started_at: TIMESTAMP,
          },
        ],
        items: [
          {
            item_pk: 1,
            family: 'chat',
            local_item_id: `acct-wa:${groupJid}:m1`,
            parent_local_item_id: null,
            provider: 'whatsapp',
            account_scope: 'acct-wa',
            provider_conversation_id: groupJid,
            provider_item_id: 'm1',
            title: 'IMG_20261223.jpg',
            mime_type: 'image/jpeg',
            authored_at: TIMESTAMP,
            fetched_at: TIMESTAMP,
            indexed_at: TIMESTAMP,
            content_hash: h1,
            trust_tier: V1_TRUST[V1_DOMAINS.internal],
            tombstoned: 0,
            sync_run_id: 'wa-run-1',
            sender_id: '15551110000@s.whatsapp.net',
            sender_label: 'Alex',
            sender_is_owner: 0,
          },
          {
            item_pk: 2,
            family: 'chat',
            local_item_id: `acct-wa:${dmJid}:m2`,
            parent_local_item_id: null,
            provider: 'whatsapp',
            account_scope: 'acct-wa',
            provider_conversation_id: dmJid,
            provider_item_id: 'm2',
            title: 'PTT-20261223-WA0001.opus',
            mime_type: 'audio/ogg',
            authored_at: TIMESTAMP,
            fetched_at: TIMESTAMP,
            indexed_at: TIMESTAMP,
            content_hash: h2,
            trust_tier: V1_TRUST[V1_DOMAINS.internal],
            tombstoned: 0,
            sync_run_id: 'wa-run-1',
            sender_id: 'owner',
            sender_label: 'Me',
            sender_is_owner: 1,
          },
          {
            item_pk: 3,
            family: 'chat',
            local_item_id: `acct-wa:${dmJid}:m3`,
            parent_local_item_id: null,
            provider: 'whatsapp',
            account_scope: 'acct-wa',
            provider_conversation_id: dmJid,
            provider_item_id: 'm3',
            title: null,
            mime_type: 'text/plain',
            authored_at: TIMESTAMP,
            fetched_at: TIMESTAMP,
            indexed_at: TIMESTAMP,
            content_hash: h3,
            trust_tier: V1_TRUST[V1_DOMAINS.internal],
            tombstoned: 0,
            sync_run_id: 'wa-run-1',
            sender_id: dmJid,
            sender_label: 'Sarah Connor',
            sender_is_owner: 0,
          },
        ],
        chunks: [
          {
            chunk_pk: 1,
            item_pk: 1,
            chunk_index: 0,
            bounded_text: 'Photo attachment in group',
            content_hash: h1,
            indexed_at: TIMESTAMP,
          },
          {
            chunk_pk: 2,
            item_pk: 2,
            chunk_index: 0,
            bounded_text: 'Voice memo in DM',
            content_hash: h2,
            indexed_at: TIMESTAMP,
          },
          {
            chunk_pk: 3,
            item_pk: 3,
            chunk_index: 0,
            bounded_text: 'Hello from Sarah',
            content_hash: h3,
            indexed_at: TIMESTAMP,
          },
        ],
      });

      const res = await migrateV1({
        root,
        dataDir,
        workDir,
        backupDir,
        limits: DEFAULT_LIMITS,
      });
      expect(res.exitCode).toBe(0);
      expect(res.codes).toEqual([]);
      expect(res.sources_needing_sign_in).toEqual(['whatsapp']);

      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
        readonly: true,
      });
      try {
        const scope = createPrivateReadScope('test');
        const convs = await store.listConversations(scope, { limit: 10 });
        const titles = convs.conversations.map((c) => c.title).sort();
        expect(titles).toEqual(['Founders Group', 'Sarah Connor']);
      } finally {
        await store.close();
      }
    });
  });
});
