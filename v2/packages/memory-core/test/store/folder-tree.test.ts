// Tests for hierarchical folder tree reader (Option A drill-down picker) and descendant sync_mode cascade.

import assert from 'node:assert/strict';
import { test, withTempDir } from '../../../../testkit.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { createSecretScreen } from '../../src/secrets/index.ts';
import { openStore } from '../../src/store/index.ts';
import { createElevatedReadScope, LEVEL_SECURE } from '../../src/types.ts';

test('getFolderTreeLevel builds path-aware hierarchy for v1-migrated folders, computes Mixed/counts/Exceptions, and cascades sync_mode', () =>
  withTempDir('olympus-folder-tree-', async (dataDir) => {
    const scope = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'test-folder-tree',
      reason: 'verify-folder-tree',
    });
    const store = await openStore(dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    const acct = await store.upsertAccount({
      source: 'test-cloud-drive',
      part: 'files',
      external_account_id: 'acct-tree',
      display_name: 'Cloud Drive',
    });

    // Simulate v1-migrated Dropbox rows: synthetic '/' root, parent_folder_id = null on deep paths,
    // and redundant 'full' stamped on descendants.
    await store.upsertFolder({
      account_id: acct.id,
      external_id: '/',
      name: '/',
      path: '/',
      sync_mode: 'full',
    });
    const projects = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/1 Projects',
      name: '/1 Projects',
      path: '/1 Projects',
      sync_mode: 'full',
    });
    const alpha = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/1 Projects/Alpha',
      name: '/1 Projects/Alpha',
      path: '/1 Projects/Alpha',
      sync_mode: 'full', // redundant copy of parent
    });
    const alphaPrivate = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/1 Projects/Alpha/Raw',
      name: '/1 Projects/Alpha/Raw',
      path: '/1 Projects/Alpha/Raw',
      sync_mode: 'skip', // genuine exception!
    });
    const archive = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/2 Archive',
      name: '/2 Archive',
      path: '/2 Archive',
      sync_mode: 'names_only',
    });
    const archiveOld = await store.upsertFolder({
      account_id: acct.id,
      external_id: '/2 Archive/2020',
      name: '/2 Archive/2020',
      path: '/2 Archive/2020',
      sync_mode: 'names_only', // redundant copy of parent
    });

    const now = Date.now();
    // Seed live items (including one Secret item detected by secretScreen that must NOT be counted!)
    await store.upsertItem({
      account_id: acct.id,
      source: acct.source,
      external_id: 'doc-1',
      media_kind: 'document',
      title: 'Alpha Plan',
      body_text: 'Project plan',
      authored_at: now,
      saved_at: now,
      folder_ids: [alpha.id],
    });
    await store.upsertItem({
      account_id: acct.id,
      source: acct.source,
      external_id: 'doc-2',
      media_kind: 'document',
      title: 'Raw Clip',
      body_text: 'Clip metadata',
      authored_at: now,
      saved_at: now,
      folder_ids: [alphaPrivate.id],
    });
    await store.upsertItem({
      account_id: acct.id,
      source: acct.source,
      external_id: 'doc-secret',
      media_kind: 'document',
      title: 'Secret Key',
      body_text: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----',
      authored_at: now,
      saved_at: now,
      folder_ids: [alpha.id],
    });
    await store.upsertItem({
      account_id: acct.id,
      source: acct.source,
      external_id: 'doc-old',
      media_kind: 'document',
      title: 'Old Receipt',
      body_text: 'Receipt',
      authored_at: now,
      saved_at: now,
      folder_ids: [archiveOld.id],
    });

    // 1. Root level: excludes bare '/', shows only 2 top-level folders, rolls up non-Secret subtree counts.
    const root = await store.getFolderTreeLevel!(scope, { account_id: acct.id });
    assert.equal(root.hierarchical, true);
    assert.equal(root.current_folder, null);
    assert.deepEqual(root.breadcrumbs, []);
    assert.equal(root.total_children, 2);
    assert.deepEqual(
      root.folders.map((f) => f.name),
      ['1 Projects', '2 Archive'],
    );

    const rootProjects = root.folders[0]!;
    assert.equal(rootProjects.has_children, true);
    assert.equal(rootProjects.subtree_item_count, 2); // excludes Secret item!
    assert.equal(rootProjects.has_mixed_descendants, true); // descendant /Raw is 'skip'
    assert.equal(rootProjects.effective_sync_mode, 'full');

    const rootArchive = root.folders[1]!;
    assert.equal(rootArchive.has_children, true);
    assert.equal(rootArchive.subtree_item_count, 1);
    assert.equal(rootArchive.has_mixed_descendants, false);
    assert.equal(rootArchive.sync_mode, 'names_only');

    // Root exceptions: only genuine overrides (/1 Projects/Alpha/Raw -> skip and /2 Archive -> names_only),
    // NOT redundant v1 copies (/1 Projects/Alpha or /2 Archive/2020) or default 'full' roots.
    assert.deepEqual(
      root.exceptions.map((e) => [e.path, e.sync_mode]),
      [
        ['/1 Projects/Alpha/Raw', 'skip'],
        ['/2 Archive', 'names_only'],
      ],
    );

    // 2. Drill into /1 Projects -> shows breadcrumbs + Alpha (whose redundant 'full' collapses to inherited null)
    const lvl1 = await store.getFolderTreeLevel!(scope, {
      account_id: acct.id,
      parent_folder_id: projects.id,
    });
    assert.equal(lvl1.current_folder?.folder_id, projects.id);
    assert.deepEqual(
      lvl1.breadcrumbs.map((b) => b.name),
      ['1 Projects'],
    );
    assert.equal(lvl1.folders.length, 1);
    assert.equal(lvl1.folders[0]!.name, 'Alpha');
    assert.equal(lvl1.folders[0]!.sync_mode, null); // redundant 'full' collapsed to inherited!
    assert.equal(lvl1.folders[0]!.inherited_sync_mode, 'full');
    assert.equal(lvl1.folders[0]!.inherited_from_name, '1 Projects');
    assert.equal(lvl1.folders[0]!.has_mixed_descendants, true);
    assert.deepEqual(lvl1.exceptions, []);

    // 3. Drill into /1 Projects/Alpha -> breadcrumbs = ['1 Projects', 'Alpha'], child = 'Raw'
    const lvl2 = await store.getFolderTreeLevel!(scope, {
      account_id: acct.id,
      parent_folder_id: alpha.id,
    });
    assert.deepEqual(
      lvl2.breadcrumbs.map((b) => b.name),
      ['1 Projects', 'Alpha'],
    );
    assert.equal(lvl2.folders.length, 1);
    assert.equal(lvl2.folders[0]!.name, 'Raw');
    assert.equal(lvl2.folders[0]!.has_children, false);
    assert.equal(lvl2.folders[0]!.sync_mode, 'skip');

    // 4. Cascade test: setting /1 Projects to 'names_only' clears redundant 'full' on /Alpha
    //    so Alpha inherits 'names_only', while preserving stricter 'skip' on /Alpha/Raw!
    await store.setFolderSyncMode!(projects.id, 'names_only');
    const afterCascade = await store.getFolderTreeLevel!(scope, {
      account_id: acct.id,
      parent_folder_id: projects.id,
    });
    assert.equal(afterCascade.current_folder?.sync_mode, 'names_only');
    assert.equal(afterCascade.folders[0]!.sync_mode, null);
    assert.equal(afterCascade.folders[0]!.effective_sync_mode, 'names_only');
    assert.equal(afterCascade.folders[0]!.has_mixed_descendants, true); // /Raw is still 'skip'

    // Setting /1 Projects to 'skip' clears ALL less-strict descendants including /Raw (redundant with skip)
    await store.setFolderSyncMode!(projects.id, 'skip');
    const afterSkip = await store.getFolderTreeLevel!(scope, {
      account_id: acct.id,
      parent_folder_id: projects.id,
    });
    assert.equal(afterSkip.current_folder?.sync_mode, 'skip');
    assert.equal(afterSkip.folders[0]!.effective_sync_mode, 'skip');
    assert.equal(afterSkip.folders[0]!.has_mixed_descendants, false);
  }));

