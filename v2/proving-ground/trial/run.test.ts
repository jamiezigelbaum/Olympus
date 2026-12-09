import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '../../packages/olympus/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../packages/olympus/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import {
  accountHelperFolder, LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE,
  type ReadItemPayload, type SearchResult,
} from '@olympus/memory-core';
import { waitFor } from '../../../test/helpers/test-clock.ts';
import { afterAll, expect, test } from '../../testkit.ts';
import { hashExternalItemId } from '../../packages/memory-core/src/connectors/ingest.ts';
import {
  ENGINE_V1_ROUTES,
  type DecideApprovalResponse,
  type ListApprovalsResponse,
  type ManageResult,
  type StatusResponse,
} from '../../packages/olympus/src/engine/api-types.ts';
import type { EngineDaemon } from '../../packages/olympus/src/engine/daemon.ts';
import { startEngine } from '../../packages/olympus/src/engine/main.ts';
import { createMcpServer, createMcpSurfaceClient } from '../../packages/olympus/src/surfaces/mcp/index.ts';

const host = '127.0.0.1';
const forbiddenPort = 28090;
const waitMs = 10_000;
const x = { id: 'trial-x', source: 'x', part: 'bookmarks', externalAccountId: '401' };
const wa = { id: 'trial-wa', source: 'whatsapp', part: 'messages', externalAccountId: '12025550180' };
const privatePost = { id: '601', text: 'Trial fernarium\nTwo trays of café seedlings.' };
const secretWord = 'trialumbrellacanary';
const secretPost = { id: '602', text: `${secretWord}\nDB_PASSWORD=synthetic-trial-passphrase-47` };
const waMessages = [
  { id: 'trial-wa-1', text: 'Trial boat log.  Starboard lantern lit.\nSecond line.' },
  { id: 'trial-wa-2', text: 'Trial boat log. Port lantern inspected.' },
];
const privateId = hashExternalItemId(x.id, privatePost.id);
const secretId = hashExternalItemId(x.id, secretPost.id);
const waIds = waMessages.map(({ id }) => hashExternalItemId(wa.id, id));
const nativeFetch = globalThis.fetch;
const allowedOrigins = new Set<string>();
const bookmarksReady = Promise.withResolvers<void>();
let bookmarkRequests = 0;

// Proposed L15 start seam for this red test. Supply fixture endpoints and account identities;
// main holds the folder and composes real dependencies. Report missing capabilities by name.
interface TrialStartOptions {
  readonly dataDir: string;
  readonly homeDir: string;
  readonly host: string;
  readonly port: number;
  readonly installSignalHandlers: false;
  readonly keyBackend: 'key-file';
  readonly accounts: readonly (typeof x | typeof wa)[];
  readonly xApiBaseUrl: string;
}
interface TrialEngine extends Pick<EngineDaemon, 'url' | 'tokens' | 'stop'> {
  readonly owed: readonly string[];
}
const start: (options: TrialStartOptions) => Promise<TrialEngine> = startEngine;

type PrivacyResult = Extract<ManageResult, { action: 'privacy' }>;
type ToolName = 'olympus_manage' | 'olympus_read' | 'olympus_search';
const openSurfaces = new Set<() => Promise<void>>();
let engine: TrialEngine | undefined;
let upstream: ReturnType<typeof Bun.serve> | undefined;
let fixture: ReturnType<typeof startFixture> | undefined;
let ownerSession: Promise<TrialSurface> | undefined;
let secureSession: Promise<TrialSurface> | undefined;
let privateRule: Promise<void> | undefined;

function loopbackServer(handler: (request: Request) => Response | Promise<Response>): ReturnType<typeof Bun.serve> {
  for (;;) {
    const server = Bun.serve({ hostname: host, port: 0, fetch: handler });
    if (server.port !== forbiddenPort) return server;
    server.stop(true);
  }
}

async function enginePort(): Promise<number> {
  const lease = loopbackServer(() => new Response(null, { status: 404 }));
  try {
    return lease.port!;
  } finally {
    await lease.stop(true);
  }
}

