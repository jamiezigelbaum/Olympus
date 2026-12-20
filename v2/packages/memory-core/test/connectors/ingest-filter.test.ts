// Tests for shared ingest noise filtering, default_sync_mode, and real skip/names_only enforcement.

import assert from 'node:assert/strict';
import { test, withTempDir } from '../../../../testkit.ts';
import {
  classifyJunkFilePath,
  classifyJunkFilename,
  isJunkFilePath,
  resolveEffectiveSyncMode,
} from '../../src/connectors/ingest-filter.ts';
import { commitNormalizedBatch, createIngestHandler } from '../../src/connectors/ingest.ts';
import type { SurfaceTokenRecord } from '../../src/contracts/surface-client.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { createSecretScreen } from '../../src/secrets/index.ts';
import { openStore } from '../../src/store/index.ts';
import { createElevatedReadScope, LEVEL_SECURE } from '../../src/types.ts';

test('classifyJunkFilePath catches OS/lock/cache/package/Lightroom junk without false positives', () => {
  assert.equal(classifyJunkFilePath('/Work/.DS_Store'), 'os_junk');
  assert.equal(classifyJunkFilePath('/Work/._Report.pdf'), 'os_junk');
  assert.equal(classifyJunkFilePath('/Photos/Thumbs.db'), 'os_junk');
  assert.equal(classifyJunkFilePath('/Work/~$Budget.xlsx'), 'lock_file');
  assert.equal(classifyJunkFilePath('/Work/.~lock.notes.odt#'), 'lock_file');
  assert.equal(classifyJunkFilePath('/Lightroom/Catalog.lrcat-lock'), 'lock_file');
  assert.equal(
    classifyJunkFilePath('/Lightroom/Cat Previews.lrdata/1/2/abc.lrprev'),
    'preview_cache',
  );
  assert.equal(
    classifyJunkFilePath('/Lightroom/Cat Previews.lrdata', { isDirectory: true }),
    'preview_cache',
  );
  assert.equal(classifyJunkFilePath('/Code/app/node_modules/pkg/index.js'), 'package_dir');
  assert.equal(classifyJunkFilePath('/Code/app/.git/objects/ab/1234'), 'vcs_dir');
  assert.equal(classifyJunkFilePath('/Code/py/__pycache__/mod.cpython-312.pyc'), 'package_dir');
  assert.equal(classifyJunkFilePath('/Code/py/.venv/lib/site.py'), 'package_dir');
  assert.equal(classifyJunkFilePath('/Code/web/.next/cache/webpack/0.pack'), 'cache_dir');
  assert.equal(classifyJunkFilePath('/Downloads/archive.crdownload'), 'temp_file');
  assert.equal(classifyJunkFilename('.DS_Store'), 'os_junk');
  assert.equal(classifyJunkFilename('~$Draft.docx'), 'lock_file');

  // Legitimate user documents and folders must NOT be flagged.
  assert.equal(isJunkFilePath('/Work/Build/Q4-Plan.pdf'), false);
  assert.equal(isJunkFilePath('/Archive/Notes/meeting.md'), false);
  assert.equal(isJunkFilePath('/Projects/Design/logo.png'), false);
  assert.equal(isJunkFilePath('/Finance/2026-taxes.xlsx'), false);
  assert.equal(isJunkFilePath('/Code/app/src/index.ts'), false);
  assert.equal(isJunkFilePath('/Code/app/package.json'), false);

  assert.equal(resolveEffectiveSyncMode([null, undefined]), null);
  assert.equal(resolveEffectiveSyncMode(['full', 'names_only']), 'names_only');
  assert.equal(resolveEffectiveSyncMode(['full', 'names_only', 'skip']), 'skip');
  assert.equal(resolveEffectiveSyncMode(['full', null]), 'full');
});

