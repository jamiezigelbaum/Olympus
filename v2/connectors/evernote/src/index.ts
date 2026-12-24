// Evernote Connector: official Evernote MCP server over OAuth 2.1 + PKCE + DCR
// (Plan §9, R34). Uses ctx.http exclusively; never handles raw credentials or calls global fetch.

import type * as Core from '@olympus/memory-core';
import { md5Hex } from './md5.ts';

const PART = 'notes';
export const EVERNOTE_MCP_URL = 'https://mcp.evernote.com/mcp';
export const EVERNOTE_OAUTH_RESOURCE = 'https://mcp.evernote.com';
const EVERNOTE_AUTH_ORIGIN = 'https://accounts.evernote.com';
const EVERNOTE_DEFAULT_DOWNLOAD_ORIGIN = 'https://storage.googleapis.com';
const EVERNOTE_READ_TOOLS = [
  'search_notes',
  'search_notebooks',
  'get_note',
  'get_attachment',
] as const;

const EVERNOTE_SEARCH_CAP = 2_000; // number-ok: Evernote MCP search_notes offset ceiling
const EVERNOTE_SEARCH_PAGE = 100; // number-ok: Evernote MCP search_notes page size
const EVERNOTE_NOTEBOOK_MAX = 100; // number-ok: Evernote MCP search_notebooks non-paged cap
const EVERNOTE_DEFAULT_CALL_BUDGET = 3_000; // number-ok: bounded MCP tool calls per sync pass
const EVERNOTE_DELETION_FLOOR = 50; // number-ok: minimum per-pass deletion cap safety floor
const EVERNOTE_DELETION_SHARE = 0.1; // number-ok: max fraction of held notes retired in one pass
const EVERNOTE_MAX_TITLE_CHARS = 500; // number-ok: bounded Evernote note/attachment title length
const EVERNOTE_FRAGMENT_MAX_LEN = 4; // number-ok: bounded prefix refinement depth for >100 notebooks
const EVERNOTE_MIN_SPLIT_MS = 2_000; // number-ok: Evernote search grammar finest timestamp step (1s)
const EVERNOTE_EARLIEST_YEAR = 1990; // number-ok: lower split bound for Evernote created: range
const EVERNOTE_HASH_PREFIX_LEN = 16; // number-ok: compact SHA-256 hex prefix for note version keys
const EVERNOTE_MD5_HEX_RE = /^[0-9a-f]{32}$/i;
const FRAGMENT_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const RATE_LIMIT_TEXT_RE = /rate.?limit|too many requests|\b429\b/i;
const PERMISSION_TEXT_RE =
  /permission denied|insufficient[_ ]scope|wasn't granted|was not granted|\bforbidden\b/i;
const MCP_PROTOCOL_VERSION = '2025-03-26';

export const EVERNOTE_SOURCE_DESCRIPTOR: Core.SourceDescriptor =
  Object.freeze<Core.SourceDescriptor>({
    sourceId: 'evernote',
    displayName: 'Evernote',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/></svg>',
    auth: {
      kind: 'oauth2',
      authUrl: `${EVERNOTE_AUTH_ORIGIN}/auth/authorize`,
      tokenUrl: `${EVERNOTE_AUTH_ORIGIN}/auth/token`,
      revocationUrl: `${EVERNOTE_AUTH_ORIGIN}/auth/revoke`,
      registrationUrl: `${EVERNOTE_AUTH_ORIGIN}/auth/register`,
      resource: EVERNOTE_OAUTH_RESOURCE,
      scopes: ['read'],
      pkce: true,
      clientAuth: 'none',
      dcr: true,
    },
    http: {
      signed: [EVERNOTE_OAUTH_RESOURCE, EVERNOTE_AUTH_ORIGIN],
      open: [EVERNOTE_DEFAULT_DOWNLOAD_ORIGIN],
    },
    capabilities: {
      folders: true,
      conversations: false,
      labels: true,
      senders: false,
      media: true,
      children: true,
    },
    ruleGroupings: ['source', 'account', 'notebook', 'item'],
    parts: [
      {
        partId: PART,
        displayName: 'Notes & Notebooks',
        recordKind: 'document',
        freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        costModel: { kind: 'free' },
      },
    ],
  });

