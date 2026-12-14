// End-to-end test for the Option A drill-down folder picker in @olympus/dashboard.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Connector,
  CredentialMetadata,
  CredentialStore,
  ModelRouter,
  SourceDescriptor,
} from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import { startComposedEngine } from '../src/engine/main.ts';

const TEST_DRIVE_SOURCE = 'fixture-drive';

function makeDriveFixtureConnector(): Connector {
  const now = Date.now();
  const descriptor: SourceDescriptor = {
    sourceId: TEST_DRIVE_SOURCE,
    displayName: 'Fixture Drive',
    logoSvg: '<svg></svg>',
    auth: { kind: 'custom_session', label: 'Fixture Drive' },
    capabilities: {
      folders: true,
      conversations: false,
      labels: false,
      senders: false,
      media: false,
      children: false,
    },
    ruleGroupings: ['account', 'folder'],
    parts: [
      {
        partId: 'files',
        displayName: 'Files',
        recordKind: 'text',
        freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  };

  return {
    descriptor,
    session: {
      async begin() {
        return { kind: 'code', data: 'DRIVE-1234', prompt: 'Enter code', sessionId: 'drive-h1' };
      },
      async complete() {
        return { status: 'ok', external_account_id: 'drive-acct-1', display_name: 'Primary Drive' };
      },
      async validate() {
        return { status: 'ok', external_account_id: 'drive-acct-1', display_name: 'Primary Drive' };
      },
      async revoke() {},
    },
    async sync(ctx) {
      await ctx.emit({
        folders: [
          {
            external_id: '/',
            grouping_kind: 'folder',
            name: '/',
            path: '/',
          },
          {
            external_id: '/1 Projects',
            grouping_kind: 'folder',
            name: '/1 Projects',
            path: '/1 Projects',
          },
          {
            external_id: '/1 Projects/Alpha',
            grouping_kind: 'folder',
            name: '/1 Projects/Alpha',
            path: '/1 Projects/Alpha',
          },
          {
            external_id: '/1 Projects/Alpha/Raw',
            grouping_kind: 'folder',
            name: '/1 Projects/Alpha/Raw',
            path: '/1 Projects/Alpha/Raw',
            default_sync_mode: 'skip',
          },
          {
            external_id: '/2 Archive',
            grouping_kind: 'folder',
            name: '/2 Archive',
            path: '/2 Archive',
            default_sync_mode: 'names_only',
          },
        ],
        items: [
          {
            external_id: 'file-1',
            part: 'files',
            media_kind: 'document',
            status: 'live',
            title: 'Alpha Overview.md',
            body_text: 'Project alpha roadmap notes.',
            authored_at: now - 30_000,
            saved_at: now - 30_000,
            folder_external_ids: ['/1 Projects/Alpha'],
          },
          {
            external_id: 'file-2',
            part: 'files',
            media_kind: 'document',
            status: 'live',
            title: 'Archive Ledger.pdf',
            body_text: 'Archived ledger.',
            authored_at: now - 20_000,
            saved_at: now - 20_000,
            folder_external_ids: ['/2 Archive'],
          },
        ],
        cursor: { done: true },
        done: true,
      });
      return { outcome: 'ok', items_emitted: 2 };
    },
  };
}

function makeMemoryCredentials(): CredentialStore {
  const map = new Map<string, { secret: string; metadata?: CredentialMetadata }>();
  return {
    async get(key) {
      const hit = map.get(key);
      return hit ? { key, secret: hit.secret, updated_at: 0, metadata: hit.metadata } : null;
    },
    async set(key, secret, metadata) {
      map.set(key, { secret, metadata });
    },
    async delete(key) {
      return map.delete(key);
    },
    async listKeys(prefix) {
      return [...map.keys()].filter((k) => (!prefix ? true : k.startsWith(prefix))).sort();
    },
    async withRefreshLock(_accountId, fn) {
      return fn();
    },
  };
}

function makeStubModels(): ModelRouter {
  return {
    getActiveModel: () => null,
    listJobAssignments: () => [],
    async run() {
      throw new Error('stub');
    },
  };
}

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  const all =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : [res.headers.get('set-cookie') ?? ''];
  for (const c of all) {
    const m = /^olympus_session=([^;]+)/.exec(c);
    if (m?.[1]) return `olympus_session=${m[1]}`;
  }
  return '';
}

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('Option A drill-down folder picker', () => {
  test('renders root level, Mixed badge, Exceptions jump list, drill-down breadcrumbs, This folder bar, and hides Privacy select when Skip is active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'olympus-folder-picker-e2e-'));
    const port = await reservePort();
    const engine = await startComposedEngine({
      dataDir: dir,
      host: '127.0.0.1',
      port,
      connectors: [makeDriveFixtureConnector()],
      credentials: () => makeMemoryCredentials(),
      createModels: () => makeStubModels(),
      installSignalHandlers: false,
    });

    try {
      const base = engine.url;
      const setupRes = await fetch(`${base}/dashboard/api/unlock/verify-phrase`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Olympus-Dashboard': '1' },
        body: JSON.stringify({ purpose: 'setup', phrase: 'folder-picker-test-phrase' }),
      });
      expect(setupRes.status).toBe(200);
      const cookie = extractSessionCookie(setupRes);
      const apiHeaders = {
        'Content-Type': 'application/json',
        'X-Olympus-Dashboard': '1',
        Cookie: cookie,
      };

      // Connect and sync fixture drive
      await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          operation: { action: 'setup', op: 'connect_source', source: TEST_DRIVE_SOURCE },
        }),
      });
      await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          operation: { action: 'setup', op: 'connect_source', source: TEST_DRIVE_SOURCE },
        }),
      });
      const stJson = (await (
        await fetch(`${base}/dashboard/api/manage`, {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({ operation: { action: 'status' } }),
        })
      ).json()) as { data?: { sources?: Array<{ account_id: string; source: string }> } };
      const accountId = stJson.data!.sources!.find(
        (s) => s.source === TEST_DRIVE_SOURCE,
      )!.account_id;

      await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          operation: { action: 'setup', op: 'sync_now', account_id: accountId },
        }),
      });

      // 1. Root folder picker shows top-level folders ONLY (no flat '/1 Projects/Alpha' row),
      //    Mixed badge on '1 Projects', segmented pills, quiet Privacy select, and Exceptions (2)
      const rootRes = await fetch(
        `${base}/sources/${encodeURIComponent(accountId)}/picker?view=folders`,
        { headers: { Cookie: cookie } },
      );
      expect(rootRes.status).toBe(200);
      const rootHtml = await rootRes.text();
      expect(rootHtml).toContain('data-folder-tree');
      expect(rootHtml).toContain('>1 Projects</a>');
      expect(rootHtml).toContain('>2 Archive</span>');
      expect(rootHtml).not.toContain('data-folder-name="Alpha"');
      expect(rootHtml).toContain('ftag-mixed');
      expect(rootHtml).toContain('Exceptions (2)');
      expect(rootHtml).toContain('/1 Projects/Alpha/Raw');
      expect(rootHtml).toContain('data-ftree-savebar');

      // Extract folder ID for '1 Projects' from list_folder_tree API
      const treeApiRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          operation: { action: 'setup', op: 'list_folder_tree', account_id: accountId },
        }),
      });
      expect(treeApiRes.status).toBe(200);
      const treeApiJson = (await treeApiRes.json()) as {
        detail?: { tree?: { folders: Array<{ folder_id: string; name: string }> } };
      };
      const projectsId = treeApiJson.detail!.tree!.folders.find(
        (f) => f.name === '1 Projects',
      )!.folder_id;

      // 2. Drill into '1 Projects' -> shows breadcrumbs, Back button, "This folder" bar, and 'Alpha'
      const lvl1Res = await fetch(
        `${base}/sources/${encodeURIComponent(accountId)}/picker?view=folders&parent=${encodeURIComponent(projectsId)}`,
        { headers: { Cookie: cookie } },
      );
      expect(lvl1Res.status).toBe(200);
      const lvl1Html = await lvl1Res.text();
      expect(lvl1Html).toContain('ftree-crumbs');
      expect(lvl1Html).toContain('This folder');
      expect(lvl1Html).toContain('>Alpha</a>');

      // 3. Drill into 'Alpha' -> child 'Raw' is 'skip', so its Privacy select has the hidden attribute
      const alphaTreeRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          operation: {
            action: 'setup',
            op: 'list_folder_tree',
            account_id: accountId,
            parent_folder_id: projectsId,
          },
        }),
      });
      const alphaTreeJson = (await alphaTreeRes.json()) as {
        detail?: { tree?: { folders: Array<{ folder_id: string; name: string }> } };
      };
      const alphaId = alphaTreeJson.detail!.tree!.folders.find(
        (f) => f.name === 'Alpha',
      )!.folder_id;

      const lvl2Res = await fetch(
        `${base}/sources/${encodeURIComponent(accountId)}/picker?view=folders&parent=${encodeURIComponent(alphaId)}`,
        { headers: { Cookie: cookie } },
      );
      expect(lvl2Res.status).toBe(200);
      const lvl2Html = await lvl2Res.text();
      expect(lvl2Html).toContain('ftree-cur">Alpha</span>');
      expect(lvl2Html).toContain('data-folder-name="Raw"');
      expect(lvl2Html).toContain('aria-label="Privacy for Raw" hidden>');
    } finally {
      await engine.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