test('commitNormalizedBatch enforces junk filtering, real skip mode (with child cascade), names_only, and default_sync_mode', () =>
  withTempDir('olympus-ingest-filter-', async (dataDir) => {
    const scope = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'test-ingest-filter',
      reason: 'verify-ingest-filter',
    });
    const store = await openStore(dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    const acct = await store.upsertAccount({
      source: 'test-drive',
      part: 'files',
      external_account_id: 'acct-filter',
      display_name: 'Test Drive',
    });

    // Pre-configure folder sync modes: /Skipped -> skip, /Archive -> names_only, /OverrideFull -> full.
    const skipFolder = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/Skipped',
      name: '/Skipped',
      path: '/Skipped',
      sync_mode: 'skip',
    });
    assert.equal(skipFolder.sync_mode, 'skip');
    await store.upsertFolder({
      account_id: acct.id,
      external_id: '/Archive',
      name: '/Archive',
      path: '/Archive',
      sync_mode: 'names_only',
    });
    await store.upsertFolder({
      account_id: acct.id,
      external_id: '/OverrideFull',
      name: '/OverrideFull',
      path: '/OverrideFull',
      sync_mode: 'full',
    });

    const now = Date.now();
    const res = await commitNormalizedBatch(
      {
        folders: [
          {
            external_id: '/Skipped/Nested',
            grouping_kind: 'folder',
            name: '/Skipped/Nested',
            path: '/Skipped/Nested',
            parent_external_id: '/Skipped',
          },
          {
            external_id: '/Archive/2025',
            grouping_kind: 'folder',
            name: '/Archive/2025',
            path: '/Archive/2025',
            parent_external_id: '/Archive',
          },
          {
            external_id: '/DefaultSkip',
            grouping_kind: 'folder',
            name: '/DefaultSkip',
            path: '/DefaultSkip',
            default_sync_mode: 'skip',
          },
          {
            external_id: '/OverrideFull',
            grouping_kind: 'folder',
            name: '/OverrideFull',
            path: '/OverrideFull',
            default_sync_mode: 'skip', // must NOT overwrite existing explicit 'full'
          },
          {
            external_id: '/Work',
            grouping_kind: 'folder',
            name: '/Work',
            path: '/Work',
          },
        ],
        items: [
          // Should be DROPPED: junk OS file in /Work
          {
            part: 'files',
            external_id: 'junk-ds',
            folder_external_ids: ['/Work'],
            media_kind: 'document',
            title: '.DS_Store',
            body_text: 'binary',
            saved_at: now,
            metadata: { path: '/Work/.DS_Store' },
          },
          // Should be DROPPED: Lightroom preview cache
          {
            part: 'files',
            external_id: 'junk-lr',
            folder_external_ids: ['/Work'],
            media_kind: 'document',
            title: 'abc.lrprev',
            saved_at: now,
            metadata: { path: '/Work/Cat Previews.lrdata/a/abc.lrprev' },
          },
          // Should be DROPPED: inherited skip folder + child item referencing it
          {
            part: 'files',
            external_id: 'skip-parent',
            folder_external_ids: ['/Skipped/Nested'],
            media_kind: 'email',
            message_kind: 'message',
            title: 'Skipped parent',
            body_text: 'ignored',
            saved_at: now,
          },
          {
            part: 'files',
            external_id: 'skip-child',
            parent_external_id: 'skip-parent',
            folder_external_ids: ['/Work'],
            media_kind: 'image',
            message_kind: 'message',
            title: 'child.png',
            saved_at: now,
          },
          // Should be DROPPED: default_sync_mode='skip' on newly created folder
          {
            part: 'files',
            external_id: 'default-skip-item',
            folder_external_ids: ['/DefaultSkip'],
            media_kind: 'document',
            title: 'spam.txt',
            body_text: 'spam',
            saved_at: now,
          },
          // Should be KEPT: owner explicit 'full' beats default_sync_mode='skip'
          {
            part: 'files',
            external_id: 'override-full-item',
            folder_external_ids: ['/OverrideFull'],
            media_kind: 'document',
            title: 'important.md',
            body_text: 'Owner wanted this folder synced in full.',
            saved_at: now,
            metadata: { path: '/OverrideFull/important.md' },
          },
          // Should be KEPT as names_only (body & original stripped, extract_error='names_only')
          {
            part: 'files',
            external_id: 'names-only-item',
            folder_external_ids: ['/Archive/2025'],
            media_kind: 'document',
            title: 'tax-2025.pdf',
            body_text: 'should be stripped',
            attachment_ref: {
              url: 'https://example.com/tax.pdf',
              mime_type: 'application/pdf',
              filename: 'tax-2025.pdf',
              size_bytes: 1024,
            },
            saved_at: now,
            metadata: { path: '/Archive/2025/tax-2025.pdf' },
          },
          // Should be KEPT: clean work file
          {
            part: 'files',
            external_id: 'clean-doc',
            folder_external_ids: ['/Work'],
            media_kind: 'document',
            title: 'roadmap.md',
            body_text: 'Clean roadmap text.',
            saved_at: now,
            metadata: { path: '/Work/roadmap.md' },
          },
        ],
      },
      {
        store,
        limits: DEFAULT_LIMITS,
        accountId: acct.id,
        source: acct.source,
        defaultPart: acct.part,
        mode: 'connector',
      },
    );

    assert.equal(res.validationFailed, false);
    assert.equal(res.rejected, 0);
    assert.equal(res.filtered, 5); // junk-ds, junk-lr, skip-parent, skip-child, default-skip-item
    assert.equal(res.created, 3); // override-full-item, names-only-item, clean-doc

    const listed = await store.listItems(scope, { filter: { account_id: acct.id }, limit: 20 });
    const titles = listed.items.map((it) => it.title).sort();
    assert.deepEqual(titles, ['important.md', 'roadmap.md', 'tax-2025.pdf']);

    const namesOnlyRow = listed.items.find((it) => it.title === 'tax-2025.pdf')!;
    assert.equal(namesOnlyRow.extract_status, 'skipped');
    assert.equal(namesOnlyRow.extract_error, 'names_only');
    assert.equal(namesOnlyRow.body_text, null);

    // Ingestion audit must be 100% balanced with 0 silent skips and 0 pending work_owed.
    const audit = await store.getIngestionAudit!(scope);
    assert.equal(audit.accounting_balanced, true);
    assert.equal(audit.silent_skip_count, 0);
    assert.equal(audit.pending_not_in_work_owed, 0);
    assert.equal(audit.work_owed_not_pending, 0);

    await store.close();
  }));

