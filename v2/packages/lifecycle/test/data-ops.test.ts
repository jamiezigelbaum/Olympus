import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
} from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { createCredentialStore } from '../src/credentials.ts';
import {
  deleteAllData,
  deleteSourceData,
  exportAllData,
  uninstallOlympus,
} from '../src/data-ops.ts';

describe('@olympus/lifecycle data operations (export, delete, uninstall)', () => {
  test('exportAllData exports non-Secret items and never leaks Secret content', async () => {
    await withTempDir('olympus-lifecycle-exp-', async (root) => {
      const dataDir = join(root, 'data');
      const outDir = join(root, 'export');
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        const acct = await store.upsertAccount({
          source: 'notes',
          part: 'default',
          external_account_id: 'owner',
          display_name: 'Owner',
          status: 'active',
        });
        await store.upsertItem({
          account_id: acct.id,
          source: 'notes',
          external_id: 'pub-1',
          media_kind: 'document',
          title: 'Public Note Title',
          body_text: 'Ordinary public note body.',
          authored_at: 1_700_000_000_000,
          saved_at: 1_700_000_000_000,
          extract_status: 'ready',
        });
        const sec = await store.upsertItem({
          account_id: acct.id,
          source: 'notes',
          external_id: 'sec-1',
          media_kind: 'document',
          title: 'TOP_SECRET_CANARY_TITLE',
          body_text: 'TOP_SECRET_CANARY_BODY',
          authored_at: 1_700_000_000_001,
          saved_at: 1_700_000_000_001,
          extract_status: 'ready',
        });
        await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: sec.item_id,
          tier: LEVEL_SECRET,
          rule_kind: 'tier',
          source_origin: 'dashboard',
        });

        const res = await exportAllData({ store, outDir });
        expect(res.secret_excluded).toBe(true);
        expect(res.scope_mode).toBe('private_only');
        expect(res.items).toBe(1);
        expect(res.pending_judge_items).toBe(1);
        expect(res.withheld_secure_items).toBe(1);
        expect(res.accounts).toBe(1);
        expect(res.items_sha256).toBe(
          createHash('sha256').update(readFileSync(res.items_path)).digest('hex'),
        );
        const manifestRaw = readFileSync(res.manifest_path, 'utf8');
        const itemsRaw = readFileSync(res.items_path, 'utf8');
        expect(itemsRaw).toContain('Public Note Title');
        expect(itemsRaw).not.toContain('Ordinary public note body.');
        expect(manifestRaw).not.toContain('TOP_SECRET_CANARY');
        expect(itemsRaw).not.toContain('TOP_SECRET_CANARY');
      } finally {
        await store.close();
      }
    });
  });

  test('exportAllData streams scoped conversation JSONL with Secure/pending text under elevated scope and excludes Secret', async () => {
    await withTempDir('olympus-lifecycle-scoped-exp-', async (root) => {
      const dataDir = join(root, 'data');
      const outDir = join(root, 'export-conv');
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        const acct = await store.upsertAccount({
          source: 'chat-src',
          part: 'messages',
          external_account_id: 'chat-owner',
          display_name: 'Chat',
          status: 'active',
        });
        const convTarget = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'happy-5th',
          title: 'Happy 5th',
          kind: 'group',
          metadata_json: JSON.stringify({ roster_complete: true }),
        });
        const convOther = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'other-chat',
          title: 'Other Chat',
          kind: 'group',
        });
        const alice = await store.upsertPerson({ display_name: 'Alice' });
        await store.upsertConversationParticipants?.({
          conversation_id: convTarget.id,
          source: 'roster',
          replace_roster: true,
          participants: [{ person_id: alice.id, role: 'member' }],
        });

        const msgOldPending = await store.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          external_id: 'm1',
          conversation_id: convTarget.id,
          media_kind: 'text',
          body_text: '2022 pending-judge message text',
          authored_at: 1_650_000_000_000,
          saved_at: 1_650_000_000_000,
          extract_status: 'ready',
        });
        const msgNewJudged = await store.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          external_id: 'm2',
          conversation_id: convTarget.id,
          media_kind: 'text',
          body_text: '2026 judged private message text',
          authored_at: 1_770_000_000_000,
          saved_at: 1_770_000_000_000,
          extract_status: 'ready',
        });
        await store.recordJudgeVerdict({
          item_id: msgNewJudged.item_id,
          judged_hash: (await store.getItem(
            createElevatedReadScope({
              maxLevel: LEVEL_SECURE,
              callerId: 'test',
              reason: 'read hash',
            }),
            msgNewJudged.item_id,
          ))!.body_hash!,
          level: LEVEL_PRIVATE,
          judge_version: 'v1',
          model: 'test-sort',
          judged_at: 1_770_000_001_000,
        });
        const msgSecret = await store.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          external_id: 'm3-secret',
          conversation_id: convTarget.id,
          media_kind: 'text',
          body_text: 'SECRET_TOKEN_NEVER_EXPORT',
          authored_at: 1_770_000_002_000,
          saved_at: 1_770_000_002_000,
          extract_status: 'ready',
        });
        await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: msgSecret.item_id,
          tier: LEVEL_SECRET,
          rule_kind: 'tier',
          source_origin: 'dashboard',
        });
        await store.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          external_id: 'other-m1',
          conversation_id: convOther.id,
          media_kind: 'text',
          body_text: 'OTHER_CHAT_SHOULD_NOT_EXPORT',
          authored_at: 1_770_000_003_000,
          saved_at: 1_770_000_003_000,
          extract_status: 'ready',
        });

        const elevated = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'test-export',
          reason: 'owner-tapped export',
        });
        const res = await exportAllData({
          store,
          outDir,
          scope: elevated,
          filter: { conversation_id: convTarget.id },
        });
        expect(res.scope_mode).toBe('non_secret');
        expect(res.secret_excluded).toBe(true);
        expect(res.items).toBe(2);
        expect(res.private_items).toBe(1);
        expect(res.pending_judge_items).toBe(1);
        expect(res.withheld_secure_items).toBe(0);
        expect(res.conversations).toBe(1);

        const lines = readFileSync(res.items_path, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { id: string; body_text: string | null });
        expect(lines.map((l) => l.id)).toEqual([msgOldPending.item_id, msgNewJudged.item_id]);
        expect(lines[0]!.body_text).toBe('2022 pending-judge message text');
        expect(lines[1]!.body_text).toBe('2026 judged private message text');

        const manifest = JSON.parse(readFileSync(res.manifest_path, 'utf8')) as {
          items_sha256: string;
          roster_complete?: boolean;
          participants?: { display_name: string }[];
        };
        expect(manifest.items_sha256).toBe(res.items_sha256);
        expect(manifest.roster_complete).toBe(true);
        expect(manifest.participants?.map((p) => p.display_name)).toEqual(['Alice']);
        expect(readFileSync(res.items_path, 'utf8')).not.toContain('SECRET_TOKEN_NEVER_EXPORT');
        expect(readFileSync(res.items_path, 'utf8')).not.toContain('OTHER_CHAT_SHOULD_NOT_EXPORT');
      } finally {
        await store.close();
      }
    });
  });

  test('deleteSourceData removes one source, releases its media-cache files & clears credentials without touching others', async () => {
    await withTempDir('olympus-lifecycle-delsrc-', async (root) => {
      const dataDir = join(root, 'data');
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const creds = createCredentialStore({
        dataDir,
        limits: DEFAULT_LIMITS,
        keyBackend: 'key-file',
      });
      try {
        const a1 = await store.upsertAccount({
          source: 'alpha',
          part: 'default',
          external_account_id: 'a1',
          display_name: 'Alpha',
          status: 'active',
        });
        const b1 = await store.upsertAccount({
          source: 'beta',
          part: 'default',
          external_account_id: 'b1',
          display_name: 'Beta',
          status: 'active',
        });
        await creds.set(`${a1.id}.oauth.access_token`, 'tok-alpha');
        await creds.set(`${b1.id}.oauth.access_token`, 'tok-beta');

        const itemA = await store.upsertItem({
          account_id: a1.id,
          source: 'alpha',
          external_id: 'alpha-1',
          media_kind: 'image',
          title: 'Alpha Photo',
          body_text: 'photo text',
          authored_at: 1_700_000_000_000,
          saved_at: 1_700_000_000_000,
          extract_status: 'ready',
        });
        const mediaBytes = Buffer.from('photo-jpeg-data');
        const mediaSha = createHash('sha256').update(mediaBytes).digest('hex');
        mkdirSync(join(dataDir, 'media-cache'), { recursive: true });
        const mediaPath = join(dataDir, 'media-cache', `${mediaSha}.jpg`);
        writeFileSync(mediaPath, mediaBytes);
        await store.replaceChunks({
          item_id: itemA.item_id,
          expected_body_hash: itemA.body_hash!,
          chunks: [
            {
              id: 'chk_alpha_1',
              chunk_index: 0,
              start_char: 0,
              end_char: 10,
              text: 'photo text',
              text_hash: createHash('sha256').update('photo text').digest('hex'),
              media_sha256: mediaSha,
              index_version: 'chunker-1:test',
            },
          ],
        });

        await store.upsertItem({
          account_id: b1.id,
          source: 'beta',
          external_id: 'beta-1',
          media_kind: 'document',
          title: 'Beta Doc',
          body_text: 'keep me',
          authored_at: 1_700_000_000_000,
          saved_at: 1_700_000_000_000,
          extract_status: 'ready',
        });

        const del = await deleteSourceData({
          store,
          source: 'alpha',
          removeAccounts: true,
          credentialStore: creds,
        });
        expect(del.deleted_items).toBe(1);
        expect(del.deleted_accounts).toBe(1);
        expect(del.credentials_cleared).toBe(1);
        expect(del.media_owed).toBe(0);
        expect(existsSync(mediaPath)).toBe(false);
        expect(await creds.get(`${a1.id}.oauth.access_token`)).toBeNull();
        expect((await creds.get(`${b1.id}.oauth.access_token`))?.secret).toBe('tok-beta');
        expect((await store.listAccounts()).map((a) => a.source)).toEqual(['beta']);
      } finally {
        await store.close();
      }
    });
  });

  test('deleteAllData & uninstallOlympus require confirm, respect folder lock, skip symlinks & unrelated files', async () => {
    await withTempDir('olympus-lifecycle-delall-', async (root) => {
      const dataDir = join(root, 'data');
      const svcFile = join(root, 'olympus.service');
      const outsider = join(root, 'keep-outside.txt');
      mkdirSync(join(dataDir, 'tokens'), { recursive: true });
      writeFileSync(join(dataDir, 'olympus.db'), 'db-bytes');
      writeFileSync(join(dataDir, 'policy.json'), '{}');
      writeFileSync(join(dataDir, 'tokens', 'cli.token'), 'tok');
      writeFileSync(join(dataDir, 'stranger.txt'), 'leave-me');
      writeFileSync(outsider, 'never-delete-target');
      symlinkSync(outsider, join(dataDir, 'credentials.enc'));
      writeFileSync(svcFile, '[Unit]\nDescription=Test\n');

      // Refuses without confirm: true
      expect(() => deleteAllData({ dataDir, confirm: false })).toThrow('confirm');

      let stopped = false;
      const res = await uninstallOlympus({
        dataDir,
        deleteData: true,
        confirm: true,
        serviceFilePath: svcFile,
        stopService: async () => {
          stopped = true;
        },
      });
      expect(stopped).toBe(true);
      expect(res.service_file_removed).toBe(svcFile);
      expect(res.data_deleted).toBe(true);
      expect(existsSync(svcFile)).toBe(false);
      expect(existsSync(join(dataDir, 'olympus.db'))).toBe(false);
      expect(existsSync(join(dataDir, 'tokens'))).toBe(false);
      // Stranger files and symlink targets are untouched!
      expect(existsSync(join(dataDir, 'stranger.txt'))).toBe(true);
      expect(existsSync(outsider)).toBe(true);
    });
  });
});
