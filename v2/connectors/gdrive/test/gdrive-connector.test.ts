// Google Drive connector tests: L0 conformance suite + Drive API v3 mocked-HTTP unit tests.
// Runs on Bun through v2/testkit.ts (zero network calls).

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
import { GDRIVE_SOURCE_DESCRIPTOR, createGDriveConnector, gdriveConnector } from '../src/index.ts';

function okJson(body: unknown): ConnectorHttpResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText: JSON.stringify(body) };
}

function okText(bodyText: string): ConnectorHttpResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText };
}

function makeStandardHandler(): (req: ConnectorHttpRequest) => ConnectorHttpResponse {
  return (req) => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === '/drive/v3/about') {
      return okJson({
        user: {
          emailAddress: 'Nadia.Okafor@Example.org',
          displayName: 'Nadia Okafor',
          permissionId: 'perm-999',
        },
      });
    }

    if (path === '/drive/v3/changes/startPageToken') {
      return okJson({ startPageToken: 'tok-start-100' });
    }

    if (path === '/drive/v3/files') {
      return okJson({
        files: [
          {
            id: 'fld-root',
            name: 'Projects',
            mimeType: 'application/vnd.google-apps.folder',
            parents: ['drive-root'],
            modifiedTime: '2026-01-08T10:00:00Z',
            createdTime: '2025-11-01T08:00:00Z',
          },
          {
            id: 'doc-1',
            name: 'Kiln Schedule',
            mimeType: 'application/vnd.google-apps.document',
            parents: ['fld-root'],
            modifiedTime: '2026-01-09T12:00:00Z',
            createdTime: '2026-01-01T09:00:00Z',
            webViewLink: 'https://docs.google.com/document/d/doc-1/edit',
            owners: [{ displayName: 'Nadia Okafor', emailAddress: 'nadia.okafor@example.org' }],
          },
          {
            id: 'pdf-1',
            name: 'Glaze Chemistry.pdf',
            mimeType: 'application/pdf',
            parents: ['fld-root'],
            modifiedTime: '2026-01-08T15:30:00Z',
            createdTime: '2026-01-02T11:00:00Z',
            size: '40960',
            webViewLink: 'https://drive.google.com/file/d/pdf-1/view',
            owners: [{ displayName: 'Tomas Vega', emailAddress: 'tomas@example.org' }],
          },
        ],
      });
    }

    if (path === '/drive/v3/files/doc-1/export') {
      expect(url.searchParams.get('mimeType')).toBe('text/plain');
      return okText('Firing cone 6 schedule: ramp 108C/hr to 1222C.');
    }

    if (path === '/drive/v3/changes') {
      return okJson({
        newStartPageToken: 'tok-start-105',
        changes: [
          { fileId: 'removed-1', removed: true },
          {
            fileId: 'trashed-2',
            removed: false,
            file: {
              id: 'trashed-2',
              name: 'Old Draft',
              mimeType: 'application/vnd.google-apps.document',
              trashed: true,
            },
          },
        ],
      });
    }

    return { outcome: 'item_bad', status: 404, message: `Unexpected ${path}${url.search}` };
  };
}

