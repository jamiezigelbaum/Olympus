// Direct SQLite store tests for legacy silent-skip healing, work_owed drift repair,
// versioned upgrade re-queuing, and `getIngestionAudit` completeness invariants.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, withTempDir } from '../../../../testkit.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { createSecretScreen } from '../../src/secrets/index.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { createElevatedReadScope, LEVEL_SECURE } from '../../src/types.ts';

test('reconcileIngestion heals legacy silent skips, names_only subtrees, parked failures, and work_owed drift', () =>
  withTempDir('olympus-ing-reconcile-', async (dataDir) => {
    const scope = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'test-reconcile',
      reason: 'verify-ingestion-reconcile',
    });
    const store = await openStore(dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    const acct = await store.upsertAccount({
      source: 'test-src',
      part: 'files',
      external_account_id: 'acct-1',
      display_name: 'Test Account',
    });
    const archiveParent = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/Archive',
      name: 'Archive',
      path: '/Archive',
      sync_mode: 'names_only',
    });
    const archiveChild = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/Archive/2025',
      name: '2025',
      path: '/Archive/2025',
      parent_folder_id: archiveParent.id,
    });
    const fullFolder = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/Work',
      name: 'Work',
      path: '/Work',
      sync_mode: 'full',
    });

    const mkItem = async (
      extId: string,
      opts: {
        mediaKind: 'image' | 'audio' | 'video' | 'document';
        folderId: string;
        mime?: string;
        metadata?: Record<string, unknown>;
      },
    ) =>
      (
        await store.upsertItem({
          account_id: acct.id,
          source: acct.source,
          part: acct.part,
          external_id: extId,
          media_kind: opts.mediaKind,
          title: `${extId}.bin`,
          folder_ids: [opts.folderId],
          extract_status: 'pending',
          ...(opts.metadata ? { metadata_json: JSON.stringify(opts.metadata) } : {}),
          ...(opts.mime
            ? { original: { kind: 'local', mime_type: opts.mime, size_bytes: 1024 } }
            : {}),
        })
      ).item_id;

    const idNamesOnlyWithOrig = await mkItem('no-orig-img', {
      mediaKind: 'image',
      folderId: archiveChild.id,
      mime: 'image/jpeg',
    });
    const idNamesOnlyNoOrig = await mkItem('no-plain', {
      mediaKind: 'document',
      folderId: archiveChild.id,
    });
    const idFullSilentWithOrig = await mkItem('full-silent-img', {
      mediaKind: 'image',
      folderId: fullFolder.id,
      mime: 'image/png',
    });
    const idFullSilentVideoOrig = await mkItem('full-silent-vid', {
      mediaKind: 'video',
      folderId: fullFolder.id,
      mime: 'video/mp4',
    });
    const idFullSilentNoOrigV1 = await mkItem('full-silent-v1', {
      mediaKind: 'document',
      folderId: fullFolder.id,
    });
    const idFullSilentTooLarge = await mkItem('full-silent-big', {
      mediaKind: 'document',
      folderId: fullFolder.id,
      metadata: { too_large: true, size_bytes: 999_999_999 },
    });
    const idParkedUnsupported = await mkItem('parked-svg', {
      mediaKind: 'image',
      folderId: fullFolder.id,
      mime: 'image/svg+xml',
    });
    const idPendingDrift = await mkItem('pending-drift', {
      mediaKind: 'document',
      folderId: fullFolder.id,
      mime: 'text/plain',
    });
    const idUnsupportedUpgrade = await mkItem('unsup-upgrade', {
      mediaKind: 'document',
      folderId: fullFolder.id,
      mime: 'application/x-new-format',
    });
    await store.recordExtractResult({
      item_id: idUnsupportedUpgrade,
      extract_status: 'skipped',
      extract_error: 'unsupported',
    });
    await store.close();

    // Mutate raw SQLite directly to simulate pre-0008 legacy silent skips & queue drift.
    const rawDb = await openDatabase(join(dataDir, 'olympus.db'), { limits: DEFAULT_LIMITS });
    const setSilentSkip = rawDb.prepare(
      "UPDATE items SET extract_status = 'skipped', extract_error = NULL WHERE id = ?",
    );
    for (const id of [
      idNamesOnlyWithOrig,
      idNamesOnlyNoOrig,
      idFullSilentWithOrig,
      idFullSilentVideoOrig,
      idFullSilentNoOrigV1,
      idFullSilentTooLarge,
    ]) {
      setSilentSkip.run(id);
    }
    rawDb
      .prepare(
        "INSERT INTO work_failures(item_id, stage, attempts, next_attempt_at, last_error, parked) VALUES (?, 'extract', 5, 1000, 'provider_error', 1)",
      )
      .run(idParkedUnsupported);
    rawDb
      .prepare("DELETE FROM work_owed WHERE stage = 'extract' AND item_id = ?")
      .run(idPendingDrift);
    rawDb.close();

    const reopened = await openStore(dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    const before = await reopened.getIngestionAudit!(scope);
    assert.equal(before.silent_skip_count, 6);
    assert.equal(before.skipped_with_original_unexplained_count, 2);
    assert.equal(before.pending_not_in_work_owed, 1);
    assert.equal(before.parked_failure_count, 1);

    const supported = new Set(['image/jpeg', 'image/png', 'text/plain']);
    const rec1 = await reopened.reconcileIngestion!({
      extractor_version: 'extract-v2:v1',
      now_ms: Date.now(),
      sandbox_available: true,
      transcribe_available: true,
      see_available: true,
      supports: (mime) => supported.has(mime),
    });
    assert.equal(rec1.silent_skips_labeled_names_only, 2);
    assert.equal(rec1.silent_skips_requeued, 1); // idFullSilentWithOrig
    assert.equal(rec1.silent_skips_labeled_typed, 3); // video->unsupported, v1->migrated_unextracted, big->too_large
    assert.equal(rec1.parked_skipped_unsupported, 1); // idParkedUnsupported
    assert.equal(rec1.work_owed_repaired, 1); // idPendingDrift

    assert.equal((await reopened.getItem(scope, idNamesOnlyWithOrig))?.extract_error, 'names_only');
    assert.equal((await reopened.getItem(scope, idNamesOnlyNoOrig))?.extract_error, 'names_only');
    assert.equal((await reopened.getItem(scope, idFullSilentWithOrig))?.extract_status, 'pending');
    assert.equal(
      (await reopened.getItem(scope, idFullSilentVideoOrig))?.extract_error,
      'unsupported',
    );
    assert.equal(
      (await reopened.getItem(scope, idFullSilentNoOrigV1))?.extract_error,
      'migrated_unextracted',
    );
    assert.equal((await reopened.getItem(scope, idFullSilentTooLarge))?.extract_error, 'too_large');
    assert.equal(
      (await reopened.getItem(scope, idParkedUnsupported))?.extract_error,
      'unsupported',
    );
    assert.equal((await reopened.getItem(scope, idUnsupportedUpgrade))?.extract_status, 'skipped');

    const after = await reopened.getIngestionAudit!(scope);
    assert.equal(after.accounting_balanced, true);
    assert.equal(after.silent_skip_count, 0);
    assert.equal(after.skipped_with_original_unexplained_count, 0);
    assert.equal(after.pending_not_in_work_owed, 0);
    assert.equal(after.work_owed_not_pending, 0);
    assert.equal(after.parked_failure_count, 0);

    // Upgrade extractor_version with support for `application/x-new-format` -> auto-requeues!
    supported.add('application/x-new-format');
    const rec2 = await reopened.reconcileIngestion!({
      extractor_version: 'extract-v2:v2',
      now_ms: Date.now(),
      sandbox_available: true,
      transcribe_available: true,
      see_available: true,
      supports: (mime) => supported.has(mime),
    });
    assert.equal(rec2.version_changed, true);
    assert.equal(rec2.version_upgrade_requeued, 1);
    assert.equal((await reopened.getItem(scope, idUnsupportedUpgrade))?.extract_status, 'pending');

    await reopened.close();
  }));
