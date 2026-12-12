import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPrivateReadScope, DEFAULT_LIMITS, LEVEL_SECURE } from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  BACKUP_SECRET_PURGE_NOTICE,
  BackupError,
  createEncryptedBackup,
  inspectEncryptedBackup,
  restoreEncryptedBackup,
} from '../src/backup.ts';

const PASSPHRASE = 'correct-horse-battery-staple';

describe('@olympus/lifecycle encrypted backup & restore', () => {
  test('snapshots live DB, encrypts AES-256-GCM archive, rejects wrong passphrase/tamper, and restores cleanly', async () => {
    await withTempDir('olympus-lifecycle-bak-', async (root) => {
      const srcDir = join(root, 'src-data');
      const dstDir = join(root, 'dst-data');
      const bakPath = join(root, 'olympus.bak.enc');
      mkdirSync(srcDir, { recursive: true });

      const store = await openStore(srcDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        const acct = await store.upsertAccount({
          source: 'notes',
          part: 'default',
          external_account_id: 'owner',
          display_name: 'Owner Notes',
          status: 'active',
        });
        await store.upsertItem({
          account_id: acct.id,
          source: 'notes',
          external_id: 'n-1',
          media_kind: 'document',
          title: 'Backup Roundtrip Marker',
          body_text: 'Unique backup body text verified after restore.',
          authored_at: 1_700_000_000_000,
          saved_at: 1_700_000_000_000,
          extract_status: 'ready',
        });
        writeFileSync(
          join(srcDir, 'policy.json'),
          '{"version":1,"secure_send_mode":"ask_me_first"}\n',
        );
        writeFileSync(join(srcDir, 'credentials.enc'), 'fake-encrypted-creds');
        const mediaBytes = Buffer.from('jpeg-bytes-sample');
        const mediaSha = createHash('sha256').update(mediaBytes).digest('hex');
        mkdirSync(join(srcDir, 'media-cache'), { recursive: true });
        writeFileSync(join(srcDir, 'media-cache', `${mediaSha}.jpg`), mediaBytes);

        const created = await createEncryptedBackup({
          dataDir: srcDir,
          outputPath: bakPath,
          passphrase: PASSPHRASE,
          snapshotDb: (dest) => store.snapshotTo!(dest),
          includeMedia: true,
        });
        expect(created.secret_purge_notice).toBe(BACKUP_SECRET_PURGE_NOTICE);
        expect(created.manifest.entries.map((e) => e.rel_path)).toContain('olympus.db');
        expect(created.manifest.entries.map((e) => e.rel_path)).toContain('policy.json');
        expect(created.manifest.entries.map((e) => e.rel_path)).toContain('credentials.enc');
        expect(created.manifest.entries.map((e) => e.rel_path)).toContain(
          `media-cache/${mediaSha}.jpg`,
        );

        const rawArchive = readFileSync(bakPath);
        expect(rawArchive.includes(Buffer.from('Backup Roundtrip Marker'))).toBe(false);
        if (process.platform !== 'win32') {
          expect(statSync(bakPath).mode & 0o777).toBe(0o600);
        }

        // Wrong passphrase fails before touching disk.
        expect(() => inspectEncryptedBackup(bakPath, 'wrong-passphrase-123')).toThrow(
          'Wrong passphrase',
        );
        try {
          inspectEncryptedBackup(bakPath, 'wrong-passphrase-123');
        } catch (err) {
          expect((err as BackupError).code).toBe('backup_auth_failed');
        }

        // Single-byte tampering in ciphertext fails GCM authentication.
        const tamperedPath = join(root, 'tampered.bak.enc');
        const tampered = Buffer.from(rawArchive);
        tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
        writeFileSync(tamperedPath, tampered);
        expect(() => inspectEncryptedBackup(tamperedPath, PASSPHRASE)).toThrow('Wrong passphrase');

        // Restore into a clean target folder and verify DB contents.
        const restored = restoreEncryptedBackup({
          backupPath: bakPath,
          targetDataDir: dstDir,
          passphrase: PASSPHRASE,
        });
        expect(restored.restored_files).toContain('olympus.db');
        expect(restored.restored_files).toContain('policy.json');
        expect(existsSync(join(dstDir, 'media-cache', `${mediaSha}.jpg`))).toBe(true);

        // Refuses overwrite without force: true.
        expect(() =>
          restoreEncryptedBackup({
            backupPath: bakPath,
            targetDataDir: dstDir,
            passphrase: PASSPHRASE,
          }),
        ).toThrow('already has olympus.db');

        const reopened = await openStore(dstDir, {
          limits: DEFAULT_LIMITS,
          secretScreen: createSecretScreen(),
        });
        try {
          const scope = createPrivateReadScope('test-restore');
          const listed = await reopened.listItems(scope, { limit: 10 });
          expect(listed.items.length).toBe(1);
          expect(listed.items[0]?.title).toBe('Backup Roundtrip Marker');
          expect(listed.items[0]?.tier).toBe(LEVEL_SECURE);
        } finally {
          await reopened.close();
        }
      } finally {
        await store.close();
      }
    });
  });
});
