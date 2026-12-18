// Dropbox connector unit + L0 conformance tests (zero network calls).
import { describe, expect, test } from '../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  createConnectorRegistry,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
} from '@olympus/memory-core';
import {
  createScriptedConnectorContext,
  runConnectorConformance,
} from '@olympus/memory-core/conformance/connector';
import {
  DROPBOX_SOURCE_DESCRIPTOR,
  TEXT_INLINE_MAX_BYTES,
  createDropboxConnector,
  dropboxConnector,
  encodeDropboxApiArg,
} from '../src/index.ts';

function okJson(body: unknown): ConnectorHttpResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText: JSON.stringify(body) };
}

function okText(bodyText: string): ConnectorHttpResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText };
}

function makeStandardHandler(): (req: ConnectorHttpRequest) => ConnectorHttpResponse {
  return (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/2/users/get_current_account') {
      return okJson({
        account_id: 'dbid:AAH4f99T0taONIb-OurWxbNQ6ywGRopQngc',
        email: 'nadia@example.com',
        name: { display_name: 'Nadia Okafor' },
      });
    }
    if (url.pathname === '/2/files/list_folder') {
      return okJson({
        cursor: 'cur-page-1',
        has_more: true,
        entries: [
          {
            '.tag': 'folder',
            id: 'id:folder-fin',
            name: 'Finance',
            path_display: '/Finance',
            path_lower: '/finance',
          },
          {
            '.tag': 'folder',
            id: 'id:folder-tax',
            name: 'Taxes',
            path_display: '/Finance/Taxes',
            path_lower: '/finance/taxes',
          },
          {
            '.tag': 'file',
            id: 'id:file-notes',
            name: 'summary.md',
            path_display: '/Finance/Taxes/summary.md',
            path_lower: '/finance/taxes/summary.md',
            size: 48,
            client_modified: '2026-01-05T10:00:00Z',
            server_modified: '2026-01-06T12:00:00Z',
            rev: 'rev-1',
          },
        ],
      });
    }
    if (url.pathname === '/2/files/list_folder/continue') {
      return okJson({
        cursor: 'cur-page-2',
        has_more: false,
        entries: [
          {
            '.tag': 'file',
            id: 'id:file-pdf',
            name: 'return-2025.pdf',
            path_display: '/Finance/Taxes/return-2025.pdf',
            path_lower: '/finance/taxes/return-2025.pdf',
            size: 4_096,
            client_modified: '2026-01-07T08:30:00Z',
            server_modified: '2026-01-07T09:00:00Z',
            rev: 'rev-2',
          },
          {
            '.tag': 'file',
            id: 'id:file-img',
            name: 'receipt.png',
            path_display: '/Finance/receipt.png',
            path_lower: '/finance/receipt.png',
            size: 1_500,
            server_modified: '2026-01-08T14:00:00Z',
            rev: 'rev-3',
          },
        ],
      });
    }
    if (url.pathname === '/2/files/download') {
      return okText('# 2025 Tax Summary\n\nAll receipts filed.');
    }
    return { outcome: 'item_bad', status: 404, message: `Unexpected path: ${url.pathname}` };
  };
}

// 1. Official L0 Connector conformance suite (descriptor, identify, sync, tombstones, auth/429, A8 limits, A21 HTTP).
runConnectorConformance(
  () => ({
    connector: createDropboxConnector({ pageSize: 50 }),
    script: {
      partId: 'files',
      expectedMinItems: 3,
      httpHandler: makeStandardHandler(),
    },
    tombstoneScript: {
      partId: 'files',
      initialCursor: { dropbox_cursor: 'cur-tomb' },
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/files/list_folder/continue') {
          return okJson({
            cursor: 'cur-tomb-next',
            has_more: false,
            entries: [
              {
                '.tag': 'deleted',
                id: 'id:gone-1',
                name: 'old.pdf',
                path_display: '/Archive/old.pdf',
                path_lower: '/archive/old.pdf',
              },
            ],
          });
        }
        return makeStandardHandler()(req);
      },
    },
    limitsScript: {
      limitName: 'EXTRACT_MAX_FILE_BYTES',
      overrideValue: 1_024,
      makeScript: () => ({
        partId: 'files',
        httpHandler: (req) => {
          const url = new URL(req.url);
          if (url.pathname === '/2/files/list_folder') {
            return okJson({
              cursor: 'cur-lim',
              has_more: false,
              entries: [
                {
                  '.tag': 'file',
                  id: 'id:pdf-limit',
                  name: 'contract.pdf',
                  path_display: '/Legal/contract.pdf',
                  path_lower: '/legal/contract.pdf',
                  size: 4_096,
                  server_modified: '2026-01-09T00:00:00Z',
                },
              ],
            });
          }
          return makeStandardHandler()(req);
        },
      }),
      assertBehaviour: (overridden, baseline) => {
        expect(overridden.result.outcome).toBe('ok');
        expect(baseline.result.outcome).toBe('ok');
        const overItem = overridden.handle.emittedBatches[0]!.items[0]!;
        const baseItem = baseline.handle.emittedBatches[0]!.items[0]!;
        expect(overItem.attachment_ref).toBeUndefined();
        expect(baseItem.attachment_ref).toBeDefined();
        expect(baseItem.attachment_ref!.mime_type).toBe('application/pdf');
      },
    },
  }),
  'Dropbox files connector',
);