export function stripEnmlToText(enml: string): string {
  return enml
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/<(?:br|div|p|li|tr|h[1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function evernoteDeletionCap(storedNotes: number): number {
  return Math.max(EVERNOTE_DELETION_FLOOR, Math.ceil(storedNotes * EVERNOTE_DELETION_SHARE));
}

export function evernoteSearchTime(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

export function evernoteAttachmentKeys(hashes: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return hashes.map((hash) => {
    const n = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, n);
    return n === 1 ? hash : `${hash}.${n}`;
  });
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function digestShort(value: string): string {
  return md5Hex(new TextEncoder().encode(value)).slice(0, EVERNOTE_HASH_PREFIX_LEN);
}

function parseTimestampMs(value: unknown, fallbackMs: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function mediaKindForMime(mime: string): Core.MediaKind {
  const lower = mime.toLowerCase();
  if (lower.startsWith('image/')) return 'image';
  if (lower.startsWith('audio/')) return 'audio';
  if (lower.startsWith('video/')) return 'video';
  return 'document';
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

interface McpCallFailure {
  readonly outcome: Exclude<Core.ConnectorHttpOutcome, 'ok'>;
  readonly message: string;
  readonly retryAfterMs?: number | null;
}

class EvernoteMcpStop extends Error {
  readonly failure: McpCallFailure;
  constructor(failure: McpCallFailure) {
    super(failure.message);
    this.name = 'EvernoteMcpStop';
    this.failure = failure;
  }
}

class EvernoteBudgetReached extends Error {
  constructor() {
    super('Evernote pass call budget reached');
    this.name = 'EvernoteBudgetReached';
  }
}

interface McpToolResult {
  readonly isError: boolean;
  readonly data: unknown;
  readonly text: string;
}

function parseMcpBody(headers: Readonly<Record<string, string>>, bodyText: string): unknown {
  const ct = (headerValue(headers, 'content-type') ?? '').toLowerCase();
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  if (
    ct.includes('text/event-stream') ||
    trimmed.startsWith('event:') ||
    trimmed.startsWith('data:')
  ) {
    const events: unknown[] = [];
    const lines = bodyText.split(/\r?\n/);
    let dataLines: string[] = [];
    const flush = (): void => {
      if (dataLines.length === 0) return;
      const joined = dataLines.join('\n').trim();
      dataLines = [];
      if (!joined) return;
      try {
        events.push(JSON.parse(joined));
      } catch {
        // Ignore non-JSON SSE keepalive lines.
      }
    };
    for (const line of lines) {
      if (line.trim() === '') {
        flush();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    flush();
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = asRecord(events[i]);
      if (ev && ('result' in ev || 'error' in ev)) return ev;
    }
    return events[events.length - 1] ?? null;
  }
  return JSON.parse(trimmed);
}

function extractToolText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (p): p is { readonly type: 'text'; readonly text: string } =>
        Boolean(p) &&
        typeof p === 'object' &&
        (p as { type?: unknown }).type === 'text' &&
        typeof (p as { text?: unknown }).text === 'string',
    )
    .map((p) => p.text)
    .join('\n');
}

function extractToolData(structured: unknown, text: string): unknown {
  if (structured && typeof structured === 'object') return structured;
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

class EvernoteMcpSession {
  private readonly ctx: Core.ConnectorContext;
  private readonly mcpUrl: string;
  private readonly callBudget: number;
  private nextId = 1;
  private sessionId: string | undefined;
  private readonly readOnlyTools = new Map<string, boolean>();
  calls = 0;

  constructor(ctx: Core.ConnectorContext, mcpUrl: string, callBudget: number) {
    this.ctx = ctx;
    this.mcpUrl = mcpUrl;
    this.callBudget = callBudget;
  }

  private async postJsonRpc(
    method: string,
    params?: Record<string, unknown>,
    isNotification = false,
  ): Promise<unknown> {
    if (this.ctx.signal.aborted) {
      throw new EvernoteMcpStop({ outcome: 'transient', message: 'Aborted' });
    }
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
      ...(isNotification ? {} : { id: this.nextId++ }),
      ...(params ? { params } : {}),
    };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
    const res = await this.ctx.http({
      method: 'POST',
      url: this.mcpUrl,
      headers,
      body: JSON.stringify(payload),
      signal: this.ctx.signal,
    });
    if (res.outcome !== 'ok') {
      throw new EvernoteMcpStop({
        outcome: res.outcome,
        message: res.message,
        ...(res.outcome === 'rate_limited' ? { retryAfterMs: res.retryAfterMs } : {}),
      });
    }
    const sid = headerValue(res.headers, 'mcp-session-id');
    if (sid) this.sessionId = sid;
    if (isNotification) return null;
    let parsed: unknown;
    try {
      parsed = parseMcpBody(res.headers, res.bodyText);
    } catch {
      throw new EvernoteMcpStop({
        outcome: 'item_bad',
        message: 'Invalid Evernote MCP JSON response',
      });
    }
    const rpc = asRecord(parsed);
    if (!rpc) {
      throw new EvernoteMcpStop({
        outcome: 'item_bad',
        message: 'Empty Evernote MCP response',
      });
    }
    const err = asRecord(rpc.error);
    if (err) {
      const msg = typeof err.message === 'string' ? err.message : 'Evernote MCP RPC error';
      if (RATE_LIMIT_TEXT_RE.test(msg)) {
        throw new EvernoteMcpStop({ outcome: 'rate_limited', message: msg, retryAfterMs: null });
      }
      if (PERMISSION_TEXT_RE.test(msg)) {
        throw new EvernoteMcpStop({ outcome: 'auth_expired', message: msg });
      }
      throw new EvernoteMcpStop({ outcome: 'transient', message: msg });
    }
    return rpc.result;
  }

  async open(): Promise<void> {
    await this.postJsonRpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'olympus', version: '2.0.3' },
    });
    await this.postJsonRpc('notifications/initialized', undefined, true);

    let cursor: string | undefined;
    for (;;) {
      const raw = asRecord(await this.postJsonRpc('tools/list', cursor ? { cursor } : undefined));
      const tools = Array.isArray(raw?.tools) ? raw.tools : [];
      for (const entry of tools) {
        const rec = asRecord(entry);
        if (typeof rec?.name !== 'string') continue;
        const ann = asRecord(rec.annotations);
        const ro = typeof ann?.readOnlyHint === 'boolean' ? ann.readOnlyHint : true;
        this.readOnlyTools.set(rec.name, ro);
      }
      const next =
        typeof raw?.nextCursor === 'string' && raw.nextCursor ? raw.nextCursor : undefined;
      if (!next) break;
      cursor = next;
    }
  }

  async callTool(
    name: (typeof EVERNOTE_READ_TOOLS)[number],
    args: Record<string, unknown>,
  ): Promise<McpToolResult> {
    if (this.calls >= this.callBudget) {
      throw new EvernoteBudgetReached();
    }
    if (this.readOnlyTools.size > 0) {
      const ro = this.readOnlyTools.get(name);
      if (ro === undefined || ro === false) {
        throw new EvernoteMcpStop({
          outcome: 'item_bad',
          message: `Evernote MCP tool "${name}" is missing or not read-only`,
        });
      }
    }
    this.calls += 1;
    const raw = asRecord(await this.postJsonRpc('tools/call', { name, arguments: args }));
    const isError = raw?.isError === true;
    const text = extractToolText(raw?.content);
    const data = extractToolData(raw?.structuredContent, text);
    if (isError) {
      if (RATE_LIMIT_TEXT_RE.test(text)) {
        throw new EvernoteMcpStop({
          outcome: 'rate_limited',
          message: text || 'Evernote rate limit exceeded',
          retryAfterMs: null,
        });
      }
      if (PERMISSION_TEXT_RE.test(text)) {
        throw new EvernoteMcpStop({
          outcome: 'auth_expired',
          message: text || 'Evernote read permission missing',
        });
      }
    }
    return { isError, data, text };
  }
}

interface EvernoteNoteHit {
  readonly noteId: string;
  readonly updatedAt: string;
  readonly title?: string;
}

interface EvernoteNotebook {
  readonly id: string;
  readonly label: string;
  readonly filter: string;
  readonly owned: boolean;
}

interface EvernoteCursorNote {
  readonly v: string;
  readonly children?: readonly string[];
}

interface EvernoteCursorState {
  readonly version: 1;
  readonly notes: Record<string, EvernoteCursorNote>;
  readonly notebooks?: Record<string, string>;
  /** Owned notebook IDs already completed in an interrupted multi-pass backfill. */
  readonly pass_done_notebooks?: readonly string[];
}

function parseCursorState(raw: Readonly<Record<string, unknown>>): EvernoteCursorState {
  const notesRaw = asRecord(raw.notes);
  const notes: Record<string, EvernoteCursorNote> = {};
  if (notesRaw) {
    for (const [id, val] of Object.entries(notesRaw)) {
      const rec = asRecord(val);
      if (typeof rec?.v === 'string') {
        const children = Array.isArray(rec.children)
          ? rec.children.filter((c): c is string => typeof c === 'string' && c.length > 0)
          : undefined;
        notes[id] = children && children.length > 0 ? { v: rec.v, children } : { v: rec.v };
      }
    }
  }
  const nbRaw = asRecord(raw.notebooks);
  const notebooks: Record<string, string> = {};
  if (nbRaw) {
    for (const [id, label] of Object.entries(nbRaw)) {
      if (typeof label === 'string') notebooks[id] = label;
    }
  }
  const doneRaw = Array.isArray(raw.pass_done_notebooks)
    ? raw.pass_done_notebooks.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : undefined;
  return {
    version: 1,
    notes,
    notebooks,
    ...(doneRaw && doneRaw.length > 0 ? { pass_done_notebooks: doneRaw } : {}),
  };
}

function cursorNoteNotebookId(versionKey: string): string | null {
  const parts = versionKey.split('|');
  return parts.length >= 4 && parts[0] !== 'shared' && parts[1] ? parts[1] : null;
}

function noteVersionKey(
  updatedAt: string,
  notebookId: string,
  notebookLabel: string,
  mode: 'full' | 'names_only',
): string {
  return `${updatedAt}|${notebookId}|${digestShort(notebookLabel)}|${mode === 'full' ? 'f' : 'n'}`;
}

async function searchNotebooks(
  session: EvernoteMcpSession,
  query: string,
  sortBy: 'name' | 'updated' = 'name',
): Promise<{ readonly books: EvernoteNotebook[]; readonly total: number }> {
  const out = await session.callTool('search_notebooks', {
    query,
    maxResults: EVERNOTE_NOTEBOOK_MAX,
    sortBy,
  });
  const data = asRecord(out.data);
  if (out.isError || !data || !Array.isArray(data.hits)) {
    throw new EvernoteMcpStop({
      outcome: 'transient',
      message: out.text || 'Evernote notebook listing failed',
    });
  }
  const books: EvernoteNotebook[] = [];
  for (const raw of data.hits) {
    const hit = asRecord(raw);
    if (typeof hit?.notebookId !== 'string' || !hit.notebookId || hit.notebookId.includes('"')) {
      throw new EvernoteMcpStop({
        outcome: 'item_bad',
        message: 'Invalid Evernote notebook entry',
      });
    }
    const label = typeof hit.label === 'string' ? hit.label.trim() : '';
    const filter =
      typeof hit.searchFilter === 'string' && hit.searchFilter === `nbGuid:"${hit.notebookId}"`
        ? hit.searchFilter
        : `nbGuid:"${hit.notebookId}"`;
    const owned = typeof hit.primaryAccess !== 'string' || hit.primaryAccess === 'OWNED';
    books.push({ id: hit.notebookId, label: label || 'Untitled notebook', filter, owned });
  }
  const total =
    typeof data.totalResultCount === 'number' && Number.isSafeInteger(data.totalResultCount)
      ? data.totalResultCount
      : books.length;
  return { books, total };
}

async function listNotebooks(
  session: EvernoteMcpSession,
  found: Map<string, EvernoteNotebook> = new Map(),
): Promise<EvernoteNotebook[]> {
  const add = (books: readonly EvernoteNotebook[]): void => {
    for (const book of books) found.set(book.id, book);
  };
  const all = await searchNotebooks(session, '');
  add(all.books);
  if (all.books.length < EVERNOTE_NOTEBOOK_MAX || found.size >= all.total) {
    if (found.size < all.total) {
      throw new EvernoteMcpStop({
        outcome: 'transient',
        message: 'Evernote notebook listing was incomplete',
      });
    }
    return [...found.values()];
  }
  add((await searchNotebooks(session, '', 'updated')).books);
  const tried = new Set<string>();
  const queue = [...FRAGMENT_ALPHABET];
  while (queue.length > 0 && found.size < all.total) {
    const fragment = queue.shift()!;
    if (tried.has(fragment)) continue;
    tried.add(fragment);
    const res = await searchNotebooks(session, fragment);
    add(res.books);
    if (res.books.length >= EVERNOTE_NOTEBOOK_MAX && fragment.length < EVERNOTE_FRAGMENT_MAX_LEN) {
      const chars = new Set([
        ...FRAGMENT_ALPHABET,
        ...[...found.values()].flatMap((b) => [...b.label.toLowerCase()]),
      ]);
      for (const ch of chars) {
        if (ch.trim() && ch !== '"') queue.push(fragment + ch);
      }
    }
    if (queue.length === 0 && found.size < all.total) {
      for (const b of found.values()) {
        for (const ch of b.label.toLowerCase()) {
          if (ch.trim() && ch !== '"' && !tried.has(ch)) queue.push(ch);
        }
      }
    }
  }
  if (found.size < all.total) {
    throw new EvernoteMcpStop({
      outcome: 'transient',
      message: 'Evernote notebook enumeration could not reach total count',
    });
  }
  return [...found.values()];
}

async function searchNotes(
  session: EvernoteMcpSession,
  query: string,
  startIndex: number,
): Promise<{ readonly hits: EvernoteNoteHit[]; readonly total: number }> {
  const out = await session.callTool('search_notes', {
    query,
    startIndex,
    maxResults: EVERNOTE_SEARCH_PAGE,
    sortBy: 'created',
    ascending: true,
  });
  const data = asRecord(out.data);
  if (out.isError || !data || !Array.isArray(data.hits)) {
    throw new EvernoteMcpStop({
      outcome: 'transient',
      message: out.text || 'Evernote note listing failed',
    });
  }
  const hits: EvernoteNoteHit[] = [];
  for (const raw of data.hits) {
    const hit = asRecord(raw);
    if (typeof hit?.noteId !== 'string' || !hit.noteId) {
      throw new EvernoteMcpStop({ outcome: 'item_bad', message: 'Invalid Evernote note hit' });
    }
    hits.push({
      noteId: hit.noteId,
      updatedAt: typeof hit.updatedAt === 'string' ? hit.updatedAt : '',
      ...(typeof hit.title === 'string' ? { title: hit.title } : {}),
    });
  }
  const total =
    typeof data.totalResultCount === 'number' && Number.isSafeInteger(data.totalResultCount)
      ? data.totalResultCount
      : -1;
  if (total < 0) {
    throw new EvernoteMcpStop({
      outcome: 'item_bad',
      message: 'Evernote note listing missing totalResultCount',
    });
  }
  return { hits, total };
}

async function pageAllNotes(
  session: EvernoteMcpSession,
  query: string,
  first: { readonly hits: EvernoteNoteHit[]; readonly total: number },
  into: Map<string, EvernoteNoteHit>,
): Promise<boolean> {
  const collected = new Map<string, EvernoteNoteHit>();
  let page = first;
  for (let startIndex = 0; ; ) {
    for (const hit of page.hits) collected.set(hit.noteId, hit);
    startIndex += page.hits.length;
    if (page.hits.length === 0 || startIndex >= first.total) break;
    page = await searchNotes(session, query, startIndex);
  }
  if (collected.size < first.total) return false;
  for (const [id, hit] of collected) into.set(id, hit);
  return true;
}

async function listNotesRange(
  session: EvernoteMcpSession,
  filter: string,
  from: number | undefined,
  to: number | undefined,
  into: Map<string, EvernoteNoteHit>,
  searchCap: number,
): Promise<void> {
  const query = [
    filter,
    from !== undefined ? `created:${evernoteSearchTime(from)}` : '',
    to !== undefined ? `-created:${evernoteSearchTime(to)}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const first = await searchNotes(session, query, 0);
  if (first.total <= searchCap && (await pageAllNotes(session, query, first, into))) return;
  if (from === undefined || to === undefined || to - from < EVERNOTE_MIN_SPLIT_MS) {
    throw new EvernoteMcpStop({
      outcome: 'transient',
      message: 'Evernote note listing exceeded cap and could not split further',
    });
  }
  const mid = from + Math.floor((to - from) / EVERNOTE_MIN_SPLIT_MS) * 1_000;
  await listNotesRange(session, filter, from, mid, into, searchCap);
  await listNotesRange(session, filter, mid, to, into, searchCap);
}

async function listNotes(
  session: EvernoteMcpSession,
  filter: string,
  into: Map<string, EvernoteNoteHit>,
  nowMs: number,
  searchCap: number,
): Promise<void> {
  const first = await searchNotes(session, filter, 0);
  if (first.total <= searchCap && (await pageAllNotes(session, filter, first, into))) return;
  const edge = Date.UTC(new Date(nowMs).getUTCFullYear() + 2, 0, 1);
  const start = Date.UTC(EVERNOTE_EARLIEST_YEAR, 0, 1);
  await listNotesRange(session, filter, undefined, start, into, searchCap);
  await listNotesRange(session, filter, start, edge, into, searchCap);
  await listNotesRange(session, filter, edge, undefined, into, searchCap);
}

function deletedNoteItems(
  noteId: string,
  prev: EvernoteCursorNote | undefined,
  now: number,
): Core.NormalizedItem[] {
  const out: Core.NormalizedItem[] = [
    {
      part: PART,
      external_id: noteId,
      media_kind: 'document',
      title: 'Deleted note',
      body_text: null,
      authored_at: now,
      saved_at: now,
      status: 'deleted',
    },
  ];
  for (const childKey of prev?.children ?? []) {
    out.push({
      part: PART,
      external_id: `${noteId}::${childKey}`,
      parent_external_id: noteId,
      media_kind: 'document',
      title: 'Deleted attachment',
      body_text: null,
      authored_at: now,
      saved_at: now,
      status: 'deleted',
    });
  }
  return out;
}

export interface EvernoteConnectorOptions {
  readonly mcpUrl?: string;
  readonly downloadOrigins?: readonly string[];
  readonly callBudget?: number;
  readonly searchCap?: number;
}

export function createEvernoteConnector(options: EvernoteConnectorOptions = {}): Core.Connector {
  const mcpUrl = options.mcpUrl ?? EVERNOTE_MCP_URL;
  const mcpOrigin = new URL(mcpUrl).origin;
  const downloadOrigins = options.downloadOrigins ?? [EVERNOTE_DEFAULT_DOWNLOAD_ORIGIN];
  const callBudget = options.callBudget ?? EVERNOTE_DEFAULT_CALL_BUDGET;
  const searchCap = options.searchCap ?? EVERNOTE_SEARCH_CAP;

  const signedOrigins =
    mcpOrigin === EVERNOTE_OAUTH_RESOURCE
      ? [EVERNOTE_OAUTH_RESOURCE, EVERNOTE_AUTH_ORIGIN]
      : [mcpOrigin, EVERNOTE_AUTH_ORIGIN];

  const descriptor: Core.SourceDescriptor =
    mcpOrigin === EVERNOTE_OAUTH_RESOURCE &&
    downloadOrigins.length === 1 &&
    downloadOrigins[0] === EVERNOTE_DEFAULT_DOWNLOAD_ORIGIN
      ? EVERNOTE_SOURCE_DESCRIPTOR
      : Object.freeze({
          ...EVERNOTE_SOURCE_DESCRIPTOR,
          http: Object.freeze({
            signed: Object.freeze(signedOrigins),
            open: Object.freeze([...downloadOrigins]),
          }),
        });

  async function identify(ctx: Core.ConnectorContext): Promise<Core.ConnectorAccountIdentity> {
    const session = new EvernoteMcpSession(ctx, mcpUrl, callBudget);
    await session.open();
    return {
      external_account_id: 'evernote-owner',
      display_name: 'Evernote',
    };
  }

  async function sync(ctx: Core.ConnectorContext): Promise<Core.ConnectorSyncResult> {
    if (ctx.partId !== PART) {
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    }
    const previous = parseCursorState(await ctx.getCursor());
    const maxBatch = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
    const session = new EvernoteMcpSession(ctx, mcpUrl, callBudget);
    const now = ctx.nowMs();
    let totalEmitted = 0;

    const emitOwnedFolders = async (
      books: readonly EvernoteNotebook[],
      cursor?: EvernoteCursorState,
    ): Promise<void> => {
      const ownedFolders: Core.NormalizedFolder[] = books
        .filter((nb) => nb.owned)
        .map((nb) => ({
          external_id: nb.id,
          grouping_kind: 'notebook',
          name: nb.label,
        }));
      if (ownedFolders.length === 0) {
        if (cursor) {
          await ctx.emit({
            items: [],
            cursor: cursor as unknown as Record<string, unknown>,
            done: false,
          });
        }
        return;
      }
      for (let i = 0; i < ownedFolders.length; i += maxBatch) {
        const isLast = i + maxBatch >= ownedFolders.length;
        await ctx.emit({
          items: [],
          folders: ownedFolders.slice(i, i + maxBatch),
          ...(isLast && cursor ? { cursor: cursor as unknown as Record<string, unknown> } : {}),
          done: false,
        });
      }
    };

    // 1. Discover notebooks first and emit them immediately so per-notebook rules & sync modes
    //    are available even if note listing or >100-notebook enumeration hits a rate limit.
    const discovered = new Map<string, EvernoteNotebook>();
    let notebooks: EvernoteNotebook[];
    try {
      await session.open();
      notebooks = await listNotebooks(session, discovered);
    } catch (err) {
      if (discovered.size > 0) {
        const partialBooks = [...discovered.values()];
        const mergedNotebooks: Record<string, string> = { ...(previous.notebooks ?? {}) };
        for (const nb of partialBooks) {
          if (nb.owned) mergedNotebooks[nb.id] = nb.label;
        }
        await emitOwnedFolders(partialBooks, {
          ...previous,
          notebooks: mergedNotebooks,
        });
      }
      if (err instanceof EvernoteMcpStop) {
        return {
          outcome: err.failure.outcome,
          items_emitted: totalEmitted,
          message: err.failure.message,
          ...(err.failure.outcome === 'rate_limited' && err.failure.retryAfterMs !== undefined
            ? { retry_after_ms: err.failure.retryAfterMs }
            : {}),
        };
      }
      if (err instanceof EvernoteBudgetReached) {
        return {
          outcome: 'transient',
          items_emitted: totalEmitted,
          message: 'Evernote call budget exhausted during notebook listing',
        };
      }
      throw err;
    }

    const ownedNotebooks = notebooks.filter((nb) => nb.owned);
    const notebookById = new Map<string, EvernoteNotebook>();
    const nextNotebooks: Record<string, string> = {};
    for (const nb of ownedNotebooks) {
      notebookById.set(nb.id, nb);
      nextNotebooks[nb.id] = nb.label;
    }

    // Persist discovered notebook folders before listing any notes.
    await emitOwnedFolders(ownedNotebooks, {
      ...previous,
      notebooks: nextNotebooks,
    });

    const nextNotes: Record<string, EvernoteCursorNote> = { ...previous.notes };
    const pendingItems: Core.NormalizedItem[] = [];
    const resumedFromPriorPass = (previous.pass_done_notebooks?.length ?? 0) > 0;
    const doneNotebookIds = new Set<string>(previous.pass_done_notebooks ?? []);
    const seenOwnedNoteIds = new Set<string>();
    const skippedNotebookIds = new Set<string>();

    const flushItems = async (cursor?: EvernoteCursorState, done = false): Promise<void> => {
      if (pendingItems.length === 0) {
        if (cursor || done) {
          await ctx.emit({
            items: [],
            ...(cursor ? { cursor: cursor as unknown as Record<string, unknown> } : {}),
            done,
          });
        }
        return;
      }
      const batch = pendingItems.splice(0, pendingItems.length);
      for (let i = 0; i < batch.length; i += maxBatch) {
        const slice = batch.slice(i, i + maxBatch);
        const isLast = i + maxBatch >= batch.length;
        await ctx.emit({
          items: slice,
          ...(isLast && cursor ? { cursor: cursor as unknown as Record<string, unknown> } : {}),
          ...(isLast ? { done } : { done: false }),
        });
        totalEmitted += slice.length;
      }
    };

    // 2. Sync owned notebooks incrementally, notebook by notebook, skipping `skip`-mode notebooks.
    let stopFailure: McpCallFailure | null = null;
    let budgetHit = false;

    for (const nb of ownedNotebooks) {
      const mode: Core.SyncMode = (await ctx.getFolderSyncMode?.(nb.id)) ?? 'full';
      if (mode === 'skip') {
        skippedNotebookIds.add(nb.id);
        // Retire previously synced notes from this skipped notebook with zero API calls.
        for (const [noteId, prevEntry] of Object.entries(nextNotes)) {
          if (cursorNoteNotebookId(prevEntry.v) === nb.id) {
            pendingItems.push(...deletedNoteItems(noteId, prevEntry, now));
            delete nextNotes[noteId];
            if (pendingItems.length >= maxBatch) await flushItems();
          }
        }
        doneNotebookIds.add(nb.id);
        continue;
      }
      if (doneNotebookIds.has(nb.id)) continue;

      const nbHits = new Map<string, EvernoteNoteHit>();
      try {
        await listNotes(session, nb.filter, nbHits, now, searchCap);
      } catch (err) {
        if (err instanceof EvernoteBudgetReached) {
          budgetHit = true;
          break;
        }
        if (err instanceof EvernoteMcpStop) {
          stopFailure = err.failure;
          break;
        }
        throw err;
      }

      let notebookInterrupted = false;
      for (const [noteId, hit] of nbHits) {
        seenOwnedNoteIds.add(noteId);
        const before = nextNotes[noteId];
        const desiredVersion = noteVersionKey(hit.updatedAt, nb.id, nb.label, mode);
        if (before?.v === desiredVersion) continue;

        if (mode === 'names_only') {
          const ts = parseTimestampMs(hit.updatedAt, now);
          const title = (hit.title?.trim() || 'Untitled note').slice(0, EVERNOTE_MAX_TITLE_CHARS);
          pendingItems.push({
            part: PART,
            external_id: noteId,
            media_kind: 'document',
            title,
            body_text: null,
            authored_at: ts,
            saved_at: ts,
            folder_external_ids: [nb.id],
            status: 'live',
            metadata: { names_only: true, notebook_name: nb.label },
          });
          for (const childKey of before?.children ?? []) {
            pendingItems.push({
              part: PART,
              external_id: `${noteId}::${childKey}`,
              parent_external_id: noteId,
              media_kind: 'document',
              title: 'Deleted attachment',
              body_text: null,
              authored_at: now,
              saved_at: now,
              status: 'deleted',
            });
          }
          nextNotes[noteId] = { v: desiredVersion };
          if (pendingItems.length >= maxBatch) await flushItems();
          continue;
        }

        // Full read via get_note.
        let noteRes: McpToolResult;
        try {
          noteRes = await session.callTool('get_note', { noteId });
        } catch (err) {
          if (err instanceof EvernoteBudgetReached) {
            budgetHit = true;
            notebookInterrupted = true;
            break;
          }
          if (err instanceof EvernoteMcpStop) {
            stopFailure = err.failure;
            notebookInterrupted = true;
            break;
          }
          throw err;
        }

        if (noteRes.isError) continue;
        const note = asRecord(noteRes.data);
        if (!note) continue;

        const resolvedNbId = typeof note.notebookId === 'string' ? note.notebookId : undefined;
        if (!resolvedNbId || !notebookById.get(resolvedNbId)?.owned) {
          if (before && !before.v.startsWith('shared|')) {
            pendingItems.push(...deletedNoteItems(noteId, before, now));
          }
          nextNotes[noteId] = { v: `shared|${hit.updatedAt}` };
          continue;
        }
        const resolvedNb = notebookById.get(resolvedNbId)!;
        const createdMs = parseTimestampMs(note.created, now);
        const updatedMs = parseTimestampMs(note.updated, createdMs);
        const title = (
          (typeof note.title === 'string' ? note.title.trim() : '') ||
          hit.title?.trim() ||
          'Untitled note'
        ).slice(0, EVERNOTE_MAX_TITLE_CHARS);

        const rawTags = Array.isArray(note.tags) ? note.tags : [];
        const tagNames = rawTags
          .map((t) => {
            if (typeof t === 'string') return t.trim();
            const rec = asRecord(t);
            return typeof rec?.name === 'string' ? rec.name.trim() : '';
          })
          .filter(Boolean);

        const body = stripEnmlToText(typeof note.content === 'string' ? note.content : '');
        const resources = (Array.isArray(note.resources) ? note.resources : [])
          .map(asRecord)
          .filter(
            (r): r is Record<string, unknown> =>
              typeof r?.hash === 'string' && EVERNOTE_MD5_HEX_RE.test(r.hash),
          );
        const hashes = resources.map((r) => String(r.hash).toLowerCase());
        const childKeys = evernoteAttachmentKeys(hashes);
        const attachNames = resources.map((r, i) => {
          const rawName = typeof r.name === 'string' ? r.name.trim() : '';
          const mime = typeof r.mime === 'string' ? r.mime : 'application/octet-stream';
          return (rawName || `Attachment ${i + 1} (${mime})`).slice(0, EVERNOTE_MAX_TITLE_CHARS);
        });

        const sections = [
          body,
          tagNames.length > 0 ? `Tags: ${tagNames.join(', ')}` : '',
          attachNames.length > 0 ? `Attachments: ${attachNames.join(', ')}` : '',
        ].filter(Boolean);

        pendingItems.push({
          part: PART,
          external_id: noteId,
          media_kind: 'document',
          title,
          body_text: sections.join('\n\n'),
          authored_at: createdMs,
          saved_at: updatedMs,
          folder_external_ids: [resolvedNb.id],
          status: 'live',
          metadata: {
            notebook_name: resolvedNb.label,
            ...(tagNames.length > 0 ? { tags: tagNames } : {}),
          },
        });

        // Emit child items for each attachment and retire any removed attachments.
        const nextChildSet = new Set(childKeys);
        for (const oldKey of before?.children ?? []) {
          if (!nextChildSet.has(oldKey)) {
            pendingItems.push({
              part: PART,
              external_id: `${noteId}::${oldKey}`,
              parent_external_id: noteId,
              media_kind: 'document',
              title: 'Deleted attachment',
              body_text: null,
              authored_at: now,
              saved_at: now,
              status: 'deleted',
            });
          }
        }
        for (let i = 0; i < resources.length; i += 1) {
          const res = resources[i]!;
          const hash = hashes[i]!;
          const key = childKeys[i]!;
          const mime =
            typeof res.mime === 'string' && res.mime.trim()
              ? res.mime.trim()
              : 'application/octet-stream';
          const filename = attachNames[i]!;
          const sizeBytes =
            typeof res.sizeBytes === 'number' && Number.isFinite(res.sizeBytes)
              ? res.sizeBytes
              : undefined;
          pendingItems.push({
            part: PART,
            external_id: `${noteId}::${key}`,
            parent_external_id: noteId,
            media_kind: mediaKindForMime(mime),
            title: filename,
            body_text: null,
            authored_at: createdMs,
            saved_at: updatedMs,
            folder_external_ids: [resolvedNb.id],
            status: 'live',
            attachment_ref: {
              mime_type: mime,
              filename,
              ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
            },
            metadata: {
              evernote_note_id: noteId,
              evernote_attachment_hash: hash,
              evernote_attachment_mime: mime,
              evernote_attachment_name: filename,
            },
          });
        }

        const finalVersion = noteVersionKey(hit.updatedAt, resolvedNb.id, resolvedNb.label, 'full');
        nextNotes[noteId] =
          childKeys.length > 0 ? { v: finalVersion, children: childKeys } : { v: finalVersion };

        if (pendingItems.length >= maxBatch) {
          await flushItems();
        }
      }

      if (notebookInterrupted) break;
      doneNotebookIds.add(nb.id);
      // Checkpoint progress after each completed notebook so a later rate limit resumes cleanly.
      await flushItems(
        {
          version: 1,
          notes: nextNotes,
          notebooks: nextNotebooks,
          pass_done_notebooks: [...doneNotebookIds],
        },
        false,
      );
    }

    // 3. Safe deletions run only after an uninterrupted full pass over all active owned notebooks.
    const completed = !stopFailure && !budgetHit;
    if (completed && !resumedFromPriorPass) {
      const heldEntries = Object.entries(nextNotes).filter(([, entry]) => {
        if (entry.v.startsWith('shared|')) return false;
        const nbId = cursorNoteNotebookId(entry.v);
        return nbId === null || !skippedNotebookIds.has(nbId);
      });
      let deletable = evernoteDeletionCap(heldEntries.length);
      for (const [noteId, prevEntry] of heldEntries) {
        if (seenOwnedNoteIds.has(noteId)) continue;
        if (deletable > 0) {
          deletable -= 1;
          pendingItems.push(...deletedNoteItems(noteId, prevEntry, now));
          delete nextNotes[noteId];
        }
      }
    }

    const nextCursor: EvernoteCursorState = {
      version: 1,
      notes: nextNotes,
      notebooks: nextNotebooks,
      ...(!completed && doneNotebookIds.size > 0
        ? { pass_done_notebooks: [...doneNotebookIds] }
        : {}),
    };
    await flushItems(nextCursor, completed);

    if (stopFailure) {
      return {
        outcome: stopFailure.outcome,
        items_emitted: totalEmitted,
        message: stopFailure.message,
        ...(stopFailure.outcome === 'rate_limited' && stopFailure.retryAfterMs !== undefined
          ? { retry_after_ms: stopFailure.retryAfterMs }
          : {}),
      };
    }
    if (budgetHit) {
      return {
        outcome: 'ok',
        items_emitted: totalEmitted,
        message: 'Evernote pass paused at call budget; remaining notes will sync on the next pass',
      };
    }
    return { outcome: 'ok', items_emitted: totalEmitted };
  }

  async function fetchOriginal(
    ctx: Core.ConnectorContext,
    target: Core.ConnectorOriginalTarget,
  ): Promise<Core.ConnectorFetchedOriginal | null> {
    if (!target.metadata_json) return null;
    let meta: Record<string, unknown> | undefined;
    try {
      meta = asRecord(JSON.parse(target.metadata_json));
    } catch {
      return null;
    }
    const noteId = typeof meta?.evernote_note_id === 'string' ? meta.evernote_note_id : '';
    const hash =
      typeof meta?.evernote_attachment_hash === 'string' ? meta.evernote_attachment_hash : '';
    if (!noteId || !hash) return null;

    const session = new EvernoteMcpSession(ctx, mcpUrl, callBudget);
    await session.open();
    const res = await session.callTool('get_attachment', { noteId, hash });
    if (res.isError) return null;
    const data = asRecord(res.data);
    const downloadUrl = typeof data?.downloadUrl === 'string' ? data.downloadUrl : '';
    if (!downloadUrl) return null;

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(downloadUrl);
    } catch {
      return null;
    }
    if (!downloadOrigins.includes(parsedUrl.origin)) {
      throw new Error(`Evernote attachment download origin not allowed: ${parsedUrl.origin}`);
    }
    const dl = await ctx.http({ method: 'GET', url: downloadUrl, signal: ctx.signal });
    if (dl.outcome !== 'ok') return null;
    const bytes = dl.bodyBytes ?? new TextEncoder().encode(dl.bodyText);
    const actualMd5 = md5Hex(bytes);
    if (EVERNOTE_MD5_HEX_RE.test(hash) && actualMd5 !== hash.toLowerCase()) {
      throw new Error(`Evernote attachment MD5 mismatch for ${noteId}::${hash}`);
    }
    const mimeType =
      (typeof data?.mimeType === 'string' && data.mimeType.trim()) ||
      (typeof meta?.evernote_attachment_mime === 'string' && meta.evernote_attachment_mime) ||
      'application/octet-stream';
    const filename =
      (typeof data?.filename === 'string' && data.filename.trim()) ||
      (typeof meta?.evernote_attachment_name === 'string' && meta.evernote_attachment_name) ||
      target.title ||
      `${hash}.bin`;
    return { bytes, mime_type: mimeType, filename };
  }

  return { descriptor, sync, identify, fetchOriginal };
}

export const evernoteConnector: Core.Connector = createEvernoteConnector();