test('setFolderSyncMode and pruneFilteredItems dry-run and delete junk + skipped-folder items while preserving Secret and clean items', () =>
  withTempDir('olympus-prune-filtered-', async (dataDir) => {
    const scope = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'test-prune-filtered',
      reason: 'verify-prune-filtered',
    });
    const store = await openStore(dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    const acct = await store.upsertAccount({
      source: 'test-drive',
      part: 'files',
      external_account_id: 'acct-prune',
      display_name: 'Test Drive Prune',
    });

    const workFolder = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/Work',
      name: 'Work',
      path: '/Work',
    });
    const nmFolder = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/Work/node_modules/pkg',
      name: 'pkg',
      path: '/Work/node_modules/pkg',
      parent_folder_id: workFolder.id,
    });
    const promoParent = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/PhotosRaw',
      name: 'PhotosRaw',
      path: '/PhotosRaw',
    });
    const promoChild = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/PhotosRaw/2025',
      name: '2025',
      path: '/PhotosRaw/2025',
      parent_folder_id: promoParent.id,
    });

    // Seed items directly (simulating legacy pre-filter DB state).
    const clean = await store.upsertItem({
      account_id: acct.id,
      source: 'test-drive',
      part: 'files',
      external_id: 'clean-1',
      folder_ids: [workFolder.id],
      media_kind: 'document',
      title: 'budget.md',
      body_text: 'Annual budget',
      extract_status: 'ready',
    });
    await store.upsertItem({
      account_id: acct.id,
      source: 'test-drive',
      part: 'files',
      external_id: 'junk-ds-1',
      folder_ids: [workFolder.id],
      media_kind: 'document',
      title: '.DS_Store',
      extract_status: 'skipped',
      extract_error: 'no_file',
    });
    // Legacy v1-migrated item with empty metadata_json whose path comes from folder_path
    await store.upsertItem({
      account_id: acct.id,
      source: 'test-drive',
      part: 'files',
      external_id: 'junk-nm-1',
      folder_ids: [nmFolder.id],
      media_kind: 'document',
      title: 'index.js',
      body_text: 'module.exports = {}',
      extract_status: 'ready',
    });
    await store.upsertItem({
      account_id: acct.id,
      source: 'test-drive',
      part: 'files',
      external_id: 'raw-1',
      folder_ids: [promoChild.id],
      media_kind: 'image',
      title: 'IMG_0001.NEF',
      extract_status: 'skipped',
      extract_error: 'no_file',
    });
    // Secret item inside a skipped folder must NEVER be touched by pruneFilteredItems.
    const secretItem = await store.upsertItem({
      account_id: acct.id,
      source: 'test-drive',
      part: 'files',
      external_id: 'secret-raw',
      folder_ids: [promoChild.id],
      media_kind: 'document',
      title: 'seed-phrase.txt',
      body_text: `${'AKIA' + 'IOSFODNN7EXAMPLE'} secret aws key`,
      extract_status: 'ready',
    });
    assert.equal(secretItem.tier, 30);

    // Flip /PhotosRaw to 'skip' via findFolderByTarget + setFolderSyncMode
    const found = await store.findFolderByTarget!({ source: 'test-drive', folder: '/PhotosRaw' });
    assert.equal(found?.id, promoParent.id);
    const updated = await store.setFolderSyncMode!(found!.id, 'skip');
    assert.equal(updated?.sync_mode, 'skip');

    // Dry-run first: must report exact counts without deleting anything
    const dry = await store.pruneFilteredItems!({ source: 'test-drive', dry_run: true });
    assert.equal(dry.dry_run, true);
    assert.equal(dry.matched_skipped_folder_items, 1); // raw-1 (not secret-raw!)
    assert.equal(dry.matched_junk_items, 2); // junk-ds-1, junk-nm-1
    assert.equal(dry.deleted_items, 0);

    // Real prune: deletes the 3 matched items, keeps clean-1 untouched
    const real = await store.pruneFilteredItems!({ source: 'test-drive', dry_run: false });
    assert.equal(real.dry_run, false);
    assert.equal(real.deleted_items, 3);
    assert.equal(real.has_more, false);

    const remaining = await store.listItems(scope, { filter: { account_id: acct.id }, limit: 20 });
    assert.deepEqual(
      remaining.items.map((it) => it.id),
      [clean.item_id],
    );

    const audit = await store.getIngestionAudit!(scope);
    assert.equal(audit.accounting_balanced, true);
    assert.equal(audit.total_live_items, 1);
    assert.equal(audit.pending_not_in_work_owed, 0);
    assert.equal(audit.work_owed_not_pending, 0);

    // Flip back to inherit (null)
    const cleared = await store.setFolderSyncMode!(found!.id, null);
    assert.equal(cleared?.sync_mode, null);

    await store.close();
  }));