async function xResponse(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  switch (path) {
    case '/2/users/me':
      return Response.json({ data: { id: x.externalAccountId, name: 'Trial Reader', username: 'trial_reader' } });
    case `/2/users/${x.externalAccountId}/bookmarks`:
      await bookmarksReady.promise;
      bookmarkRequests += 1;
      return Response.json({ data: [privatePost, secretPost], meta: { result_count: 2 } });
    case `/2/users/${x.externalAccountId}/bookmarks/folders`:
      return Response.json({ data: [], meta: { result_count: 0 } });
    default:
      return Response.json({ error: `Unexpected X path ${path}` }, { status: 404 });
  }
}

async function plantWhatsApp(dataDir: string): Promise<string> {
  const spool = join(accountHelperFolder(dataDir, wa.id), 'spool');
  await mkdir(spool, { recursive: true, mode: 0o700 });
  const jid = '12025550181@s.whatsapp.net';
  const records = waMessages.map((message, index) => JSON.stringify({
    ...message,
    record_version: 2,
    chat_jid: jid,
    chat_name: 'Trial Boat Club',
    sender_jid: jid,
    timestamp: new Date(Date.UTC(2026, 11, 8, 10, index)).toISOString(),
  }));
  const path = join(spool, 'trial.jsonl');
  await writeFile(path, `${records.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
  return path;
}

interface TrialSurface {
  readonly token: string;
  call(name: ToolName, args: Record<string, unknown>): Promise<string[]>;
  close(): Promise<void>;
}

async function surface(baseUrl: string, token: string): Promise<TrialSurface> {
  const client = new Client({ name: 'olympus-m1-trial', version: '1.0.0' });
  const server = createMcpServer({ client: createMcpSurfaceClient({ baseUrl, token }) });
  const [caller, receiver] = InMemoryTransport.createLinkedPair();
  const close = async () => {
    openSurfaces.delete(close);
    try {
      await client.close();
    } finally {
      await server.close();
    }
  };
  openSurfaces.add(close);
  await server.connect(receiver);
  await client.connect(caller);
  return {
    token,
    close,
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: waitMs });
      const blocks = (result.content as Array<{ type: string; text?: string }>).flatMap(
        (block) => block.type === 'text' && block.text !== undefined ? [block.text] : [],
      );
      if (result.isError) throw new Error(`${name}: ${blocks.join('\n')}`);
      return blocks;
    },
  };
}

async function issueSurface(daemon: TrialEngine, secureAgent: boolean): Promise<TrialSurface> {
  const { token } = await daemon.tokens.issue({
    surface: 'mcp', label: secureAgent ? 'Trial Secure agent' : 'Trial owner',
    may_vouch_owner_turn: true, is_secure_model_agent: secureAgent,
  });
  return surface(daemon.url, token);
}

function jsonResult<T>(blocks: string[], field: string): T {
  for (const block of blocks) {
    if (!block.startsWith('{')) continue;
    const result = JSON.parse(block);
    if (result.status === 'done' && field in result) return result as T;
  }
  throw new Error(`MCP reply lacks ${field}: ${blocks.join('\n')}`);
}

async function status(owner: TrialSurface): Promise<StatusResponse> {
  const blocks = await owner.call('olympus_manage', { action: 'status', detail: 'full' });
  return jsonResult<{ data: StatusResponse }>(blocks, 'data').data;
}

async function privacy(owner: TrialSurface, op: Record<string, unknown>): Promise<PrivacyResult> {
  return jsonResult<PrivacyResult>(await owner.call('olympus_manage', { action: 'privacy', ...op }), 'action');
}

async function search(caller: TrialSurface, query: string): Promise<SearchResult> {
  const blocks = await caller.call('olympus_search', { query, filter: { source: x.source } });
  return jsonResult<SearchResult>(blocks, 'hits');
}

async function read(caller: TrialSurface, itemIds: readonly string[]): Promise<string[]> {
  return caller.call('olympus_read', { item_ids: itemIds });
}

// MCP renders a verbatim item as a labelled block plus its exact text. An omitted item is a
// single JSON block. Count entries independently of the read's banner and other shared metadata.
type ReadEntry = Pick<ReadItemPayload, 'item_id' | 'text' | 'omitted_reason' | 'secure'>;

function readEntries(blocks: string[]): ReadEntry[] {
  const entries: ReadEntry[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const id = /^Verbatim text \(\d+ chars, item ([a-f0-9]{64})[ ,)]/.exec(block)?.[1];
    if (id) {
      entries.push({ item_id: id, text: blocks[++i] ?? null, secure: block.includes('secure: true') });
    } else if (block.startsWith('{')) {
      const value = JSON.parse(block);
      if (value.item_id) entries.push(value);
      if (Array.isArray(value.items)) entries.push(...value.items);
    }
  }
  return entries;
}

async function health(daemon: TrialEngine, token: string): Promise<void> {
  const anonymous = await fetch(`${daemon.url}/v1/health`, { signal: AbortSignal.timeout(waitMs) });
  expect(anonymous.ok).toBe(true);
  assert.deepStrictEqual(await anonymous.json(), { status: 'ok' });

  const authenticated = await fetch(`${daemon.url}/v1/health`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(waitMs),
  });
  expect(authenticated.ok).toBe(true);
  assert.partialDeepStrictEqual(await authenticated.json(), {
    status: 'ok', ready_for_reads: true, pid: process.pid,
  });
}

async function approvePrivateRule(daemon: TrialEngine, owner: TrialSurface): Promise<void> {
  const op = { op: 'set_rule', target_kind: 'source', target_id: x.source, level: LEVEL_PRIVATE };
  const args = { action: 'privacy', ...op };
  const prompt = await owner.call('olympus_manage', args);

  // The MCP tool shows the prompt. The owner gives the tap through the dashboard over loopback.
  const { token } = await daemon.tokens.issue({ surface: 'dashboard', label: 'Trial dashboard' });
  const headers = new Headers({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
  const request = async (path: string, body?: object): Promise<Response> => {
    const response = await fetch(new URL(path, daemon.url), {
      headers,
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(waitMs),
    });
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return response;
  };
  const unlocked = await request(ENGINE_V1_ROUTES.unlockVerifyPhrase, {
    purpose: 'setup', phrase: 'synthetic trial dashboard phrase',
  });
  const cookie = unlocked.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie, 'Dashboard unlock did not issue a session cookie');
  headers.set('Cookie', cookie);

  const { approvals } = await (await request(ENGINE_V1_ROUTES.approvals)).json() as ListApprovalsResponse;
  const pending = approvals.filter(({ status, kind, metadata }) =>
    status === 'pending' && kind === 'lower_level' && metadata.target_kind === op.target_kind &&
    metadata.target_id === op.target_id && metadata.level === op.level);
  assert.equal(pending.length, 1, `Expected one pending Private rule approval. MCP reply: ${prompt.join(' ')}`);
  assert.equal(prompt[0], pending[0]!.summary);
  const path = ENGINE_V1_ROUTES.approvalDecide.replace(':approval_id', encodeURIComponent(pending[0]!.approval_id));
  const { approval } = await (await request(path, {
    decision: 'approve', channel: 'dashboard_touch',
  })).json() as DecideApprovalResponse;
  assert.equal(approval.status, 'approved');

  const rule = await privacy(owner, op);
  expect(rule.change_id).toBeTruthy();
  // X may already have scheduled its first sync. Publish only once the fixture's owner rule exists.
  bookmarksReady.resolve();
}

async function startFixture() {
  const root = await mkdtemp(join(tmpdir(), 'olympus-m1-trial-'));
  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');
  await mkdir(dataDir, { mode: 0o700 });
  await mkdir(homeDir, { mode: 0o700 });
  const handoverPath = await plantWhatsApp(dataDir);
  upstream = loopbackServer(xResponse);
  const port = await enginePort();
  allowedOrigins.add(upstream.url.origin);
  allowedOrigins.add(`http://${host}:${port}`);
  globalThis.fetch = Object.assign((input: Request | URL | string, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!allowedOrigins.has(url.origin)) throw new Error(`Trial refused an HTTP request to ${url.origin}`);
    return nativeFetch(input, { ...init, redirect: 'error' });
  }, nativeFetch);
  const options: TrialStartOptions = {
    dataDir, homeDir, host, port, installSignalHandlers: false, keyBackend: 'key-file',
    accounts: [x, wa], xApiBaseUrl: new URL('/2', upstream.url).href,
  };
  engine = await start(options);
  return { daemon: engine, options, handoverPath };
}