describe('Dropbox live connector', () => {
  test('descriptor registers cleanly with OAuth 2.0 PKCE, offline access, and both signed origins', () => {
    const registry = createConnectorRegistry([dropboxConnector.descriptor]);
    expect(registry.find('dropbox')).toBe(DROPBOX_SOURCE_DESCRIPTOR);
    expect(dropboxConnector.session).toBeUndefined();
    expect(DROPBOX_SOURCE_DESCRIPTOR.displayName).toBe('Dropbox');
    expect(DROPBOX_SOURCE_DESCRIPTOR.logoSvg).toContain('<svg');
    expect(DROPBOX_SOURCE_DESCRIPTOR.auth).toEqual({
      kind: 'oauth2',
      pkce: true,
      clientAuth: 'body',
      authUrl: 'https://www.dropbox.com/oauth2/authorize',
      tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
      revocationUrl: 'https://api.dropboxapi.com/2/auth/token/revoke',
      scopes: ['files.metadata.read', 'files.content.read', 'sharing.read', 'account_info.read'],
      extraAuthParams: { token_access_type: 'offline' },
      defaultClientId: '1y1l05nqd24xaaw',
      callbackRelayUrl: 'https://auth.olympusplugin.ai/oauth/callback/',
    });
    expect(DROPBOX_SOURCE_DESCRIPTOR.http).toEqual({
      signed: ['https://api.dropboxapi.com', 'https://content.dropboxapi.com'],
    });
    expect(DROPBOX_SOURCE_DESCRIPTOR.capabilities).toEqual({
      folders: true,
      conversations: false,
      labels: false,
      senders: false,
      media: true,
      children: false,
    });
    expect(DROPBOX_SOURCE_DESCRIPTOR.ruleGroupings).toEqual([
      'source',
      'account',
      'folder',
      'item',
    ]);
    expect(DROPBOX_SOURCE_DESCRIPTOR.parts).toEqual([
      {
        partId: 'files',
        displayName: 'Files',
        recordKind: 'document',
        freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        costModel: { kind: 'free' },
      },
    ]);

    const custom = createDropboxConnector({
      apiBaseUrl: 'http://127.0.0.1:9101/2',
      contentBaseUrl: 'http://127.0.0.1:9102/2',
    });
    expect(custom.descriptor.http).toEqual({
      signed: ['http://127.0.0.1:9101', 'http://127.0.0.1:9102'],
    });
  });

  test('identify calls POST /2/users/get_current_account and resolves display_name fallbacks', async () => {
    const cases: { readonly payload: Record<string, unknown>; readonly expectedName: string }[] = [
      {
        payload: {
          account_id: 'dbid:1',
          email: 'ada@example.com',
          name: { display_name: 'Ada Lovelace' },
        },
        expectedName: 'ada@example.com',
      },
      {
        payload: { account_id: 'dbid:2', name: { display_name: 'Ada Lovelace' } },
        expectedName: 'Ada Lovelace',
      },
      {
        payload: { account_id: 'dbid:3' },
        expectedName: 'dbid:3',
      },
    ];

    for (const c of cases) {
      const handle = createScriptedConnectorContext('dropbox', {
        partId: 'files',
        auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
        http: DROPBOX_SOURCE_DESCRIPTOR.http,
        httpHandler: (req) => {
          expect(req.method).toBe('POST');
          expect(req.url).toBe('https://api.dropboxapi.com/2/users/get_current_account');
          expect(req.body).toBe('null');
          return okJson(c.payload);
        },
      });
      const id = await dropboxConnector.identify!(handle.ctx);
      expect(id).toEqual({
        external_account_id: String(c.payload.account_id),
        display_name: c.expectedName,
      });
    }
  });

  test('recursive list_folder pages via list_folder/continue and resumes cleanly after interruption', async () => {
    const connector = createDropboxConnector({ pageSize: 25 });
    let continueAttempt = 0;

    const handler = (req: ConnectorHttpRequest): ConnectorHttpResponse => {
      const url = new URL(req.url);
      if (url.pathname === '/2/files/list_folder') {
        expect(JSON.parse(String(req.body))).toEqual({
          path: '',
          recursive: true,
          include_deleted: true,
          limit: 25,
        });
        return okJson({
          cursor: 'cur-p1',
          has_more: true,
          entries: [
            {
              '.tag': 'file',
              id: 'id:a1',
              name: 'readme.md',
              path_display: '/readme.md',
              path_lower: '/readme.md',
              size: 11,
              server_modified: '2026-01-01T00:00:00Z',
            },
          ],
        });
      }
      if (url.pathname === '/2/files/list_folder/continue') {
        expect(JSON.parse(String(req.body))).toEqual({ cursor: 'cur-p1' });
        continueAttempt += 1;
        if (continueAttempt === 1) {
          return {
            outcome: 'rate_limited',
            status: 429,
            retryAfterMs: 15_000,
            message: 'Too many requests',
          };
        }
        return okJson({
          cursor: 'cur-p2',
          has_more: false,
          entries: [
            {
              '.tag': 'file',
              id: 'id:a2',
              name: 'notes.txt',
              path_display: '/Work/notes.txt',
              path_lower: '/work/notes.txt',
              size: 12,
              server_modified: '2026-01-02T00:00:00Z',
            },
          ],
        });
      }
      if (url.pathname === '/2/files/download') {
        return okText('hello world');
      }
      return { outcome: 'item_bad', status: 404, message: 'unexpected' };
    };

    // Pass 1: commits page 1 cursor, then hits 429 on page 2.
    const run1 = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      httpHandler: handler,
    });
    const res1 = await connector.sync(run1.ctx);
    expect(res1.outcome).toBe('rate_limited');
    expect(res1.retry_after_ms).toBe(15_000);
    expect(res1.items_emitted).toBe(1);
    expect(run1.emittedBatches).toHaveLength(1);
    expect(run1.emittedBatches[0]!.done).toBe(false);
    expect(await run1.ctx.getCursor()).toEqual({
      dropbox_cursor: 'cur-p1',
      bootstrap_done: false,
    });
    // Root-level file omits folder_external_ids.
    expect(run1.emittedBatches[0]!.items[0]!.folder_external_ids).toBeUndefined();

    // Pass 2: resumes directly at list_folder/continue with cur-p1.
    const run2 = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      initialCursor: await run1.ctx.getCursor(),
      httpHandler: handler,
    });
    const res2 = await connector.sync(run2.ctx);
    expect(res2.outcome).toBe('ok');
    expect(res2.items_emitted).toBe(1);
    expect(new URL(run2.httpCalls[0]!.url).pathname).toBe('/2/files/list_folder/continue');
    expect(run2.emittedBatches[0]!.done).toBe(true);
    expect(await run2.ctx.getCursor()).toEqual({
      dropbox_cursor: 'cur-p2',
      bootstrap_done: true,
    });
  });

  test('folder-only entries emit strictly as NormalizedFolder (never items) with ancestor synthesis', async () => {
    const handle = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/files/list_folder') {
          return okJson({
            cursor: 'cur-folders',
            has_more: true,
            entries: [
              {
                '.tag': 'folder',
                id: 'id:dir-1',
                name: 'Projects',
                path_display: '/Projects',
                path_lower: '/projects',
              },
              {
                '.tag': 'folder',
                id: 'id:dir-2',
                name: '2026',
                path_display: '/Projects/2026',
                path_lower: '/projects/2026',
              },
            ],
          });
        }
        if (url.pathname === '/2/files/list_folder/continue') {
          return okJson({
            cursor: 'cur-folders-2',
            has_more: false,
            entries: [
              {
                '.tag': 'file',
                id: 'id:nested-file',
                name: 'plan.md',
                path_display: '/Clients/Acme/Q1/plan.md',
                path_lower: '/clients/acme/q1/plan.md',
                size: 20,
                server_modified: '2026-01-04T00:00:00Z',
              },
            ],
          });
        }
        return okText('Q1 roadmap');
      },
    });

    const res = await dropboxConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(1);

    // Page 1 had ONLY folders -> zero items, two NormalizedFolders with hierarchy.
    const batch1 = handle.emittedBatches[0]!;
    expect(batch1.items).toEqual([]);
    expect(batch1.folders).toEqual([
      {
        external_id: '/Projects',
        grouping_kind: 'folder',
        name: '/Projects',
        path: '/Projects',
        parent_external_id: null,
        metadata: { dropbox_id: 'id:dir-1', path_lower: '/projects' },
      },
      {
        external_id: '/Projects/2026',
        grouping_kind: 'folder',
        name: '/Projects/2026',
        path: '/Projects/2026',
        parent_external_id: '/Projects',
        metadata: { dropbox_id: 'id:dir-2', path_lower: '/projects/2026' },
      },
    ]);

    // Page 2 had a deeply nested file with no explicit folder entries -> ancestor chain synthesized.
    const batch2 = handle.emittedBatches[1]!;
    expect(batch2.folders).toEqual([
      {
        external_id: '/Clients',
        grouping_kind: 'folder',
        name: '/Clients',
        path: '/Clients',
        parent_external_id: null,
      },
      {
        external_id: '/Clients/Acme',
        grouping_kind: 'folder',
        name: '/Clients/Acme',
        path: '/Clients/Acme',
        parent_external_id: '/Clients',
      },
      {
        external_id: '/Clients/Acme/Q1',
        grouping_kind: 'folder',
        name: '/Clients/Acme/Q1',
        path: '/Clients/Acme/Q1',
        parent_external_id: '/Clients/Acme',
      },
    ]);
    expect(batch2.items[0]!.folder_external_ids).toEqual(['/Clients/Acme/Q1']);
  });

  test('inline text downloads use strictly ASCII-escaped Dropbox-API-Arg and skip > 2 MiB text files', async () => {
    // Direct unit check on non-ASCII Unicode + surrogate pairs + DEL.
    const encoded = encodeDropboxApiArg({ path: '/Café/日本語/note-🎉.md' });
    expect(/^[\x20-\x7e]+$/.test(encoded)).toBe(true);
    expect(encoded).toBe('{"path":"/Caf\\u00e9/\\u65e5\\u672c\\u8a9e/note-\\ud83c\\udf89.md"}');
    expect(JSON.parse(encoded)).toEqual({ path: '/Café/日本語/note-🎉.md' });

    const seenArgs: string[] = [];
    const handle = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/files/list_folder') {
          return okJson({
            cursor: 'cur-txt',
            has_more: false,
            entries: [
              {
                '.tag': 'file',
                id: 'id:café-日本語',
                name: 'notes.yaml',
                path_display: '/Notes/notes.yaml',
                path_lower: '/notes/notes.yaml',
                size: 32,
                client_modified: '2026-01-02T10:00:00Z',
                server_modified: '2026-01-03T10:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:huge-log',
                name: 'server.log',
                path_display: '/Notes/server.log',
                path_lower: '/notes/server.log',
                size: TEXT_INLINE_MAX_BYTES + 1,
                server_modified: '2026-01-03T11:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:paper-doc',
                name: 'linked.md',
                path_display: '/Notes/linked.md',
                path_lower: '/notes/linked.md',
                size: 100,
                is_downloadable: false,
                server_modified: '2026-01-03T12:00:00Z',
              },
            ],
          });
        }
        if (url.pathname === '/2/files/download') {
          const arg = req.headers?.['Dropbox-API-Arg'] ?? '';
          seenArgs.push(arg);
          expect(/^[\x20-\x7e]+$/.test(arg)).toBe(true);
          expect(url.origin).toBe('https://content.dropboxapi.com');
          return okText('topic: ceramics\nkiln: 1260C\n');
        }
        return { outcome: 'item_bad', status: 404, message: 'unexpected' };
      },
    });

    const res = await dropboxConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(seenArgs).toEqual(['{"path":"id:caf\\u00e9-\\u65e5\\u672c\\u8a9e"}']);

    const items = handle.emittedBatches[0]!.items;
    expect(items).toHaveLength(3);
    expect(items[0]!.body_text).toBe('topic: ceramics\nkiln: 1260C\n');
    expect(items[0]!.authored_at).toBe(Date.parse('2026-01-02T10:00:00Z'));
    expect(items[0]!.saved_at).toBe(Date.parse('2026-01-03T10:00:00Z'));
    expect(items[0]!.attachment_ref).toBeUndefined();
    expect(items[1]!.body_text).toBeUndefined();
    expect(items[2]!.body_text).toBeUndefined();
  });

  test('binary files map media_kind and generate attachment_ref.url within EXTRACT_MAX_FILE_BYTES', async () => {
    const handle = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/files/list_folder') {
          return okJson({
            cursor: 'cur-bin',
            has_more: false,
            entries: [
              {
                '.tag': 'file',
                id: 'id:bin-pdf',
                name: 'report.pdf',
                path_display: '/Docs/report.pdf',
                size: 10_000,
                server_modified: '2026-01-05T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:bin-docx',
                name: 'draft.docx',
                path_display: '/Docs/draft.docx',
                size: 5_000,
                server_modified: '2026-01-05T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:bin-img',
                name: 'photo.heic',
                path_display: '/Photos/photo.heic',
                size: 25_000,
                server_modified: '2026-01-05T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:bin-audio',
                name: 'memo.m4a',
                path_display: '/Audio/memo.m4a',
                size: 50_000,
                server_modified: '2026-01-05T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:bin-video',
                name: 'clip.mp4',
                path_display: '/Video/clip.mp4',
                size: 80_000,
                server_modified: '2026-01-05T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:bin-too-big',
                name: 'archive.pdf',
                path_display: '/Docs/archive.pdf',
                size: DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES + 1,
                server_modified: '2026-01-05T00:00:00Z',
              },
            ],
          });
        }
        throw new Error(`Binary files must not trigger inline download: ${url.pathname}`);
      },
    });

    const res = await dropboxConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(handle.httpCalls).toHaveLength(1);

    const byId = new Map(handle.emittedBatches[0]!.items.map((it) => [it.external_id, it]));

    expect(byId.get('id:bin-pdf')!.media_kind).toBe('document');
    expect(byId.get('id:bin-pdf')!.attachment_ref).toEqual({
      url: `https://content.dropboxapi.com/2/files/download?arg=${encodeURIComponent(JSON.stringify({ path: 'id:bin-pdf' }))}`,
      mime_type: 'application/pdf',
      filename: 'report.pdf',
      size_bytes: 10_000,
    });

    expect(byId.get('id:bin-docx')!.attachment_ref!.mime_type).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(byId.get('id:bin-img')!.media_kind).toBe('image');
    expect(byId.get('id:bin-img')!.attachment_ref!.mime_type).toBe('image/heic');

    expect(byId.get('id:bin-audio')!.media_kind).toBe('audio');
    expect(byId.get('id:bin-audio')!.attachment_ref!.mime_type).toBe('audio/mp4');

    expect(byId.get('id:bin-video')!.media_kind).toBe('video');
    expect(byId.get('id:bin-video')!.attachment_ref).toBeUndefined();

    expect(byId.get('id:bin-too-big')!.attachment_ref).toBeUndefined();
  });

  test('409 reset error on list_folder/continue clears cursor and restarts fresh list_folder', async () => {
    for (const resetMessage of [
      '{"error_summary":"reset/...","error":{".tag":"reset"}}',
      'Request rejected (409)',
    ]) {
      const seenPaths: string[] = [];
      const handle = createScriptedConnectorContext('dropbox', {
        partId: 'files',
        auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
        http: DROPBOX_SOURCE_DESCRIPTOR.http,
        initialCursor: { dropbox_cursor: 'cur-stale' },
        httpHandler: (req) => {
          const url = new URL(req.url);
          seenPaths.push(url.pathname);
          if (url.pathname === '/2/files/list_folder/continue') {
            return { outcome: 'item_bad', status: 409, message: resetMessage };
          }
          if (url.pathname === '/2/files/list_folder') {
            return okJson({
              cursor: 'cur-fresh',
              has_more: false,
              entries: [
                {
                  '.tag': 'file',
                  id: 'id:recovered',
                  name: 'recovered.txt',
                  path_display: '/recovered.txt',
                  size: 9,
                  server_modified: '2026-01-09T00:00:00Z',
                },
              ],
            });
          }
          return okText('recovered');
        },
      });

      const res = await dropboxConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(1);
      expect(seenPaths).toEqual([
        '/2/files/list_folder/continue',
        '/2/files/list_folder',
        '/2/files/download',
      ]);
      expect(await handle.ctx.getCursor()).toEqual({
        dropbox_cursor: 'cur-fresh',
        bootstrap_done: true,
      });
    }

    // Non-reset 409 (e.g., path/not_found) propagates item_bad without retrying.
    const nonReset = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      initialCursor: { dropbox_cursor: 'cur-bad-path' },
      httpHandler: () => ({
        outcome: 'item_bad',
        status: 409,
        message: '{"error_summary":"path/not_found/...","error":{".tag":"path"}}',
      }),
    });
    const nonResetRes = await dropboxConnector.sync(nonReset.ctx);
    expect(nonResetRes.outcome).toBe('item_bad');
    expect(nonReset.httpCalls).toHaveLength(1);
  });

  test('propagates auth_expired and rate_limited during listing and text download', async () => {
    const expired = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      httpHandler: () => ({
        outcome: 'auth_expired',
        status: 401,
        message: 'expired_access_token',
      }),
    });
    const expRes = await dropboxConnector.sync(expired.ctx);
    expect(expRes.outcome).toBe('auth_expired');
    expect(expRes.items_emitted).toBe(0);

    const dlLimited = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        if (new URL(req.url).pathname === '/2/files/list_folder') {
          return okJson({
            cursor: 'cur-dl',
            has_more: false,
            entries: [
              {
                '.tag': 'file',
                id: 'id:txt-1',
                name: 'a.txt',
                path_display: '/a.txt',
                size: 5,
                server_modified: '2026-01-09T00:00:00Z',
              },
            ],
          });
        }
        return {
          outcome: 'rate_limited',
          status: 429,
          retryAfterMs: 30_000,
          message: 'Download rate limited',
        };
      },
    });
    const dlRes = await dropboxConnector.sync(dlLimited.ctx);
    expect(dlRes.outcome).toBe('rate_limited');
    expect(dlRes.retry_after_ms).toBe(30_000);
    expect(dlLimited.emittedBatches).toHaveLength(0);
  });

  test('deleted entries emit tombstones when id is present and skip gracefully without id', async () => {
    const handle = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      initialCursor: { dropbox_cursor: 'cur-prev' },
      httpHandler: () =>
        okJson({
          cursor: 'cur-next',
          has_more: false,
          entries: [
            {
              '.tag': 'deleted',
              id: 'id:del-with-id',
              name: 'removed.pdf',
              path_display: '/Docs/removed.pdf',
              path_lower: '/docs/removed.pdf',
            },
            {
              '.tag': 'deleted',
              name: 'no-id-file.txt',
              path_display: '/Docs/no-id-file.txt',
              path_lower: '/docs/no-id-file.txt',
            },
          ],
        }),
    });

    const res = await dropboxConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(1);
    expect(res.items_skipped).toBe(1);
    expect(handle.emittedBatches[0]!.items).toEqual([
      {
        part: 'files',
        external_id: 'id:del-with-id',
        media_kind: 'document',
        saved_at: Date.UTC(2026, 0, 10),
        status: 'deleted',
        body_text: null,
        metadata: { path: '/Docs/removed.pdf', path_lower: '/docs/removed.pdf' },
      },
    ]);
  });

  test('skips junk files/dirs and skip-mode folders without downloads, and strips downloads for names_only folders', async () => {
    const downloaded: string[] = [];
    const handle = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      auth: DROPBOX_SOURCE_DESCRIPTOR.auth,
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/files/list_folder') {
          return okJson({
            cursor: 'cur-filter',
            has_more: false,
            entries: [
              {
                '.tag': 'folder',
                id: 'id:f-nm',
                name: 'node_modules',
                path_display: '/Work/node_modules',
                path_lower: '/work/node_modules',
              },
              {
                '.tag': 'file',
                id: 'id:junk-ds',
                name: '.DS_Store',
                path_display: '/Work/.DS_Store',
                path_lower: '/work/.ds_store',
                size: 100,
                server_modified: '2026-01-01T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:junk-nm',
                name: 'index.js',
                path_display: '/Work/node_modules/pkg/index.js',
                path_lower: '/work/node_modules/pkg/index.js',
                size: 100,
                server_modified: '2026-01-01T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:skip-txt',
                name: 'dump.md',
                path_display: '/Backups/dump.md',
                path_lower: '/backups/dump.md',
                size: 50,
                server_modified: '2026-01-01T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:names-txt',
                name: 'old.md',
                path_display: '/Archive/old.md',
                path_lower: '/archive/old.md',
                size: 50,
                server_modified: '2026-01-01T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:names-pdf',
                name: 'old.pdf',
                path_display: '/Archive/old.pdf',
                path_lower: '/archive/old.pdf',
                size: 2048,
                server_modified: '2026-01-01T00:00:00Z',
              },
              {
                '.tag': 'file',
                id: 'id:work-md',
                name: 'plan.md',
                path_display: '/Work/plan.md',
                path_lower: '/work/plan.md',
                size: 12,
                server_modified: '2026-01-01T00:00:00Z',
              },
            ],
          });
        }
        if (url.pathname === '/2/files/download') {
          downloaded.push(String(req.headers?.['Dropbox-API-Arg'] ?? ''));
          return okText('clean plan text');
        }
        return { outcome: 'item_bad', status: 404, message: 'unexpected' };
      },
    });
    const ctxWithModes = {
      ...handle.ctx,
      async getFolderSyncMode(folderExternalId: string) {
        if (folderExternalId === '/Backups') return 'skip' as const;
        if (folderExternalId === '/Archive') return 'names_only' as const;
        return null;
      },
    };
    const res = await dropboxConnector.sync(ctxWithModes);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(3); // old.md, old.pdf, plan.md
    expect(res.items_skipped).toBe(4); // node_modules dir, .DS_Store, index.js, dump.md
    expect(downloaded).toHaveLength(1);
    expect(downloaded[0]).toContain('id:work-md');
    const items = handle.emittedBatches.flatMap((b) => b.items);
    const oldMd = items.find((i) => i.external_id === 'id:names-txt')!;
    const oldPdf = items.find((i) => i.external_id === 'id:names-pdf')!;
    const workMd = items.find((i) => i.external_id === 'id:work-md')!;
    expect(oldMd.body_text).toBeUndefined();
    expect(oldPdf.attachment_ref).toBeUndefined();
    expect(workMd.body_text).toBe('clean plan text');
  });

  test('Wave 2: post-409 cursor reset re-emits known files, 2-64 MiB text gets attachment_ref, unsupported ext sets content_skipped', async () => {
    const handle = createScriptedConnectorContext('dropbox', {
      partId: 'files',
      initialCursor: { dropbox_cursor: 'cur-stale', bootstrap_done: true },
      knownExternalIds: new Set(['id:edited-known']),
      http: DROPBOX_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/files/list_folder/continue') {
          return { outcome: 'item_bad', status: 409, message: 'Request rejected (409): reset/.' };
        }
        if (url.pathname === '/2/files/list_folder') {
          return okJson({
            cursor: 'cur-fresh',
            has_more: false,
            entries: [
              {
                '.tag': 'file',
                id: 'id:edited-known',
                name: 'big.log',
                path_display: '/Work/big.log',
                path_lower: '/work/big.log',
                rev: 'rev-2',
                size: 3 * 1024 * 1024, // 3 MiB (> 2 MiB inline ceiling, <= 64 MiB extract limit)
                is_downloadable: true,
              },
              {
                '.tag': 'file',
                id: 'id:book-epub',
                name: 'book.epub',
                path_display: '/Work/book.epub',
                path_lower: '/work/book.epub',
                rev: 'rev-1',
                size: 1024,
                is_downloadable: true,
              },
            ],
          });
        }
        return { outcome: 'item_bad', status: 404, message: 'unexpected' };
      },
    });
    const res = await dropboxConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(2);
    const items = handle.emittedBatches.flatMap((b) => b.items);
    const bigLog = items.find((i) => i.external_id === 'id:edited-known')!;
    expect(bigLog.attachment_ref?.mime_type).toBe('text/plain');
    expect(bigLog.metadata?.content_skipped).toBeUndefined();
    const epub = items.find((i) => i.external_id === 'id:book-epub')!;
    expect(epub.attachment_ref).toBeUndefined();
    expect(epub.metadata?.content_skipped).toBe('unsupported');
  });
});