test('commitNormalizedBatch ingests items whose local spool attachment is already gone without poisoning sync', () =>
  withTempDir('olympus-missing-local-', async (dir) => {
    const store = await openStore(dir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    const scope = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'test-missing-local',
      reason: 'verify-missing-local',
    });
    const acct = await store.upsertAccount({
      source: 'test-chat',
      part: 'messages',
      external_account_id: 'chat-1',
      display_name: 'Test Chat',
    });

    const res = await commitNormalizedBatch(
      {
        items: [
          {
            part: 'messages',
            external_id: 'chat1:101',
            media_kind: 'image',
            message_kind: 'message',
            body_text: 'Caption survives even when superseded spool media is gone',
            authored_at: 1_700_000_000_000,
            saved_at: 1_700_000_000_000,
            status: 'live',
            attachment_ref: {
              local_path: 'spool/media/chat1/101.oldtag.jpg',
              mime_type: 'image/jpeg',
            },
          },
          {
            part: 'messages',
            external_id: 'chat1:102',
            media_kind: 'image',
            message_kind: 'message',
            body_text: null,
            authored_at: 1_700_000_001_000,
            saved_at: 1_700_000_001_000,
            status: 'live',
            attachment_ref: {
              local_path: 'spool/media/chat1/102.oldtag.jpg',
              mime_type: 'image/jpeg',
            },
          },
        ],
        done: true,
      },
      {
        store,
        limits: DEFAULT_LIMITS,
        accountId: acct.id,
        source: 'test-chat',
        defaultPart: 'messages',
        mode: 'connector',
        readScope: scope,
        dataDir: dir,
        localSpec: { helper: 'test-chat-reader', handover: 'spool' },
      },
    );

    assert.equal(res.validationFailed, false);
    assert.equal(res.accepted, 2);
    assert.equal(res.rejected, 0);

    const listed = await store.listItems(scope, { filter: { account_id: acct.id }, limit: 10 });
    const byExt = new Map(listed.items.map((it) => [it.external_id, it]));
    assert.equal(byExt.get('chat1:101')?.extract_status, 'ready');
    assert.equal(byExt.get('chat1:102')?.extract_status, 'skipped');
    assert.equal(byExt.get('chat1:102')?.extract_error, 'no_file');

    const audit = await store.getIngestionAudit!(scope);
    assert.equal(audit.accounting_balanced, true);
    assert.equal(audit.pending_not_in_work_owed, 0);
    assert.equal(audit.work_owed_not_pending, 0);
    await store.close();
  }));

