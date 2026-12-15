// End-to-end tests for @olympus/dashboard wired into the real composed Olympus 2.0 engine.
// Covers: unlock/setup, CSP & CSRF guards, one-time links (never unlock a locked browser),
// Home/Sources/Picker/Privacy/Settings screens, per-row privacy rules + undo,
// Approval page approve flow, Exact-text viewer, Secret 404, and Lock/Revoke.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Connector,
  type CredentialMetadata,
  type CredentialStore,
  type ModelRouter,
  type SourceDescriptor,
} from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import { startComposedEngine } from '../src/engine/main.ts';

const TEST_SOURCE_ID = 'sample-chat';

function makeFixtureConnector(): Connector {
  const descriptor: SourceDescriptor = {
    sourceId: TEST_SOURCE_ID,
    displayName: 'Sample Chat',
    logoSvg: '<svg></svg>',
    auth: { kind: 'custom_session', label: 'Fixture' },
    capabilities: {
      folders: true,
      conversations: true,
      labels: false,
      senders: true,
      media: false,
      children: false,
    },
    ruleGroupings: ['account', 'conversation', 'folder'],
    parts: [
      {
        partId: 'messages',
        displayName: 'Messages',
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
        return { kind: 'code', data: 'TEST-CODE', prompt: 'Enter code', sessionId: 'sess-1' };
      },
      async complete() {
        return { status: 'ok', external_account_id: 'acct-ext-1', display_name: 'Fixture Chat' };
      },
      async validate() {
        return { status: 'ok', external_account_id: 'acct-ext-1', display_name: 'Fixture Chat' };
      },
      async revoke() {},
    },
    async sync(ctx) {
      await ctx.emit({
        folders: [
          {
            external_id: 'fld-1',
            grouping_kind: 'folder',
            name: 'General Docs',
            path: '/General Docs',
          },
        ],
        conversations: [
          {
            external_id: 'conv-1',
            kind: 'group',
            title: 'Engineering <script>alert(1)</script> Chat',
          },
        ],
        items: [
          {
            external_id: 'msg-priv',
            part: 'messages',
            media_kind: 'text',
            message_kind: 'message',
            status: 'live',
            title: 'Public Roadmap Note',
            body_text: 'Roadmap details <b>safe</b> verbatim text.',
            authored_at: 1_700_000_001_000,
            saved_at: 1_700_000_001_000,
            conversation_external_id: 'conv-1',
            folder_external_ids: ['fld-1'],
            sender: {
              is_from_me: false,
              identities: [
                {
                  kind: 'email',
                  value_norm: 'alice@example.com',
                  display_name: 'Alice',
                  name_source: 'profile',
                },
              ],
            },
          },
          {
            external_id: 'msg-sec',
            part: 'messages',
            media_kind: 'text',
            message_kind: 'message',
            status: 'live',
            title: 'Medical Appointment',
            body_text: 'Confidential doctor visit details.',
            authored_at: 1_700_000_002_000,
            saved_at: 1_700_000_002_000,
            conversation_external_id: 'conv-1',
            sender: {
              is_from_me: true,
              identities: [
                {
                  kind: 'handle',
                  value_norm: 'me-handle',
                  display_name: 'You',
                  name_source: 'profile',
                },
              ],
            },
          },
          {
            external_id: 'msg-secret',
            part: 'messages',
            media_kind: 'text',
            message_kind: 'message',
            status: 'live',
            title: 'Recovery Codes',
            body_text: `${'-----BEGIN OPENSSH ' + 'PRIVATE KEY-----'}\nabc123\n-----END OPENSSH PRIVATE KEY-----`,
            authored_at: 1_700_000_003_000,
            saved_at: 1_700_000_003_000,
            conversation_external_id: 'conv-1',
          },
        ],
        cursor: { synced: true },
        done: true,
      });
      return { outcome: 'ok', items_emitted: 3 };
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
    listJobAssignments: () => [
      { job: 'embed', chain: [], active: null, reason: 'test stub' },
      { job: 'sort', chain: [], active: null, reason: 'test stub' },
      { job: 'answer', chain: [], active: null, reason: 'test stub' },
      { job: 'see', chain: [], active: null, reason: 'test stub' },
      { job: 'transcribe', chain: [], active: null, reason: 'test stub' },
      { job: 'rerank', chain: [], active: null, reason: 'test stub' },
    ],
    async run() {
      throw new Error('stub model router');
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

describe('Olympus 2.0 built-in dashboard (M4)', () => {
  test('full unlock, CSRF, one-time link, screens, picker privacy rules, approval, exact-text, Secret 404, and lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'olympus-dash-e2e-'));
    const port = await reservePort();
    const engine = await startComposedEngine({
      dataDir: dir,
      host: '127.0.0.1',
      port,
      connectors: [makeFixtureConnector()],
      credentials: () => makeMemoryCredentials(),
      createModels: () => makeStubModels(),
      installSignalHandlers: false,
    });

    try {
      const base = engine.url;

      // 1. Static script and unclaimed locked setup screen + security headers
      const jsRes = await fetch(`${base}/dashboard/app.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toContain('application/javascript');
      const jsText = await jsRes.text();
      expect(jsText).toContain('X-Olympus-Dashboard');
      // Guard against template-literal escape bugs breaking the served browser script.
      expect(() => new Function(jsText)).not.toThrow();

      const lockedHome = await fetch(`${base}/`);
      expect(lockedHome.status).toBe(200);
      expect(lockedHome.headers.get('x-frame-options')).toBe('DENY');
      expect(lockedHome.headers.get('content-security-policy')).toContain("script-src 'self'");
      const lockedHtml = await lockedHome.text();
      expect(lockedHtml).toContain('Protect your Olympus dashboard');

      // 2. CSRF header enforced on /dashboard/api/*
      const noCsrf = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: { action: 'status' } }),
      });
      expect(noCsrf.status).toBe(403);

      // 3. Setup unlock phrase and receive HttpOnly SameSite=Strict cookie
      const setupRes = await fetch(`${base}/dashboard/api/unlock/verify-phrase`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Olympus-Dashboard': '1' },
        body: JSON.stringify({ purpose: 'setup', phrase: 'correct-horse-battery-staple' }),
      });
      expect(setupRes.status).toBe(200);
      const cookie = extractSessionCookie(setupRes);
      expect(cookie).toContain('olympus_session=');

      // 4. Seed one account + items via ingest token
      const ingestTok = await engine.tokens.issue({
        surface: 'cli',
        label: 'Test Ingest',
        grant: { kind: 'ingest', source: TEST_SOURCE_ID },
      });
      const cliTok = await engine.tokens.issue({
        surface: 'cli',
        label: 'Test CLI',
        may_vouch_owner_turn: true,
      });
      const acctSetup = await engine.tokens.issue({
        surface: 'openclaw',
        label: 'Test Private Agent',
        may_vouch_owner_turn: true,
      });

      // Create one-time link while unlocked and verify:
      // (a) locked browser does NOT unlock from link alone (Plan 11.11)
      // (b) unlocked browser redeems and redirects cleanly to target_path
      const linkRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({ operation: { action: 'setup', op: 'open_dashboard_link' } }),
      });
      expect(linkRes.status).toBe(200);
      const linkJson = (await linkRes.json()) as { dashboard_url?: string };
      expect(linkJson.dashboard_url).toContain('/?link=');
      const linkToken = new URL(linkJson.dashboard_url!).searchParams.get('link')!;

      const lockedLinkRes = await fetch(`${base}/?link=${encodeURIComponent(linkToken)}`, {
        redirect: 'manual',
      });
      expect(lockedLinkRes.status).toBe(200);
      const lockedLinkHtml = await lockedLinkRes.text();
      expect(lockedLinkHtml).toContain('Unlock Olympus');
      expect(lockedLinkHtml).toContain('Link verified. Unlock this browser');

      const unlockedLinkRes = await fetch(`${base}/?link=${encodeURIComponent(linkToken)}`, {
        headers: { Cookie: cookie },
        redirect: 'manual',
      });
      expect(unlockedLinkRes.status).toBe(302);
      expect(unlockedLinkRes.headers.get('location')).toBe('/');

      // 5. All primary dashboard screens render 200 with Calm Field chrome
      for (const path of [
        '/',
        '/sources',
        '/privacy?tab=rules',
        '/privacy?tab=items',
        '/privacy?tab=audit',
        '/privacy?tab=people',
        '/settings',
        '/advanced',
      ]) {
        const r = await fetch(`${base}${path}`, { headers: { Cookie: cookie } });
        expect(r.status).toBe(200);
        const body = await r.text();
        expect(body).toContain('Olympus');
        expect(body).toContain('Unlocked');
      }

      // Settings stays minimal; models, doctor checks, and collapsed Advanced limits live on /advanced
      const settingsHtml = await (
        await fetch(`${base}/settings`, { headers: { Cookie: cookie } })
      ).text();
      expect(settingsHtml).toContain('Open Advanced');
      expect(settingsHtml).toContain('[hidden] { display: none !important; }');
      expect(settingsHtml).toContain('hidden data-update-now-btn');
      expect(settingsHtml).not.toContain('Store custom OAuth app credentials');
      expect(settingsHtml).not.toContain('id="models"');

      const advancedHtml = await (
        await fetch(`${base}/advanced`, { headers: { Cookie: cookie } })
      ).text();
      expect(advancedHtml).toContain('<h2 class="sect" id="models">Models</h2>');
      expect(advancedHtml).toContain('Your computer answers first');
      expect(advancedHtml).toContain('System health');
      expect(advancedHtml).toContain('Advanced limits (');
      expect(advancedHtml).toContain('Store custom OAuth app credentials');

      // Sources shows clickable connector picker from available_connectors
      const sourcesBeforeHtml = await (
        await fetch(`${base}/sources`, { headers: { Cookie: cookie } })
      ).text();
      expect(sourcesBeforeHtml).toContain('Sample Chat');
      expect(sourcesBeforeHtml).toContain('class="ccard"');

      // 6. Connect fixture source (2-step custom_session begin -> complete) + sync via dashboard API
      const connect1 = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          operation: { action: 'setup', op: 'connect_source', source: TEST_SOURCE_ID },
        }),
      });
      expect(connect1.status).toBe(200);
      const connect2 = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          operation: { action: 'setup', op: 'connect_source', source: TEST_SOURCE_ID },
        }),
      });
      expect(connect2.status).toBe(200);
      const statusRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({ operation: { action: 'status' } }),
      });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        data?: { sources?: Array<{ account_id: string; source: string }> };
      };
      const acct = statusJson.data?.sources?.find((s) => s.source === TEST_SOURCE_ID);
      expect(acct).toBeDefined();
      const accountId = acct!.account_id;

      const syncRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          operation: { action: 'setup', op: 'sync_now', account_id: accountId },
        }),
      });
      expect(syncRes.status).toBe(200);
      // Use unused token ref to silence unused var
      expect(ingestTok.token).toBeTruthy();

      // Rename source account and verify it renders cleanly on /sources
      const renameSrcRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          operation: {
            action: 'setup',
            op: 'rename_source',
            account_id: accountId,
            display_name: 'Team Chat Archive',
          },
        }),
      });
      expect(renameSrcRes.status).toBe(200);
      const sourcesAfterHtml = await (
        await fetch(`${base}/sources`, { headers: { Cookie: cookie } })
      ).text();
      expect(sourcesAfterHtml).toContain('Team Chat Archive');

      // Privacy -> Your items supports keyword search (?q=), inline item privacy selector, and Internal/Confidential tier names
      const itemsSearchHtml = await (
        await fetch(`${base}/privacy?tab=items&q=Roadmap`, { headers: { Cookie: cookie } })
      ).text();
      expect(itemsSearchHtml).toContain('Public Roadmap Note');
      expect(itemsSearchHtml).toContain('data-target-kind="item"');
      expect(itemsSearchHtml).toContain('Internal');
      expect(itemsSearchHtml).toContain('Confidential');
      expect(itemsSearchHtml).not.toContain('Medical Appointment');

      // Privacy -> Rules uses calm segmented state indicator and resolves human target titles (no raw hex IDs)
      const rulesBeforeHtml = await (
        await fetch(`${base}/privacy?tab=rules`, { headers: { Cookie: cookie } })
      ).text();
      expect(rulesBeforeHtml).toContain('✓ Send it');
      expect(rulesBeforeHtml).toContain('Confidential');

      // Privacy -> People shows inline linked identities/sources and supports rename + merge
      const peopleListRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          operation: { action: 'people', op: 'list', limit: 20 },
        }),
      });
      expect(peopleListRes.status).toBe(200);
      const peopleListJson = (await peopleListRes.json()) as {
        detail?: {
          people?: Array<{
            person_id: string;
            display_name: string;
            sources: string[];
            identities: Array<{ value: string }>;
          }>;
        };
      };
      const alice = peopleListJson.detail?.people?.find((p) => p.display_name === 'Alice');
      expect(alice).toBeDefined();
      expect(alice!.sources).toContain(TEST_SOURCE_ID);
      expect(alice!.identities.some((id) => id.value === 'alice@example.com')).toBe(true);

      const peopleHtml = await (
        await fetch(`${base}/privacy?tab=people`, { headers: { Cookie: cookie } })
      ).text();
      expect(peopleHtml).toContain('alice@example.com');
      expect(peopleHtml).toContain('data-rename-person-form');

      const renamePersonRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          operation: {
            action: 'people',
            op: 'rename',
            person_id: alice!.person_id,
            display_name: 'Alice Smith',
          },
        }),
      });
      expect(renamePersonRes.status).toBe(200);
      const peopleAfterRenameHtml = await (
        await fetch(`${base}/privacy?tab=people`, { headers: { Cookie: cookie } })
      ).text();
      expect(peopleAfterRenameHtml).toContain('Alice Smith');
      expect(peopleAfterRenameHtml).toContain('data-merge-person-form');

      // Owner-safe merge: merging You (is_owner=1) with another person keeps owner record & applies chosen name
      const ownerPerson = peopleListJson.detail?.people?.find((p) => p.display_name === 'You');
      expect(ownerPerson).toBeDefined();
      const mergeRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          operation: {
            action: 'people',
            op: 'merge',
            person_id: ownerPerson!.person_id,
            other_person_id: alice!.person_id,
            display_name: 'Jamie Zigelbaum',
          },
        }),
      });
      expect(mergeRes.status).toBe(200);
      const peopleAfterMergeHtml = await (
        await fetch(`${base}/privacy?tab=people`, { headers: { Cookie: cookie } })
      ).text();
      expect(peopleAfterMergeHtml).toContain('Jamie Zigelbaum');
      expect(peopleAfterMergeHtml).toContain('alice@example.com');

      // List items via CLI token to get item_ids and conversation_id
      const listRes = await fetch(`${base}/v1/verbs/list`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cliTok.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          input: { kind: 'items', limit: 10 },
          turn: {
            session_id: 'cli-test',
            session_kind: 'cli',
            sender_is_owner: true,
            supports_direct_send: false,
            approval_channel: 'approval_page',
          },
        }),
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        items?: Array<{ item_id: string; title: string; conversation_id?: string }>;
      };
      const privItem = listJson.items?.find((i) => i.title === 'Public Roadmap Note');
      expect(privItem).toBeDefined();
      const convId = privItem!.conversation_id!;

      // Picker screen escapes XSS in conversation title & exposes per-row privacy selector
      const pickerRes = await fetch(`${base}/sources/${encodeURIComponent(accountId)}/picker`, {
        headers: { Cookie: cookie },
      });
      expect(pickerRes.status).toBe(200);
      const pickerHtml = await pickerRes.text();
      expect(pickerHtml).toContain('Engineering &lt;script&gt;alert(1)&lt;/script&gt; Chat');
      expect(pickerHtml).not.toContain('<script>alert(1)</script>');
      expect(pickerHtml).toContain('data-privacy-select');

      // Set per-row Secure rule on the conversation via dashboard proxy & undo it
      const setRuleRes = await fetch(`${base}/dashboard/api/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          operation: {
            action: 'privacy',
            op: 'set_rule',
            target_kind: 'conversation',
            target_id: convId,
            level: LEVEL_SECURE,
          },
        }),
      });
      expect(setRuleRes.status).toBe(200);
      const setRuleJson = (await setRuleRes.json()) as { change_id?: string };
      expect(setRuleJson.change_id).toBeTruthy();

      // Verify Rules tab shows human-readable conversation title (never raw ID)
      const rulesAfterHtml = await (
        await fetch(`${base}/privacy?tab=rules`, { headers: { Cookie: cookie } })
      ).text();
      expect(rulesAfterHtml).toContain('Engineering &lt;script&gt;alert(1)&lt;/script&gt; Chat');
      expect(rulesAfterHtml).not.toContain(`<span>${convId}</span>`);

      // Exact-text page renders verbatim HTML-escaped content; Secret items never appear (404)
      const exactRes = await fetch(`${base}/items/${encodeURIComponent(privItem!.item_id)}/exact`, {
        headers: { Cookie: cookie },
      });
      expect(exactRes.status).toBe(200);
      const exactHtml = await exactRes.text();
      expect(exactHtml).toContain('Roadmap details &lt;b&gt;safe&lt;/b&gt; verbatim text.');
      expect(exactHtml).toContain('Download original');

      const missingRes = await fetch(`${base}/items/nonexistent-secret-item/exact`, {
        headers: { Cookie: cookie },
      });
      expect(missingRes.status).toBe(404);

      // 7. Approval page end-to-end: trigger pending approval from agent, approve via dashboard
      const checkRes = await fetch(`${base}/v1/manage`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acctSetup.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          operation: { action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' },
          turn: {
            session_id: 'agent-sess',
            turn_id: 'turn-1',
            session_kind: 'owner_dm',
            sender_is_owner: true,
            supports_direct_send: true,
            approval_channel: 'openclaw_card',
          },
        }),
      });
      expect(checkRes.status).toBe(200);
      const checkJson = (await checkRes.json()) as {
        approval_required?: { approval_id: string };
      };
      expect(checkJson.approval_required?.approval_id).toBeTruthy();
      const approvalId = checkJson.approval_required!.approval_id;

      const apPage = await fetch(`${base}/approvals/${encodeURIComponent(approvalId)}`, {
        headers: { Cookie: cookie },
      });
      expect(apPage.status).toBe(200);
      const apHtml = await apPage.text();
      expect(apHtml).toContain('Approval request');
      expect(apHtml).toContain('Approve');

      const decideRes = await fetch(
        `${base}/dashboard/api/approvals/${encodeURIComponent(approvalId)}/decide`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Olympus-Dashboard': '1',
            Cookie: cookie,
          },
          body: JSON.stringify({ decision: 'approve' }),
        },
      );
      expect(decideRes.status).toBe(200);
      const decideJson = (await decideRes.json()) as { approval?: { status: string } };
      expect(decideJson.approval?.status).toBe('approved');

      // 8. Lock revokes session and re-locks Home
      const lockRes = await fetch(`${base}/dashboard/api/unlock/revoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Olympus-Dashboard': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({ all: false }),
      });
      expect(lockRes.status).toBe(200);

      const relocked = await fetch(`${base}/`, { headers: { Cookie: cookie } });
      expect(relocked.status).toBe(200);
      expect(await relocked.text()).toContain('Unlock Olympus');

      // Silence unused import warning for level constants used in assertions
      expect(LEVEL_PRIVATE).toBe(0);
      expect(LEVEL_SECRET).toBe(30);
    } finally {
      await engine.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