test('getFolderTreeLevel handles flat label sources cleanly as non-hierarchical', () =>
  withTempDir('olympus-folder-flat-', async (dataDir) => {
    const scope = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'test-folder-flat',
      reason: 'verify-flat-labels',
    });
    const store = await openStore(dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createSecretScreen(),
    });
    const acct = await store.upsertAccount({
      source: 'test-mail',
      part: 'mail',
      external_account_id: 'acct-mail',
      display_name: 'Work Mail',
    });
    const inbox = await store.upsertFolder({
      account_id: acct.id,
      grouping_kind: 'label',
      external_id: 'INBOX',
      name: 'INBOX',
    });
    await store.upsertFolder({
      account_id: acct.id,
      grouping_kind: 'label',
      external_id: 'SPAM',
      name: 'SPAM',
      sync_mode: 'skip',
    });
    await store.upsertItem({
      account_id: acct.id,
      source: acct.source,
      external_id: 'msg-1',
      media_kind: 'email',
      title: 'Hello',
      body_text: 'World',
      authored_at: Date.now(),
      saved_at: Date.now(),
      folder_ids: [inbox.id],
    });

    const tree = await store.getFolderTreeLevel!(scope, { account_id: acct.id });
    assert.equal(tree.hierarchical, false);
    assert.deepEqual(
      tree.folders.map((f) => [f.name, f.direct_item_count, f.has_children, f.sync_mode]),
      [
        ['INBOX', 1, false, null],
        ['SPAM', 0, false, 'skip'],
      ],
    );
    assert.deepEqual(
      tree.exceptions.map((e) => [e.name, e.sync_mode]),
      [['SPAM', 'skip']],
    );
  }));
