// Tests for shared ingest noise filtering, default_sync_mode, and real skip/names_only enforcement.

import assert from 'node:assert/strict';
import { test, withTempDir } from '../../../../testkit.ts';
import {
  classifyJunkFilePath,
  classifyJunkFilename,
  isJunkFilePath,
  resolveEffectiveSyncMode,
} from '../../src/connectors/ingest-filter.ts';
import { commitNormalizedBatch } from '../../src/connectors/ingest.ts';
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