function getFixture() {
  return fixture ??= startFixture();
}

async function getOwner(): Promise<TrialSurface> {
  const { daemon } = await getFixture();
  return ownerSession ??= issueSurface(daemon, false);
}

async function getSecure(): Promise<TrialSurface> {
  const { daemon } = await getFixture();
  return secureSession ??= issueSurface(daemon, true);
}

async function prepareX(owner: TrialSurface): Promise<void> {
  const { daemon } = await getFixture();
  await (privateRule ??= approvePrivateRule(daemon, owner));
}

async function stopEngine(): Promise<void> {
  const running = engine;
  engine = undefined;
  await running?.stop();
}

afterAll(async () => {
  bookmarksReady.resolve();
  try {
    await Promise.all([...openSurfaces].map((close) => close()));
  } finally {
    try {
      await stopEngine();
    } finally {
      try {
        await upstream?.stop(true);
      } finally {
        globalThis.fetch = nativeFetch;
      }
    }
  }
});

test('Engine answers health and refuses a second start on the same folder', async () => {
  const { daemon, options } = await getFixture();
  const owner = await getOwner();
  await health(daemon, owner.token);

  // A separate free port means EADDRINUSE cannot masquerade as the folder hold.
  const secondPort = await enginePort();
  await assert.rejects(async () => {
    const duplicate = await start({ ...options, port: secondPort });
    await duplicate.stop();
  }, { name: 'DataFolderLockedError', code: 'data_folder_locked', dataDir: options.dataDir });
});