// 1. Official L0 Connector conformance suite (descriptor, identify, sync, tombstone, auth/429, A8 limits).
runConnectorConformance(
  () => ({
    connector: createGDriveConnector({ pageSize: 10 }),
    script: {
      partId: 'docs',
      expectedMinItems: 2,
      httpHandler: makeStandardHandler(),
    },
    tombstoneScript: {
      partId: 'docs',
      initialCursor: { pageToken: 'tok-start-100' },
      httpHandler: makeStandardHandler(),
    },
    limitsScript: {
      limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
      overrideValue: 1,
      makeScript: () => ({
        partId: 'docs',
        knownExternalIds: new Set(['k-1', 'k-2', 'k-3', 'k-4', 'k-5']),
        httpHandler: (req) => {
          const url = new URL(req.url);
          if (url.pathname === '/drive/v3/changes/startPageToken') {
            return okJson({ startPageToken: 'tok-lim-1' });
          }
          if (url.pathname === '/drive/v3/files' && url.searchParams.get('pageToken') === 'p2') {
            return okJson({
              files: [
                {
                  id: 'new-2',
                  name: 'Page 2.pdf',
                  mimeType: 'application/pdf',
                  size: '1024',
                  modifiedTime: '2026-01-08T00:00:00Z',
                },
                { id: 'k-3', name: 'Known 3.pdf', mimeType: 'application/pdf', size: '512' },
                { id: 'k-4', name: 'Known 4.pdf', mimeType: 'application/pdf', size: '512' },
                { id: 'k-5', name: 'Known 5.pdf', mimeType: 'application/pdf', size: '512' },
              ],
            });
          }
          if (url.pathname === '/drive/v3/files') {
            return okJson({
              nextPageToken: 'p2',
              files: [
                {
                  id: 'new-1',
                  name: 'Page 1.pdf',
                  mimeType: 'application/pdf',
                  size: '1024',
                  modifiedTime: '2026-01-09T00:00:00Z',
                },
                { id: 'k-1', name: 'Known 1.pdf', mimeType: 'application/pdf', size: '512' },
                { id: 'k-2', name: 'Known 2.pdf', mimeType: 'application/pdf', size: '512' },
              ],
            });
          }
          return { outcome: 'item_bad', status: 404, message: `Unexpected ${url.pathname}` };
        },
      }),
      assertBehaviour: (overridden, baseline) => {
        expect(overridden.result.outcome).toBe('ok');
        expect(overridden.result.items_emitted).toBe(1);
        expect(overridden.handle.httpCalls).toHaveLength(2); // startPageToken + page 1
        expect(baseline.result.outcome).toBe('ok');
        expect(baseline.result.items_emitted).toBe(2);
        expect(baseline.handle.httpCalls).toHaveLength(3); // startPageToken + page 1 + page 2
      },
    },
  }),
  'Google Drive docs connector',
);

