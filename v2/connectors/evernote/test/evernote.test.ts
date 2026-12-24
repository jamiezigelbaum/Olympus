import { createHash } from 'node:crypto';
import {
  DEFAULT_LIMITS,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
  type NormalizedBatch,
  type SyncMode,
} from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import {
  createEvernoteConnector,
  EVERNOTE_SOURCE_DESCRIPTOR,
  stripEnmlToText,
} from '../src/index.ts';

interface FakeNote {
  id: string;
  title: string;
  notebookId?: string;
  created: number;
  updated: number;
  body?: string;
  tags?: string[];
  resources?: { name: string; mime: string; bytes: Uint8Array }[];
}

interface FakeNotebook {
  id: string;
  label: string;
  primaryAccess?: string;
}

function md5Hex(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('hex');
}

function createFakeEvernoteHttp(state: {
  notebooks: FakeNotebook[];
  notes: FakeNote[];
  cap?: number;
  sse?: boolean;
  rateLimitGetNoteAt?: number;
  rateLimitSearchNotesAt?: number;
  rateLimitSearchNotebooksAt?: number;
  readOnlyOverride?: Record<string, boolean>;
}) {
  const cap = state.cap ?? 2_000;
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  let getNoteCount = 0;
  let searchNotesCount = 0;
  let searchNotebooksCount = 0;

  const rpcResponse = (id: unknown, result: unknown): ConnectorHttpResponse => {
    const payload = JSON.stringify({ jsonrpc: '2.0', id, result });
    if (state.sse) {
      return {
        outcome: 'ok',
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' },
        bodyText: `event: message\ndata: ${payload}\n\n`,
      };
    }
    return {
      outcome: 'ok',
      status: 200,
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' },
      bodyText: payload,
    };
  };

  const toolJson = (data: Record<string, unknown>) => ({
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  });

  const http = async (req: ConnectorHttpRequest): Promise<ConnectorHttpResponse> => {
    if (req.method === 'GET' && req.url.startsWith('https://storage.googleapis.com/')) {
      const m = /\/file\/([^/]+)\/([0-9a-f]{32})$/.exec(req.url);
      const note = m ? state.notes.find((n) => n.id === m[1]) : undefined;
      const res = note?.resources?.find((r) => md5Hex(r.bytes) === m?.[2]);
      if (!res) return { outcome: 'item_bad', status: 404, message: 'Not found' };
      return {
        outcome: 'ok',
        status: 200,
        headers: { 'content-type': res.mime },
        bodyText: Buffer.from(res.bytes).toString('utf8'),
        bodyBytes: res.bytes,
      };
    }

    const msg = JSON.parse(String(req.body ?? '{}')) as {
      id?: unknown;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (msg.method === 'initialize') {
      return rpcResponse(msg.id, { protocolVersion: '2025-03-26', capabilities: { tools: {} } });
    }
    if (msg.method === 'notifications/initialized') {
      return { outcome: 'ok', status: 202, headers: {}, bodyText: '' };
    }
    if (msg.method === 'tools/list') {
      return rpcResponse(msg.id, {
        tools: ['search_notes', 'search_notebooks', 'get_note', 'get_attachment'].map((name) => ({
          name,
          annotations: { readOnlyHint: state.readOnlyOverride?.[name] ?? true },
        })),
      });
    }
    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      calls.push({ tool: name, args });

      if (name === 'search_notebooks') {
        searchNotebooksCount += 1;
        if (
          state.rateLimitSearchNotebooksAt !== undefined &&
          searchNotebooksCount >= state.rateLimitSearchNotebooksAt
        ) {
          return {
            outcome: 'rate_limited',
            status: 429,
            retryAfterMs: 30_000,
            message: 'Too many notebook searches',
          };
        }
        const q = String(args.query ?? '').toLowerCase();
        const matching = state.notebooks.filter((b) => b.label.toLowerCase().includes(q));
        const max = Math.min(Number(args.maxResults ?? 100), 100);
        return rpcResponse(
          msg.id,
          toolJson({
            hits: matching.slice(0, max).map((b) => ({
              notebookId: b.id,
              label: b.label,
              searchFilter: `nbGuid:"${b.id}"`,
              primaryAccess: b.primaryAccess ?? 'OWNED',
            })),
            totalResultCount: matching.length,
          }),
        );
      }

      if (name === 'search_notes') {
        searchNotesCount += 1;
        if (
          state.rateLimitSearchNotesAt !== undefined &&
          searchNotesCount >= state.rateLimitSearchNotesAt
        ) {
          return {
            outcome: 'rate_limited',
            status: 429,
            retryAfterMs: 15_000,
            message: 'Too many note searches',
          };
        }
        const q = String(args.query ?? '');
        const startIndex = Number(args.startIndex ?? 0);
        const max = Math.min(Number(args.maxResults ?? 100), 100);
        let list = [...state.notes];
        const nbMatch = /nbGuid:"([^"]+)"/.exec(q);
        if (nbMatch) list = list.filter((n) => n.notebookId === nbMatch[1]);
        for (const m of q.matchAll(/(-?)created:(\d{8})T(\d{2})(\d{2})(\d{2})Z/g)) {
          const d = m[2]!;
          const at =
            Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) +
            (+m[3]! * 3600 + +m[4]! * 60 + +m[5]!) * 1000;
          list = list.filter((n) => (m[1] ? n.created < at : n.created >= at));
        }
        list.sort((a, b) => a.created - b.created);
        if (startIndex >= cap) {
          return rpcResponse(msg.id, toolJson({ hits: [], totalResultCount: 0 }));
        }
        const slice = list.slice(startIndex, Math.min(cap, startIndex + max));
        return rpcResponse(
          msg.id,
          toolJson({
            hits: slice.map((n) => ({
              noteId: n.id,
              title: n.title,
              updatedAt: new Date(n.updated).toISOString(),
            })),
            totalResultCount: list.length,
          }),
        );
      }

      if (name === 'get_note') {
        getNoteCount += 1;
        if (state.rateLimitGetNoteAt !== undefined && getNoteCount >= state.rateLimitGetNoteAt) {
          return {
            outcome: 'rate_limited',
            status: 429,
            retryAfterMs: 12_000,
            message: 'Too many requests',
          };
        }
        const note = state.notes.find((n) => n.id === args.noteId);
        if (!note) {
          return rpcResponse(msg.id, {
            isError: true,
            content: [{ type: 'text', text: 'Note not found.' }],
          });
        }
        return rpcResponse(
          msg.id,
          toolJson({
            id: note.id,
            title: note.title,
            ...(note.notebookId ? { notebookId: note.notebookId } : {}),
            created: new Date(note.created).toISOString(),
            updated: new Date(note.updated).toISOString(),
            content: `<en-note><div>${note.body ?? ''}</div></en-note>`,
            tags: (note.tags ?? []).map((t) => ({ name: t })),
            resources: (note.resources ?? []).map((r) => ({
              hash: md5Hex(r.bytes),
              mime: r.mime,
              name: r.name,
              sizeBytes: r.bytes.byteLength,
            })),
          }),
        );
      }

      if (name === 'get_attachment') {
        const note = state.notes.find((n) => n.id === args.noteId);
        const res = note?.resources?.find((r) => md5Hex(r.bytes) === args.hash);
        if (!note || !res) {
          return rpcResponse(msg.id, {
            isError: true,
            content: [{ type: 'text', text: 'Attachment not found.' }],
          });
        }
        return rpcResponse(
          msg.id,
          toolJson({
            downloadUrl: `https://storage.googleapis.com/file/${note.id}/${args.hash}`,
            mimeType: res.mime,
            filename: res.name,
          }),
        );
      }
    }
    return { outcome: 'item_bad', status: 400, message: 'Unexpected RPC' };
  };

  return { http, calls };
}