test('createIngestHandler updates account last_success_at on accepted push batches and skips invalid/rejected ones', () =>
  withTempDir('olympus-push-health-', async (dir) => {
    const store = await openStore(dir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    const acct = await store.upsertAccount({
      source: 'test-push',
      part: 'messages',
      external_account_id: 'test-push:local',
      display_name: 'Test Push',
    });
    await store.updateAccountHealth(acct.id, {
      status: 'stale',
      consecutive_failures: 2,
      last_error: 'transient',
      last_success_at: 1_700_000_000_000,
    });

    let clock = 1_797_700_000_000;
    let onSuccessCalls = 0;
    const handler = createIngestHandler({
      store,
      limits: DEFAULT_LIMITS,
      nowMs: () => clock,
      onSuccess: () => {
        onSuccessCalls += 1;
      },
    });
    const fakeToken: SurfaceTokenRecord = {
      id: 'tok_ingest_1',
      surface: 'cli',
      label: 'Test Push Sync',
      is_secure_model_agent: false,
      may_vouch_owner_turn: false,
      approval_channels: [],
      created_at: 1_700_000_000_000,
      revoked_at: null,
    };

    // 1. Accepted push batch with items advances cursor and refreshes last_success_at.
    const r1 = await handler.ingest(
      { account_id: acct.id, source: 'test-push', part: 'messages' },
      {
        items: [
          {
            part: 'messages',
            external_id: 'msg:1',
            media_kind: 'text',
            message_kind: 'message',
            body_text: 'Hello from push sync',
            authored_at: 1_797_699_999_000,
            saved_at: 1_797_699_999_000,
            status: 'live',
          },
        ],
        cursor: { last_rowid: 101540 },
        done: true,
      },
      fakeToken,
    );
    assert.equal(r1.accepted, 1);
    assert.equal(r1.rejected, 0);
    assert.equal(onSuccessCalls, 1);
    let updated = await store.getAccount(acct.id);
    assert.equal(updated?.status, 'active');
    assert.equal(updated?.last_success_at, clock);
    assert.equal(updated?.last_attempt_at, clock);
    assert.equal(updated?.consecutive_failures, 0);
    assert.equal(updated?.last_error, null);
    assert.equal(updated?.cursor_json, JSON.stringify({ last_rowid: 101540 }));

    // 2. Roster-only push batch (0 items) also refreshes last_success_at.
    clock += 86_400_000;
    const r2 = await handler.ingest(
      { account_id: acct.id, source: 'test-push', part: 'messages' },
      {
        conversations: [
          {
            external_id: 'chat:1',
            kind: 'dm',
            title: 'Test Thread',
          },
        ],
        items: [],
        done: true,
      },
      fakeToken,
    );
    assert.equal(r2.rejected, 0);
    assert.equal(onSuccessCalls, 2);
    updated = await store.getAccount(acct.id);
    assert.equal(updated?.last_success_at, clock);

    // 3. Invalid batch and rejected-item batch do NOT advance last_success_at.
    const prevSuccess = clock;
    clock += 60_000;
    const rInvalid = await handler.ingest(
      { account_id: acct.id, source: 'test-push', part: 'messages' },
      { items: 'not-an-array' },
      fakeToken,
    );
    assert.ok(rInvalid.rejected > 0);
    assert.equal(onSuccessCalls, 2);
    assert.equal((await store.getAccount(acct.id))?.last_success_at, prevSuccess);

    clock += 60_000;
    const rRejected = await handler.ingest(
      { account_id: acct.id, source: 'test-push', part: 'messages' },
      {
        items: [
          {
            part: 'messages',
            external_id: 'msg:orphan',
            parent_external_id: 'msg:does-not-exist',
            media_kind: 'text',
            message_kind: 'message',
            body_text: 'Orphan child',
            authored_at: clock,
            saved_at: clock,
            status: 'live',
          },
        ],
        done: true,
      },
      fakeToken,
    );
    assert.equal(rRejected.rejected, 1);
    assert.equal(onSuccessCalls, 2);
    assert.equal((await store.getAccount(acct.id))?.last_success_at, prevSuccess);

    // 4. Paused account keeps paused status while recording last_success_at.
    await store.updateAccountHealth(acct.id, { status: 'paused' });
    clock += 60_000;
    const rPaused = await handler.ingest(
      { account_id: acct.id, source: 'test-push', part: 'messages' },
      { items: [], done: true },
      fakeToken,
    );
    assert.equal(rPaused.rejected, 0);
    updated = await store.getAccount(acct.id);
    assert.equal(updated?.status, 'paused');
    assert.equal(updated?.last_success_at, clock);

    await store.close();
  }));