test('X bookmarks and WhatsApp hand-over reach the store through the queue', async () => {
  const { handoverPath } = await getFixture();
  const owner = await getOwner();
  const secure = await getSecure();
  await prepareX(owner);
  // Search asks the real freshness path to sync X. WhatsApp drains its on-disk spool on schedule.
  await search(owner, 'fernarium');
  await waitFor(async () => {
    const { sources } = await status(owner);
    for (const source of [x, wa]) {
      const synced = sources.find(({ account_id }) => account_id === source.id);
      assert.ok(synced, `Status lacks ${source.source}/${source.part}`);
      assert.partialDeepStrictEqual(synced, { part: source.part, status: 'active' });
      assert.equal(typeof synced.last_success_at, 'number', `${source.source} has no successful sync`);
    }
    expect(bookmarkRequests).toBeGreaterThan(0);
    await assert.rejects(access(handoverPath), { code: 'ENOENT' });
    expect(readEntries(await read(secure, waIds)).map(({ item_id }) => item_id).sort()).toEqual([...waIds].sort());
    expect((await search(owner, 'fernarium')).hits.some(({ item_id }) => item_id === privateId)).toBe(true);
    return true;
  }, { timeoutMs: waitMs, description: 'both real connectors sync and their items are readable' });
});

test('The queue settles text and reports judging and embedding still owed', async () => {
  const { daemon } = await getFixture();
  const owner = await getOwner();
  // This run has no sort implementation, provisioner, model weights, or provider stand-in.
  for (const part of ['sort stage', 'provisioner', 'embedding weights', 'provider stand-in']) {
    expect(daemon.owed).toContain(part);
  }
  await waitFor(async () => {
    const { sources, in_progress } = await status(owner);
    const chat = sources.find(({ account_id }) => account_id === wa.id);
    assert.ok(chat, 'Status lacks the WhatsApp account');
    assert.partialDeepStrictEqual(chat, { pending_extract: 0, parked_failures: 0 });
    expect(chat.pending_judge).toBeGreaterThan(0);
    expect(in_progress.embedding).toBeGreaterThan(0);
    return true;
  }, { timeoutMs: waitMs, description: 'text settled while real model work remains owed' });
});