describe('@olympus/connector-evernote (MCP OAuth 2.1 + PKCE + DCR)', () => {
  test('declares OAuth 2.1 + PKCE + DCR auth and strips ENML cleanly', () => {
    expect(EVERNOTE_SOURCE_DESCRIPTOR.auth.kind).toBe('oauth2');
    if (EVERNOTE_SOURCE_DESCRIPTOR.auth.kind === 'oauth2') {
      expect(EVERNOTE_SOURCE_DESCRIPTOR.auth.dcr).toBe(true);
      expect(EVERNOTE_SOURCE_DESCRIPTOR.auth.pkce).toBe(true);
      expect(EVERNOTE_SOURCE_DESCRIPTOR.auth.clientAuth).toBe('none');
      expect(EVERNOTE_SOURCE_DESCRIPTOR.auth.scopes).toEqual(['read']);
      expect(EVERNOTE_SOURCE_DESCRIPTOR.auth.registrationUrl).toBe(
        'https://accounts.evernote.com/auth/register',
      );
      expect(EVERNOTE_SOURCE_DESCRIPTOR.auth.resource).toBe('https://mcp.evernote.com');
    }
    expect(
      stripEnmlToText('<en-note><div>Hello &amp; <b>world</b></div><p>Line 2</p></en-note>'),
    ).toBe('Hello & world\nLine 2');
  });

  test('syncs owned notebooks, notes, attachments, sync modes, shared exclusion, incremental cursor, deletions, and fetchOriginal over SSE', async () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.4 sample');
    const state = {
      notebooks: [
        { id: 'nb-owned', label: 'Research', primaryAccess: 'OWNED' },
        { id: 'nb-names', label: 'Titles Only', primaryAccess: 'OWNED' },
        { id: 'nb-skip', label: 'Skipped', primaryAccess: 'OWNED' },
        { id: 'nb-shared', label: 'Shared Team', primaryAccess: 'READ_ONLY' },
      ],
      notes: [
        {
          id: 'note-1',
          title: 'Field Notes',
          notebookId: 'nb-owned',
          created: 1_700_000_000_000,
          updated: 1_700_000_001_000,
          body: 'Key finding',
          tags: ['science'],
          resources: [{ name: 'paper.pdf', mime: 'application/pdf', bytes: pdfBytes }],
        },
        {
          id: 'note-names',
          title: 'Just a Title',
          notebookId: 'nb-names',
          created: 1_700_000_002_000,
          updated: 1_700_000_002_000,
          body: 'Should never be read',
        },
        {
          id: 'note-skip',
          title: 'Skip Me',
          notebookId: 'nb-skip',
          created: 1_700_000_003_000,
          updated: 1_700_000_003_000,
          body: 'Should never be read',
        },
        {
          id: 'note-shared',
          title: 'Shared Note',
          created: 1_700_000_004_000,
          updated: 1_700_000_004_000,
          body: 'Shared with me',
        },
      ] as FakeNote[],
      sse: true,
    };

    const fake = createFakeEvernoteHttp(state);
    const conn = createEvernoteConnector();
    const modes: Record<string, SyncMode> = {
      'nb-owned': 'full',
      'nb-names': 'names_only',
      'nb-skip': 'skip',
    };
    const batches: NormalizedBatch[] = [];
    let cursor: Record<string, unknown> = {};

    const ctxBase = {
      sourceId: 'evernote',
      accountId: 'acct-en',
      partId: 'notes',
      limits: DEFAULT_LIMITS,
      signal: new AbortController().signal,
      nowMs: () => 1_700_000_100_000,
      getCursor: async () => cursor,
      isKnownExternalId: async () => false,
      getFolderSyncMode: async (id: string) => modes[id] ?? null,
      http: fake.http,
      emit: async (b: NormalizedBatch) => {
        batches.push(b);
        if (b.cursor) cursor = b.cursor as Record<string, unknown>;
        return { accepted: b.items.length };
      },
    };

    const idRes = await conn.identify!(ctxBase);
    expect(idRes.display_name).toBe('Evernote');

    const res = await conn.sync(ctxBase);
    expect(res.outcome).toBe('ok');

    // Only owned notebooks emitted as folders.
    const folders = batches.flatMap((b) => b.folders ?? []);
    expect(folders.map((f) => f.external_id)).toEqual(['nb-owned', 'nb-names', 'nb-skip']);

    // Only note-1 called get_note (names_only, skip, and shared never called get_note).
    const readIds = fake.calls.filter((c) => c.tool === 'get_note').map((c) => c.args.noteId);
    expect(readIds).toEqual(['note-1']);

    const items = batches.flatMap((b) => b.items);
    const noteItem = items.find((i) => i.external_id === 'note-1');
    expect(noteItem?.body_text).toContain('Key finding');
    expect(noteItem?.body_text).toContain('Tags: science');
    expect(noteItem?.folder_external_ids).toEqual(['nb-owned']);

    const attachItem = items.find((i) => i.parent_external_id === 'note-1');
    expect(attachItem?.title).toBe('paper.pdf');

    const namesItem = items.find((i) => i.external_id === 'note-names');
    expect(namesItem?.title).toBe('Just a Title');
    expect(namesItem?.body_text).toBeNull();

    expect(items.find((i) => i.external_id === 'note-skip')).toBeUndefined();
    expect(items.find((i) => i.external_id === 'note-shared')).toBeUndefined();

    // fetchOriginal downloads and verifies MD5.
    const fetched = await conn.fetchOriginal!(ctxBase, {
      external_id: attachItem!.external_id,
      parent_external_id: 'note-1',
      part: 'notes',
      media_kind: 'document',
      title: 'paper.pdf',
      metadata_json: JSON.stringify(attachItem!.metadata),
    });
    expect(fetched?.filename).toBe('paper.pdf');
    expect(fetched?.mime_type).toBe('application/pdf');
    expect(Buffer.from(fetched!.bytes).toString('utf8')).toBe('%PDF-1.4 sample');

    // Second pass with no changes reads zero notes.
    fake.calls.length = 0;
    batches.length = 0;
    const res2 = await conn.sync(ctxBase);
    expect(res2.outcome).toBe('ok');
    expect(fake.calls.filter((c) => c.tool === 'get_note')).toEqual([]);
    expect(batches.flatMap((b) => b.items)).toEqual([]);

    // Deleting note-1 retires both the note and its child attachment.
    state.notes = state.notes.filter((n) => n.id !== 'note-1');
    batches.length = 0;
    const res3 = await conn.sync(ctxBase);
    expect(res3.outcome).toBe('ok');
    const retired = batches.flatMap((b) => b.items).filter((i) => i.status === 'deleted');
    expect(retired.map((i) => i.external_id).sort()).toEqual(
      ['note-1', attachItem!.external_id].sort(),
    );
  });

  test('splits search_notes by date when exceeding cap and preserves retry_after_ms on rate limit', async () => {
    const state = {
      notebooks: [{ id: 'nb-1', label: 'Big' }],
      notes: [
        {
          id: 'n1',
          title: 'One',
          notebookId: 'nb-1',
          created: Date.UTC(2024, 0, 10),
          updated: Date.UTC(2024, 0, 10),
          body: 'A',
        },
        {
          id: 'n2',
          title: 'Two',
          notebookId: 'nb-1',
          created: Date.UTC(2024, 6, 10),
          updated: Date.UTC(2024, 6, 10),
          body: 'B',
        },
        {
          id: 'n3',
          title: 'Three',
          notebookId: 'nb-1',
          created: Date.UTC(2025, 2, 10),
          updated: Date.UTC(2025, 2, 10),
          body: 'C',
        },
      ],
      cap: 2,
      rateLimitGetNoteAt: 2,
    };
    const fake = createFakeEvernoteHttp(state);
    const conn = createEvernoteConnector({ searchCap: 2 });
    let cursor: Record<string, unknown> = {};
    const batches: NormalizedBatch[] = [];

    const res = await conn.sync({
      sourceId: 'evernote',
      accountId: 'acct-en2',
      partId: 'notes',
      limits: { ...DEFAULT_LIMITS, PUSH_BATCH_MAX_ITEMS: 2 },
      signal: new AbortController().signal,
      nowMs: () => Date.UTC(2026, 0, 1),
      getCursor: async () => cursor,
      isKnownExternalId: async () => false,
      http: fake.http,
      emit: async (b) => {
        batches.push(b);
        if (b.cursor) cursor = b.cursor as Record<string, unknown>;
        return { accepted: b.items.length };
      },
    });

    expect(res.outcome).toBe('rate_limited');
    expect(res.retry_after_ms).toBe(12_000);
    // First note was saved before rate limit on note 2.
    expect(batches.flatMap((b) => b.items).map((i) => i.external_id)).toEqual(['n1']);
    expect(Object.keys((cursor.notes as Record<string, unknown>) ?? {})).toContain('n1');
  });

  test('refuses to call tools that do not declare readOnlyHint=true', async () => {
    const fake = createFakeEvernoteHttp({
      notebooks: [{ id: 'nb-1', label: 'A' }],
      notes: [],
      readOnlyOverride: { search_notebooks: false },
    });
    const conn = createEvernoteConnector();
    const res = await conn.sync({
      sourceId: 'evernote',
      accountId: 'acct-en3',
      partId: 'notes',
      limits: DEFAULT_LIMITS,
      signal: new AbortController().signal,
      nowMs: () => 1_700_000_000_000,
      getCursor: async () => ({}),
      isKnownExternalId: async () => false,
      http: fake.http,
      emit: async () => ({ accepted: 0 }),
    });
    expect(res.outcome).toBe('item_bad');
    expect(res.message).toContain('not read-only');
  });

  test('emits owned notebook folders before note listing and resumes across mid-pass rate limits without listing skipped notebooks', async () => {
    const state = {
      notebooks: [
        { id: 'nb-a', label: 'Client A', primaryAccess: 'OWNED' },
        { id: 'nb-skip', label: 'Archive Skip', primaryAccess: 'OWNED' },
        { id: 'nb-b', label: 'Client B', primaryAccess: 'OWNED' },
      ],
      notes: [
        {
          id: 'na-1',
          title: 'Alpha',
          notebookId: 'nb-a',
          created: 1_700_000_000_000,
          updated: 1_700_000_000_000,
          body: 'Note A',
        },
        {
          id: 'ns-1',
          title: 'Skipped',
          notebookId: 'nb-skip',
          created: 1_700_000_001_000,
          updated: 1_700_000_001_000,
          body: 'Should never be listed or read',
        },
        {
          id: 'nb-1',
          title: 'Beta',
          notebookId: 'nb-b',
          created: 1_700_000_002_000,
          updated: 1_700_000_002_000,
          body: 'Note B',
        },
      ] as FakeNote[],
      rateLimitSearchNotesAt: 2 as number | undefined,
    };

    const fake = createFakeEvernoteHttp(state);
    const conn = createEvernoteConnector();
    const modes: Record<string, SyncMode> = { 'nb-skip': 'skip' };
    const batches: NormalizedBatch[] = [];
    let cursor: Record<string, unknown> = {};

    const ctx = {
      sourceId: 'evernote',
      accountId: 'acct-en4',
      partId: 'notes',
      limits: DEFAULT_LIMITS,
      signal: new AbortController().signal,
      nowMs: () => 1_700_000_100_000,
      getCursor: async () => cursor,
      isKnownExternalId: async () => false,
      getFolderSyncMode: async (id: string) => modes[id] ?? null,
      http: fake.http,
      emit: async (b: NormalizedBatch) => {
        batches.push(b);
        if (b.cursor) cursor = b.cursor as Record<string, unknown>;
        return { accepted: b.items.length };
      },
    };

    // Pass 1: notebook listing succeeds, nb-a syncs, nb-skip is skipped (0 search_notes calls),
    // and nb-b hits 429 during search_notes. All owned notebook folders still arrive immediately.
    const r1 = await conn.sync(ctx);
    expect(r1.outcome).toBe('rate_limited');
    expect(r1.retry_after_ms).toBe(15_000);
    const folders = batches.flatMap((b) => b.folders ?? []);
    expect(folders.map((f) => f.external_id)).toEqual(['nb-a', 'nb-skip', 'nb-b']);
    expect(batches.flatMap((b) => b.items).map((i) => i.external_id)).toEqual(['na-1']);
    expect(
      fake.calls.some(
        (c) => c.tool === 'search_notes' && String(c.args.query ?? '').includes('nb-skip'),
      ),
    ).toBe(false);
    expect(cursor.pass_done_notebooks).toEqual(['nb-a', 'nb-skip']);

    // Pass 2: clear rate limit and resume. Already-done nb-a is not re-listed; nb-b finishes.
    state.rateLimitSearchNotesAt = undefined;
    fake.calls.length = 0;
    batches.length = 0;
    const r2 = await conn.sync(ctx);
    expect(r2.outcome).toBe('ok');
    expect(
      fake.calls.filter((c) => c.tool === 'search_notes').map((c) => String(c.args.query ?? '')),
    ).toEqual(['nbGuid:"nb-b"']);
    expect(batches.flatMap((b) => b.items).map((i) => i.external_id)).toEqual(['nb-1']);
    expect(cursor.pass_done_notebooks).toBeUndefined();
  });

  test('emits partial notebooks discovered before a rate limit during >100-notebook fan-out', async () => {
    const notebooks: FakeNotebook[] = Array.from({ length: 105 }, (_, i) => ({
      id: `nb-${String(i).padStart(3, '0')}`,
      label: `Notebook ${String(i).padStart(3, '0')}`,
      primaryAccess: 'OWNED',
    }));
    const fake = createFakeEvernoteHttp({
      notebooks,
      notes: [],
      rateLimitSearchNotebooksAt: 2,
    });
    const conn = createEvernoteConnector();
    const batches: NormalizedBatch[] = [];
    let cursor: Record<string, unknown> = {};

    const res = await conn.sync({
      sourceId: 'evernote',
      accountId: 'acct-en5',
      partId: 'notes',
      limits: DEFAULT_LIMITS,
      signal: new AbortController().signal,
      nowMs: () => 1_700_000_100_000,
      getCursor: async () => cursor,
      isKnownExternalId: async () => false,
      http: fake.http,
      emit: async (b) => {
        batches.push(b);
        if (b.cursor) cursor = b.cursor as Record<string, unknown>;
        return { accepted: b.items.length };
      },
    });
    expect(res.outcome).toBe('rate_limited');
    expect(batches.flatMap((b) => b.folders ?? []).length).toBe(100);
    expect(Object.keys((cursor.notebooks as Record<string, unknown>) ?? {}).length).toBe(100);
  });
});