describe('Google Drive connector', () => {
  test('descriptor registers cleanly with OAuth 2.0 PKCE, scopes, capabilities, and custom origin', () => {
    const registry = createConnectorRegistry([gdriveConnector.descriptor]);
    expect(registry.find('gdrive')).toBe(GDRIVE_SOURCE_DESCRIPTOR);
    expect(gdriveConnector.session).toBeUndefined();
    expect(GDRIVE_SOURCE_DESCRIPTOR.displayName).toBe('Google Drive');
    expect(GDRIVE_SOURCE_DESCRIPTOR.auth).toEqual({
      kind: 'oauth2',
      pkce: true,
      clientAuth: 'body',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      revocationUrl: 'https://oauth2.googleapis.com/revoke',
      scopes: ['https://www.googleapis.com/auth/drive.readonly', 'openid'],
      extraAuthParams: { access_type: 'offline', prompt: 'consent' },
      defaultClientId: '1027907846009-bsl76vuivvlt8hk4d073emj825tei5kd.apps.googleusercontent.com',
      defaultClientSecret: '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',
    });
    expect(GDRIVE_SOURCE_DESCRIPTOR.http).toEqual({
      signed: ['https://www.googleapis.com'],
      open: ['https://oauth2.googleapis.com'],
    });
    expect(GDRIVE_SOURCE_DESCRIPTOR.capabilities).toEqual({
      folders: true,
      conversations: false,
      labels: false,
      senders: true,
      media: true,
      children: false,
    });
    expect(GDRIVE_SOURCE_DESCRIPTOR.ruleGroupings).toEqual([
      'source',
      'account',
      'folder',
      'person',
      'item',
    ]);
    expect(GDRIVE_SOURCE_DESCRIPTOR.parts).toEqual([
      {
        partId: 'docs',
        displayName: 'Documents',
        recordKind: 'document',
        freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        costModel: { kind: 'free' },
      },
    ]);

    const standIn = createGDriveConnector({ apiBaseUrl: 'https://drive.local.test/drive/v3' });
    expect(standIn.descriptor.http).toEqual({ signed: ['https://drive.local.test'] });
  });

  test('identify resolves lowercased emailAddress and falls back to permissionId', async () => {
    const h1 = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        expect(url.pathname).toBe('/drive/v3/about');
        expect(url.searchParams.get('fields')).toBe('user(emailAddress,displayName,permissionId)');
        return okJson({
          user: {
            emailAddress: 'Alice.Smith@Example.COM',
            displayName: 'Alice Smith',
            permissionId: '1234567890',
          },
        });
      },
    });
    const id1 = await gdriveConnector.identify!(h1.ctx);
    expect(id1).toEqual({
      external_account_id: 'alice.smith@example.com',
      display_name: 'Alice.Smith@Example.COM',
    });

    const h2 = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      httpHandler: () =>
        okJson({
          user: { displayName: 'Domain Member', permissionId: 'PERM-ABC-42' },
        }),
    });
    const id2 = await gdriveConnector.identify!(h2.ctx);
    expect(id2).toEqual({
      external_account_id: 'perm-abc-42',
      display_name: 'Domain Member',
    });

    const h3 = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      httpHandler: () => ({ outcome: 'auth_expired', status: 401, message: 'Token revoked' }),
    });
    await expect(gdriveConnector.identify!(h3.ctx)).rejects.toThrow(/auth_expired/);
  });

  test('initial catch-up records startPageToken, stops on overlap, and resumes after 429', async () => {
    const connector = createGDriveConnector({ pageSize: 5 });
    let page2Attempts = 0;

    const handler = (req: ConnectorHttpRequest): ConnectorHttpResponse => {
      const url = new URL(req.url);
      if (url.pathname === '/drive/v3/changes/startPageToken') {
        return okJson({ startPageToken: 'start-tok-500' });
      }
      if (url.pathname === '/drive/v3/files') {
        expect(url.searchParams.get('q')).toBe('trashed=false');
        expect(url.searchParams.get('orderBy')).toBe('modifiedTime desc');
        const pt = url.searchParams.get('pageToken');
        if (!pt) {
          return okJson({
            nextPageToken: 'files-p2',
            files: [
              {
                id: 'fld-top',
                name: 'Architecture',
                mimeType: 'application/vnd.google-apps.folder',
              },
              {
                id: 'new-doc-1',
                name: 'Spec.txt',
                mimeType: 'text/plain',
                parents: ['fld-top'],
                size: '20',
                modifiedTime: '2026-01-10T01:00:00Z',
              },
              { id: 'known-1', name: 'Old 1.pdf', mimeType: 'application/pdf', size: '100' },
              { id: 'known-2', name: 'Old 2.pdf', mimeType: 'application/pdf', size: '100' },
            ],
          });
        }
        if (pt === 'files-p2') {
          page2Attempts += 1;
          if (page2Attempts === 1) {
            return {
              outcome: 'rate_limited',
              status: 429,
              retryAfterMs: 15_000,
              message: 'User rate limit exceeded',
            };
          }
          return okJson({
            nextPageToken: 'files-p3-should-not-fetch',
            files: [
              // Folder must not reset or increment consecutive known count.
              {
                id: 'fld-sub',
                name: 'Archive',
                mimeType: 'application/vnd.google-apps.folder',
                parents: ['fld-top'],
              },
              { id: 'known-3', name: 'Old 3.pdf', mimeType: 'application/pdf', size: '100' },
              { id: 'known-4', name: 'Old 4.pdf', mimeType: 'application/pdf', size: '100' },
              { id: 'known-5', name: 'Old 5.pdf', mimeType: 'application/pdf', size: '100' },
              { id: 'unreached', name: 'Unreached.pdf', mimeType: 'application/pdf', size: '100' },
            ],
          });
        }
      }
      if (url.pathname === '/drive/v3/files/new-doc-1' && url.searchParams.get('alt') === 'media') {
        return okText('Plain text spec body');
      }
      return {
        outcome: 'item_bad',
        status: 404,
        message: `Unexpected ${url.pathname}${url.search}`,
      };
    };

    const known = new Set(['known-1', 'known-2', 'known-3', 'known-4', 'known-5']);
    const run1 = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      knownExternalIds: known,
      httpHandler: handler,
    });
    const res1 = await connector.sync(run1.ctx);
    expect(res1.outcome).toBe('rate_limited');
    expect(res1.retry_after_ms).toBe(15_000);
    expect(res1.items_emitted).toBe(1);
    expect(run1.emittedBatches[0]!.done).toBe(false);
    const pausedCursor = await run1.ctx.getCursor();
    expect(pausedCursor).toEqual({
      pendingStartPageToken: 'start-tok-500',
      filesPageToken: 'files-p2',
      consecutiveKnown: 2,
    });

    // Resume pass 2: reuses pendingStartPageToken without calling /changes/startPageToken again.
    const run2 = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      initialCursor: pausedCursor,
      knownExternalIds: known,
      httpHandler: handler,
    });
    const res2 = await connector.sync(run2.ctx);
    expect(res2.outcome).toBe('ok');
    expect(res2.items_emitted).toBe(0);
    expect(res2.items_skipped).toBe(3);
    expect(
      run2.httpCalls.some((c) => new URL(c.url).pathname === '/drive/v3/changes/startPageToken'),
    ).toBe(false);
    expect(run2.httpCalls).toHaveLength(1);
    expect(await run2.ctx.getCursor()).toEqual({ pageToken: 'start-tok-500' });
    expect(run2.emittedBatches[0]!.done).toBe(true);
    expect(run2.emittedBatches[0]!.folders).toEqual([
      {
        external_id: 'fld-sub',
        grouping_kind: 'folder',
        name: 'Archive',
        parent_external_id: 'fld-top',
      },
    ]);
  });

  test('incremental changes sync pages nextPageToken, saves newStartPageToken, and emits tombstones', async () => {
    const handle = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      initialCursor: { pageToken: 'chg-10', owner_email: 'owner@example.org' },
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/drive/v3/changes') {
          expect(url.searchParams.get('includeRemoved')).toBe('true');
          expect(url.searchParams.get('spaces')).toBe('drive');
          const tok = url.searchParams.get('pageToken');
          if (tok === 'chg-10') {
            return okJson({
              nextPageToken: 'chg-11',
              changes: [
                {
                  fileId: 'fld-new',
                  removed: false,
                  file: {
                    id: 'fld-new',
                    name: 'Q4 Reports',
                    mimeType: 'application/vnd.google-apps.folder',
                    parents: ['fld-parent'],
                    trashed: false,
                  },
                },
                {
                  fileId: 'fld-trashed',
                  removed: false,
                  file: {
                    id: 'fld-trashed',
                    name: 'Deleted Folder',
                    mimeType: 'application/vnd.google-apps.folder',
                    trashed: true,
                  },
                },
                { fileId: 'file-gone', removed: true },
              ],
            });
          }
          if (tok === 'chg-11') {
            return okJson({
              newStartPageToken: 'chg-25',
              changes: [
                {
                  fileId: 'file-trashed',
                  removed: false,
                  file: {
                    id: 'file-trashed',
                    name: 'Old Budget',
                    mimeType: 'application/vnd.google-apps.spreadsheet',
                    trashed: true,
                  },
                },
                {
                  fileId: 'file-updated',
                  removed: false,
                  file: {
                    id: 'file-updated',
                    name: 'Notes.md',
                    mimeType: 'text/markdown',
                    parents: ['fld-new'],
                    size: '25',
                    modifiedTime: '2026-01-10T05:00:00Z',
                    createdTime: '2026-01-09T01:00:00Z',
                    trashed: false,
                    webViewLink: 'https://drive.google.com/file/d/file-updated/view',
                    owners: [{ displayName: 'Owner', emailAddress: 'owner@example.org' }],
                  },
                },
              ],
            });
          }
        }
        if (
          url.pathname === '/drive/v3/files/file-updated' &&
          url.searchParams.get('alt') === 'media'
        ) {
          return okText('# Updated markdown notes');
        }
        return { outcome: 'item_bad', status: 404, message: `Unexpected ${url.pathname}` };
      },
    });

    const res = await gdriveConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(3);
    expect(handle.emittedBatches).toHaveLength(2);
    expect(handle.emittedBatches[0]!.done).toBe(false);
    expect(handle.emittedBatches[0]!.cursor).toEqual({
      owner_email: 'owner@example.org',
      pageToken: 'chg-11',
    });
    expect(handle.emittedBatches[1]!.done).toBe(true);
    expect(await handle.ctx.getCursor()).toEqual({
      owner_email: 'owner@example.org',
      pageToken: 'chg-25',
    });

    // Folders emitted only as folders; trashed folder does not emit item tombstone.
    const folders = handle.emittedBatches.flatMap((b) => b.folders ?? []);
    expect(folders).toEqual([
      {
        external_id: 'fld-new',
        grouping_kind: 'folder',
        name: 'Q4 Reports',
        parent_external_id: 'fld-parent',
      },
    ]);

    const items = handle.emittedBatches.flatMap((b) => b.items);
    expect(items.find((i) => i.external_id === 'fld-new')).toBeUndefined();
    expect(items.find((i) => i.external_id === 'fld-trashed')).toBeUndefined();

    const gone = items.find((i) => i.external_id === 'file-gone')!;
    expect(gone).toEqual({
      part: 'docs',
      external_id: 'file-gone',
      media_kind: 'document',
      saved_at: Date.UTC(2026, 0, 10),
      status: 'deleted',
    });

    const trashed = items.find((i) => i.external_id === 'file-trashed')!;
    expect(trashed.status).toBe('deleted');
    expect(trashed.media_kind).toBe('document');

    const updated = items.find((i) => i.external_id === 'file-updated')!;
    expect(updated.status).toBe('live');
    expect(updated.body_text).toBe('# Updated markdown notes');
    expect(updated.folder_external_ids).toEqual(['fld-new']);
    expect(updated.sender?.is_from_me).toBe(true);
    expect(updated.sender?.identities[0]).toEqual({
      kind: 'email',
      value_norm: 'owner@example.org',
      display_name: 'Owner',
      name_source: 'profile',
    });
  });

  test('exports Docs/Sheets/Slides, downloads plain text, builds binary attachment_ref, and degrades gracefully on export errors', async () => {
    const handle = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/drive/v3/changes/startPageToken') {
          return okJson({ startPageToken: 'tok-types-1' });
        }
        if (url.pathname === '/drive/v3/files') {
          return okJson({
            files: [
              {
                id: 'gdoc-1',
                name: 'Design Doc',
                mimeType: 'application/vnd.google-apps.document',
                modifiedTime: '2026-01-10T01:00:00Z',
              },
              {
                id: 'gsheet-1',
                name: 'Budget',
                mimeType: 'application/vnd.google-apps.spreadsheet',
                modifiedTime: '2026-01-10T02:00:00Z',
              },
              {
                id: 'gslide-1',
                name: 'Pitch Deck',
                mimeType: 'application/vnd.google-apps.presentation',
                modifiedTime: '2026-01-10T03:00:00Z',
              },
              {
                id: 'gdoc-huge',
                name: 'Massive Export Doc',
                mimeType: 'application/vnd.google-apps.document',
                modifiedTime: '2026-01-10T03:30:00Z',
              },
              {
                id: 'gdoc-bad400',
                name: 'Unexportable Editor Doc',
                mimeType: 'application/vnd.google-apps.presentation',
                modifiedTime: '2026-01-10T03:45:00Z',
              },
              {
                id: 'gform-1',
                name: 'Team Survey',
                mimeType: 'application/vnd.google-apps.form',
                modifiedTime: '2026-01-10T04:00:00Z',
              },
              {
                id: 'gshort-1',
                name: 'Shortcut to Doc',
                mimeType: 'application/vnd.google-apps.shortcut',
                modifiedTime: '2026-01-10T04:15:00Z',
              },
              {
                id: 'json-1',
                name: 'config.json',
                mimeType: 'application/json',
                size: '32',
                modifiedTime: '2026-01-10T05:00:00Z',
                createdTime: '2026-01-09T05:00:00Z',
              },
              {
                id: 'txt-big',
                name: 'large-log.txt',
                mimeType: 'text/plain',
                size: String(3 * 1024 * 1024),
                modifiedTime: '2026-01-10T05:30:00Z',
              },
              {
                id: 'docx-1',
                name: 'Proposal.docx',
                mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                size: '98000',
                modifiedTime: '2026-01-10T05:45:00Z',
              },
              {
                id: 'pdf-1',
                name: 'Contract.pdf',
                mimeType: 'application/pdf',
                size: '250000',
                parents: ['fld-legal'],
                modifiedTime: '2026-01-10T06:00:00Z',
              },
              {
                id: 'img-1',
                name: 'Whiteboard.png',
                mimeType: 'image/png',
                size: '500000',
                modifiedTime: '2026-01-10T07:00:00Z',
              },
              {
                id: 'aud-1',
                name: 'VoiceMemo.mp3',
                mimeType: 'audio/mpeg',
                size: '1500000',
                modifiedTime: '2026-01-10T08:00:00Z',
              },
              {
                id: 'pdf-oversized',
                name: 'GiantScan.pdf',
                mimeType: 'application/pdf',
                size: String(DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES + 1),
                modifiedTime: '2026-01-10T09:00:00Z',
              },
            ],
          });
        }
        if (url.pathname === '/drive/v3/files/gdoc-1/export') {
          expect(url.searchParams.get('mimeType')).toBe('text/plain');
          return okText('Design doc plain text');
        }
        if (url.pathname === '/drive/v3/files/gsheet-1/export') {
          expect(url.searchParams.get('mimeType')).toBe('text/csv');
          return okText('item,amount\nclay,42\n');
        }
        if (url.pathname === '/drive/v3/files/gslide-1/export') {
          expect(url.searchParams.get('mimeType')).toBe('text/plain');
          return okText('Slide 1: Overview');
        }
        if (url.pathname === '/drive/v3/files/gdoc-huge/export') {
          return {
            outcome: 'item_bad',
            status: 403,
            message: 'This file is too large to be exported.',
          };
        }
        if (url.pathname === '/drive/v3/files/gdoc-bad400/export') {
          return {
            outcome: 'item_bad',
            status: 400,
            message: 'Export not supported for this file.',
          };
        }
        if (url.pathname === '/drive/v3/files/json-1' && url.searchParams.get('alt') === 'media') {
          return okText('{"env":"staging","version":2}');
        }
        return {
          outcome: 'item_bad',
          status: 404,
          message: `Unexpected ${url.pathname}${url.search}`,
        };
      },
    });

    const res = await gdriveConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(13); // 14 minus 1 skipped shortcut
    expect(res.items_skipped).toBe(1);

    const byId = new Map(
      handle.emittedBatches.flatMap((b) => b.items).map((i) => [i.external_id, i]),
    );
    expect(byId.get('gdoc-1')?.body_text).toBe('Design doc plain text');
    expect(byId.get('gsheet-1')?.body_text).toBe('item,amount\nclay,42\n');
    expect(byId.get('gslide-1')?.body_text).toBe('Slide 1: Overview');

    // Export 403 too-large and 400 unsupported degrade gracefully to metadata-only without failing sync.
    const huge = byId.get('gdoc-huge')!;
    expect(huge.status).toBe('live');
    expect(huge.title).toBe('Massive Export Doc');
    expect(huge.body_text).toBeNull();
    expect(huge.attachment_ref).toBeUndefined();
    expect(String(huge.metadata?.content_skipped)).toContain('export_403');

    const bad400 = byId.get('gdoc-bad400')!;
    expect(bad400.status).toBe('live');
    expect(bad400.body_text).toBeNull();
    expect(String(bad400.metadata?.content_skipped)).toContain('export_400');

    // Non-exportable Google Form kept metadata-only without calling /export.
    const form = byId.get('gform-1')!;
    expect(form.title).toBe('Team Survey');
    expect(form.body_text).toBeNull();
    expect(form.attachment_ref).toBeUndefined();
    expect(handle.httpCalls.some((c) => c.url.includes('gform-1'))).toBe(false);

    // Shortcut skipped completely.
    expect(byId.has('gshort-1')).toBe(false);

    // Inline JSON downloaded via alt=media with authored_at = modifiedTime, saved_at = createdTime.
    const jsonItem = byId.get('json-1')!;
    expect(jsonItem.body_text).toBe('{"env":"staging","version":2}');
    expect(jsonItem.attachment_ref).toBeUndefined();
    expect(jsonItem.authored_at).toBe(Date.parse('2026-01-10T05:00:00Z'));
    expect(jsonItem.saved_at).toBe(Date.parse('2026-01-09T05:00:00Z'));

    // Plain text > 2 MiB is not downloaded inline; routed via attachment_ref.
    const txtBig = byId.get('txt-big')!;
    expect(txtBig.body_text).toBeNull();
    expect(txtBig.attachment_ref?.url).toBe(
      'https://www.googleapis.com/drive/v3/files/txt-big?alt=media',
    );
    expect(handle.httpCalls.some((c) => c.url.includes('txt-big'))).toBe(false);

    // Office DOCX gets attachment_ref without inline download.
    const docx = byId.get('docx-1')!;
    expect(docx.media_kind).toBe('document');
    expect(docx.attachment_ref).toEqual({
      url: 'https://www.googleapis.com/drive/v3/files/docx-1?alt=media',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filename: 'Proposal.docx',
      size_bytes: 98000,
    });
    expect(handle.httpCalls.some((c) => c.url.includes('docx-1'))).toBe(false);

    // Binary extractable files get attachment_ref without being downloaded during sync.
    const pdf = byId.get('pdf-1')!;
    expect(pdf.media_kind).toBe('document');
    expect(pdf.body_text).toBeNull();
    expect(pdf.folder_external_ids).toEqual(['fld-legal']);
    expect(pdf.attachment_ref).toEqual({
      url: 'https://www.googleapis.com/drive/v3/files/pdf-1?alt=media',
      mime_type: 'application/pdf',
      filename: 'Contract.pdf',
      size_bytes: 250000,
    });
    expect(byId.get('img-1')?.media_kind).toBe('image');
    expect(byId.get('img-1')?.attachment_ref?.url).toBe(
      'https://www.googleapis.com/drive/v3/files/img-1?alt=media',
    );
    expect(byId.get('aud-1')?.media_kind).toBe('audio');
    expect(byId.get('aud-1')?.attachment_ref?.mime_type).toBe('audio/mpeg');
    expect(handle.httpCalls.some((c) => c.url.includes('pdf-1'))).toBe(false);
    expect(handle.httpCalls.some((c) => c.url.includes('img-1'))).toBe(false);
    expect(handle.httpCalls.some((c) => c.url.includes('aud-1'))).toBe(false);

    // Oversized binary omits attachment_ref and marks too_large in metadata.
    const oversized = byId.get('pdf-oversized')!;
    expect(oversized.attachment_ref).toBeUndefined();
    expect(oversized.metadata?.too_large).toBe(true);
  });

  test('propagates auth_expired and rate_limited during export and rejects unsupported part', async () => {
    const unsupported = createScriptedConnectorContext('gdrive', {
      partId: 'unknown',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
    });
    const unsupportedRes = await gdriveConnector.sync(unsupported.ctx);
    expect(unsupportedRes.outcome).toBe('item_bad');
    expect(unsupportedRes.items_emitted).toBe(0);

    const exportAuthFail = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/drive/v3/changes/startPageToken') {
          return okJson({ startPageToken: 'tok-1' });
        }
        if (url.pathname === '/drive/v3/files') {
          return okJson({
            files: [
              {
                id: 'doc-auth',
                name: 'Secret Plan',
                mimeType: 'application/vnd.google-apps.document',
              },
            ],
          });
        }
        return { outcome: 'auth_expired', status: 401, message: 'Access token expired' };
      },
    });
    const authRes = await gdriveConnector.sync(exportAuthFail.ctx);
    expect(authRes.outcome).toBe('auth_expired');
    expect(authRes.items_emitted).toBe(0);

    const exportRateFail = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/drive/v3/changes/startPageToken') {
          return okJson({ startPageToken: 'tok-1' });
        }
        if (url.pathname === '/drive/v3/files') {
          return okJson({
            files: [
              {
                id: 'doc-rate',
                name: 'Busy Doc',
                mimeType: 'application/vnd.google-apps.document',
              },
            ],
          });
        }
        return {
          outcome: 'rate_limited',
          status: 429,
          retryAfterMs: 30_000,
          message: 'Rate limit exceeded',
        };
      },
    });
    const rateRes = await gdriveConnector.sync(exportRateFail.ctx);
    expect(rateRes.outcome).toBe('rate_limited');
    expect(rateRes.retry_after_ms).toBe(30_000);
    expect(rateRes.items_emitted).toBe(0);
  });

  test('Wave 2: expired pageToken (410) resets cleanly, respects folder sync_mode, and records content_hash/rev', async () => {
    const exported: string[] = [];
    const handle = createScriptedConnectorContext('gdrive', {
      partId: 'docs',
      initialCursor: { pageToken: 'tok-expired' },
      knownExternalIds: new Set(['doc-known-1']),
      http: GDRIVE_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/drive/v3/changes') {
          return { outcome: 'item_bad', status: 410, message: 'pageToken expired' };
        }
        if (url.pathname === '/drive/v3/changes/startPageToken') {
          return okJson({ startPageToken: 'tok-fresh-200' });
        }
        if (url.pathname === '/drive/v3/files') {
          return okJson({
            files: [
              {
                id: 'doc-known-1',
                name: 'Edited.pdf',
                mimeType: 'application/pdf',
                parents: ['fld-full'],
                size: '2048',
                md5Checksum: 'abc123md5',
                version: '7',
              },
              {
                id: 'doc-names',
                name: 'ArchiveDoc',
                mimeType: 'application/vnd.google-apps.document',
                parents: ['fld-names'],
              },
              {
                id: 'doc-skip',
                name: 'Ignored.pdf',
                mimeType: 'application/pdf',
                parents: ['fld-skip'],
                size: '1024',
              },
            ],
          });
        }
        if (url.pathname.includes('/export')) {
          exported.push(url.pathname);
          return okText('should not be exported for names_only');
        }
        return { outcome: 'item_bad', status: 404, message: `Unexpected ${url.pathname}` };
      },
    });
    const ctxWithModes = {
      ...handle.ctx,
      getFolderSyncMode: async (id: string) => {
        if (id === 'fld-skip') return 'skip' as const;
        if (id === 'fld-names') return 'names_only' as const;
        if (id === 'fld-full') return 'full' as const;
        return null;
      },
    };
    const res = await gdriveConnector.sync(ctxWithModes);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(2);
    expect(res.items_skipped).toBe(1);
    expect(exported).toHaveLength(0);
    expect(await handle.ctx.getCursor()).toEqual({ pageToken: 'tok-fresh-200' });
    const items = handle.emittedBatches.flatMap((b) => b.items);
    const edited = items.find((i) => i.external_id === 'doc-known-1')!;
    expect(edited.metadata?.content_hash).toBe('abc123md5');
    expect(edited.metadata?.rev).toBe('7');
    expect(edited.attachment_ref).toBeDefined();
    const names = items.find((i) => i.external_id === 'doc-names')!;
    expect(names.body_text).toBeNull();
    expect(names.attachment_ref).toBeUndefined();
  });
});