test('MCP returns exact Private text and per-item Secure results while hiding Secret items', async () => {
  const owner = await getOwner();
  const secure = await getSecure();
  await prepareX(owner);
  const result = await search(owner, 'fernarium');
  expect(result.hits.find(({ item_id }) => item_id === privateId)?.secure).toBe(false);
  expect(await read(owner, [privateId])).toContain(privatePost.text);

  const requested = [privateId, ...waIds];
  const entries = readEntries(await read(secure, requested));
  expect(entries.map(({ item_id }) => item_id).sort()).toEqual([...requested].sort());
  const expectedText = [privatePost.text, ...waMessages.map(({ text }) => text)];
  for (const entry of entries) {
    expect(entry.secure).toBe(waIds.includes(entry.item_id));
    if (entry.text !== null) assert.equal(entry.text, expectedText[requested.indexOf(entry.item_id)]);
    else expect(entry.omitted_reason).toBeTruthy();
  }

  for (const caller of [owner, secure]) {
    expect((await search(caller, secretWord)).hits).toEqual([]);
    const blocks = await read(caller, [secretId, privateId]);
    expect(readEntries(blocks).map(({ item_id }) => item_id)).toEqual([privateId]);
    expect(blocks.join('\n')).not.toContain(secretWord);
  }
  // Absence from search/read alone would also pass if the item had been dropped. Require
  // a content-free tier receipt from the declared owner inspection operation as well.
  const inspected = await privacy(owner, { op: 'inspect_item', item_id: secretId });
  assert.partialDeepStrictEqual(inspected.detail, { tier: LEVEL_SECRET, tier_source: 'secret_screen' });
});

test('A manage rule changes the next read and list_rules pages', async () => {
  const owner = await getOwner();
  const secure = await getSecure();
  await prepareX(owner);
  await search(owner, 'fernarium');
  const before = readEntries(await read(owner, [privateId]));
  assert.deepStrictEqual(before, [{ item_id: privateId, text: privatePost.text, secure: false }]);
  const changed = await privacy(owner, { op: 'set_rule', target_kind: 'item', target_id: privateId, level: LEVEL_SECURE });
  expect(changed.change_id).toBeTruthy();
  const after = readEntries(await read(owner, [privateId]));
  assert.deepStrictEqual(after, [{ item_id: privateId, text: privatePost.text, secure: true }]);
  expect(await read(secure, [privateId])).toContain(privatePost.text);

  const first = await privacy(owner, { op: 'list_rules', limit: 1 });
  expect(first.rules).toHaveLength(1);
  assert.ok(first.next_cursor, 'First rule page lacks a continuation cursor');
  const next = await privacy(owner, { op: 'list_rules', limit: 1, cursor: first.next_cursor });
  expect(next.rules).toHaveLength(1);
  expect(next.next_cursor).toBeUndefined();
  expect([first.rules![0]!.target_id, next.rules![0]!.target_id].sort()).toEqual([x.source, privateId].sort());
});

test('Engine stops cleanly and restarts with its items, rules and surface token', async () => {
  const { daemon, options, handoverPath } = await getFixture();
  const owner = await getOwner();
  const secure = await getSecure();
  const ownerToken = owner.token;
  const secureToken = secure.token;
  const url = daemon.url;
  const oldRules = await privacy(owner, { op: 'list_rules' });
  await Promise.all([owner.close(), secure.close()]);
  await stopEngine();
  await expect(fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(waitMs) })).rejects.toThrow();
  // Give the restarted engine neither a live X feed nor a fresh WhatsApp hand-over.
  await upstream?.stop(true);
  upstream = undefined;
  await assert.rejects(access(handoverPath), { code: 'ENOENT' });

  const port = await enginePort();
  allowedOrigins.add(`http://${host}:${port}`);
  engine = await start({ ...options, port });
  await health(engine, ownerToken);
  const recoveredOwner = await surface(engine.url, ownerToken);
  const recoveredSecure = await surface(engine.url, secureToken);
  const recovered = readEntries(await read(recoveredSecure, [privateId, ...waIds, secretId]));
  expect(recovered.map(({ item_id }) => item_id).sort()).toEqual([privateId, ...waIds].sort());
  expect(recovered.find(({ item_id }) => item_id === privateId)?.text).toBe(privatePost.text);
  expect((await privacy(recoveredOwner, { op: 'list_rules' })).rules).toEqual(oldRules.rules);
});
