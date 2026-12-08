// Local Olympus CLI (`olympus`): setup, status, doctor, list, read, search, answer, import.
// Client of /v1 only; never prints Secure text in Milestone 1 and never unlocks itself from a stored secret.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  DEFAULT_LIMITS,
  type AnswerInput, type ItemFilter, type ListGroupBy, type ListInput, type ListKind,
  type ListSort, type MediaKind, type NormalizedBatch, type NormalizedItem, type ReadInput,
  type ReadOrder, type ReadSpan, type SearchInput, type SearchSort, type TurnFacts, type VerbOutcome,
} from '@olympus/memory-core';
import type { IngestRequest, IngestResponse, ManageResult } from '../../engine/api-types.ts';
import {
  ENGINE_DOWN_MESSAGE, EngineUnavailableError, createEngineSurfaceClient,
  type EngineSurfaceClient, type EngineSurfaceClientOptions,
} from '../mcp/client.ts';
import {
  formatAnswerPlain, formatDoctorPlain, formatImportPlain, formatJson, formatListPlain,
  formatReadPlain, formatSearchPlain, formatSetupPlain, formatStatusPlain,
  sanitizeAnswerForCli, sanitizeListForCli, sanitizeReadForCli, sanitizeSearchForCli,
} from './format.ts';
import { runCliSetup, type CliSetupAdapter } from './setup.ts';

export const createCliSurfaceClient = (options: Omit<EngineSurfaceClientOptions, 'surfaceKind'> = {}): EngineSurfaceClient =>
  createEngineSurfaceClient({ ...options, surfaceKind: 'cli' });

export interface RunCliOptions { readonly client?: EngineSurfaceClient; readonly setupAdapter?: CliSetupAdapter; readonly sessionId?: string }
export interface RunCliResult { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
interface ParsedArgs {
  readonly command: string; readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, readonly string[]>; readonly bools: ReadonlyMap<string, boolean>;
}

const VALUE_FLAGS = new Set([
  'data-dir', 'port', 'token-path', 'source', 'account-id', 'conversation-id', 'conversation-query',
  'folder', 'person', 'author', 'parent-item-id', 'media-kind', 'date-field', 'after', 'before',
  'kind', 'group-by', 'sort', 'limit', 'cursor', 'call-id', 'item-id', 'last-n', 'order', 'span', 'part',
]);
const STRING_FILTERS: readonly [string, keyof ItemFilter][] = [
  ['account-id', 'account_id'], ['conversation-id', 'conversation_id'], ['conversation-query', 'conversation_query'],
  ['folder', 'folder'], ['person', 'person'], ['author', 'author'], ['parent-item-id', 'parent_item_id'], ['date-field', 'date_field'],
];
const USAGE = 'Usage: olympus <setup|status|doctor|list|read|search|answer|import> [options] [--json]\n';

function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const bools = new Map<string, boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith('--')) { positionals.push(tok); continue; }
    const body = tok.slice(2), eq = body.indexOf('='), key = eq >= 0 ? body.slice(0, eq) : body;
    if (eq >= 0) flags.set(key, [...(flags.get(key) ?? []), body.slice(eq + 1)]);
    else if (key.startsWith('no-')) bools.set(key.slice('no-'.length), false);
    else if (VALUE_FLAGS.has(key)) {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for --${key}`);
      flags.set(key, [...(flags.get(key) ?? []), next]);
    } else bools.set(key, true);
  }
  return { command: positionals[0] ?? '', positionals: positionals.slice(1), flags, bools };
}

const str = (p: ParsedArgs, k: string): string | undefined => p.flags.get(k)?.at(-1);
const list = (p: ParsedArgs, k: string): readonly string[] | undefined => p.flags.get(k);
const int = (p: ParsedArgs, k: string): number | undefined => {
  const v = str(p, k);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`--${k} must be an integer`);
  return n;
};
const ts = (p: ParsedArgs, k: string): number | undefined => {
  const v = str(p, k);
  if (v === undefined) return undefined;
  const n = /^-?\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid timestamp for --${k}: ${v}`);
  return n;
};

function parseItemFilter(p: ParsedArgs): ItemFilter {
  const f: Record<string, unknown> = {};
  const sources = list(p, 'source'), mediaKinds = list(p, 'media-kind') as readonly MediaKind[] | undefined;
  if (sources?.length) f.source = sources.length === 1 ? sources[0]! : [...sources];
  for (const [flag, key] of STRING_FILTERS) { const v = str(p, flag); if (v) f[key] = v; }
  if (p.bools.has('from-me')) f.from_me = p.bools.get('from-me');
  if (p.bools.has('has-attachment')) f.has_attachment = p.bools.get('has-attachment');
  if (mediaKinds?.length) f.media_kind = mediaKinds.length === 1 ? mediaKinds[0]! : [...mediaKinds];
  const after = ts(p, 'after'), before = ts(p, 'before');
  if (after !== undefined) f.after = after;
  if (before !== undefined) f.before = before;
  return f as ItemFilter;
}

function parseSpan(raw: string): ReadSpan {
  const [item_id, s, e, widen, extra] = raw.split(':');
  const start_char = Number(s), end_char = Number(e);
  if (!item_id || !s || !e || extra !== undefined || !Number.isInteger(start_char) || !Number.isInteger(end_char)) {
    throw new Error('--span must be item_id:start_char:end_char[:none|section]');
  }
  return { item_id, start_char, end_char, ...(widen ? { widen: widen as ReadSpan['widen'] } : {}) };
}

async function resolveOutcome<T>(invoke: (callId?: string) => Promise<VerbOutcome<T>>, initialCallId?: string): Promise<VerbOutcome<T>> {
  let callId = initialCallId;
  for (let i = 0; i <= DEFAULT_LIMITS.CONNECTOR_HTTP_MAX_RETRIES; i += 1) {
    const res = await invoke(callId);
    if (res.status === 'done') return res;
    callId = res.call_id;
  }
  return invoke(callId);
}

async function runImportFile(filePath: string, p: ParsedArgs, client: EngineSurfaceClient): Promise<IngestResponse> {
  const raw = (await readFile(filePath, 'utf8')).trim();
  if (!raw) throw new Error(`Import file is empty: ${filePath}`);
  let accountId = str(p, 'account-id'), source = str(p, 'source'), part = str(p, 'part') ?? 'import';
  let doc: Record<string, unknown> | null = null;
  try { const v = JSON.parse(raw) as unknown; if (v && typeof v === 'object' && !Array.isArray(v)) doc = v as Record<string, unknown>; } catch { /* JSONL */ }
  let batch: NormalizedBatch;
  if (doc?.batch && typeof doc.batch === 'object' && !Array.isArray(doc.batch)) {
    accountId ??= typeof doc.account_id === 'string' ? doc.account_id : undefined;
    source ??= typeof doc.source === 'string' ? doc.source : undefined;
    part = str(p, 'part') ?? (typeof doc.part === 'string' ? doc.part : 'import');
    batch = doc.batch as NormalizedBatch;
  } else if (doc) {
    batch = Array.isArray(doc.items) ? (doc as unknown as NormalizedBatch) : { items: [doc as unknown as NormalizedItem] };
  } else batch = { items: raw.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l) as NormalizedItem) };
  if (!accountId || !source) throw new Error('import requires --source and --account-id (or fields in JSON envelope)');

  const maxItems = DEFAULT_LIMITS.PUSH_BATCH_MAX_ITEMS;
  let accepted = 0, created = 0, updated = 0, rejected = 0;
  const errors: NonNullable<IngestResponse['errors']>[number][] = [];
  for (let i = 0; i < Math.max(1, batch.items.length); i += maxItems) {
    const r = await client.ingest({
      account_id: accountId, source, part,
      batch: { ...batch, items: batch.items.slice(i, i + maxItems), ...(i > 0 ? { conversations: undefined, folders: undefined, edges: undefined } : {}) },
    } satisfies IngestRequest);
    accepted += r.accepted; created += r.created; updated += r.updated; rejected += r.rejected;
    if (r.errors) errors.push(...r.errors);
  }
  return { accepted, created, updated, rejected, ...(errors.length > 0 ? { errors } : {}) };
}

export async function runCli(argv: readonly string[], options: RunCliOptions = {}): Promise<RunCliResult> {
  let p: ParsedArgs;
  try { p = parseArgv(argv); } catch (err) { return { exitCode: 2, stdout: '', stderr: `${err instanceof Error ? err.message : String(err)}\n` }; }
  const asJson = p.bools.get('json') === true;
  if (!p.command || p.bools.get('help') === true) return { exitCode: 0, stdout: USAGE, stderr: '' };

  const client = options.client ?? createCliSurfaceClient({ dataDir: str(p, 'data-dir'), port: int(p, 'port'), tokenPath: str(p, 'token-path') });
  const turn: TurnFacts = {
    session_id: options.sessionId ?? `cli_${randomUUID()}`, session_kind: 'cli',
    sender_is_owner: true, supports_direct_send: false, approval_channel: 'approval_page',
  };
  const emit = (data: unknown, plain: string): RunCliResult => ({ exitCode: 0, stdout: asJson ? formatJson(data) : plain, stderr: '' });
  const runVerb = async <T, S>(invoke: (cid?: string) => Promise<VerbOutcome<T>>, sanitize: (r: T) => S, format: (r: S) => string): Promise<RunCliResult> => {
    const out = await resolveOutcome(invoke, str(p, 'call-id'));
    if (out.status === 'running') return emit(out, `Still running (call_id: ${out.call_id})\n`);
    const safe = sanitize(out);
    return emit(safe, format(safe));
  };

  try {
    switch (p.command) {
      case 'setup': {
        const res = await runCliSetup({ dataDir: str(p, 'data-dir'), port: int(p, 'port'), client, adapter: options.setupAdapter });
        return emit(res, formatSetupPlain(res));
      }
      case 'status': { const res = await client.status(); return emit(res, formatStatusPlain(res)); }
      case 'doctor':
        return await runVerb(
          (cid) => client.manageTyped({ action: 'doctor', ...(p.bools.get('fix') ? { fix: true } : {}) }, turn, cid),
          (r) => r as Extract<ManageResult, { readonly action: 'doctor' }>, formatDoctorPlain,
        );
      case 'list': {
        const base: ListInput = {
          ...parseItemFilter(p),
          ...(str(p, 'kind') ? { kind: str(p, 'kind') as ListKind } : {}),
          ...(str(p, 'group-by') ? { group_by: str(p, 'group-by') as ListGroupBy } : {}),
          ...(str(p, 'sort') ? { sort: str(p, 'sort') as ListSort } : {}),
          ...(int(p, 'limit') !== undefined ? { limit: int(p, 'limit') } : {}),
          ...(str(p, 'cursor') ? { cursor: str(p, 'cursor') } : {}),
        };
        return await runVerb((cid) => client.list({ ...base, ...(cid ? { call_id: cid } : {}) }, turn), sanitizeListForCli, formatListPlain);
      }
      case 'read': {
        const filter = parseItemFilter(p), itemIds = [...(list(p, 'item-id') ?? []), ...p.positionals];
        const base: ReadInput = {
          ...(itemIds.length ? { item_ids: itemIds } : {}),
          ...(str(p, 'conversation-id') ? { conversation_id: str(p, 'conversation-id') } : {}),
          ...(int(p, 'last-n') !== undefined ? { last_n: int(p, 'last-n') } : {}),
          ...(Object.keys(filter).length ? { filter } : {}),
          ...(str(p, 'order') ? { order: str(p, 'order') as ReadOrder } : {}),
          ...(str(p, 'cursor') ? { cursor: str(p, 'cursor') } : {}),
          ...(str(p, 'span') ? { span: parseSpan(str(p, 'span')!) } : {}),
        };
        return await runVerb((cid) => client.read({ ...base, ...(cid ? { call_id: cid } : {}) }, turn), sanitizeReadForCli, formatReadPlain);
      }
      case 'search': {
        const query = p.positionals.join(' ').trim();
        if (!query) return { exitCode: 2, stdout: '', stderr: 'search requires a query\n' };
        const filter = parseItemFilter(p);
        const base: SearchInput = {
          query, ...(Object.keys(filter).length ? { filter } : {}),
          ...(str(p, 'sort') ? { sort: str(p, 'sort') as SearchSort } : {}),
          ...(int(p, 'limit') !== undefined ? { limit: int(p, 'limit') } : {}),
          ...(str(p, 'cursor') ? { cursor: str(p, 'cursor') } : {}),
        };
        return await runVerb((cid) => client.search({ ...base, ...(cid ? { call_id: cid } : {}) }, turn), sanitizeSearchForCli, formatSearchPlain);
      }
      case 'answer': {
        const question = p.positionals.join(' ').trim();
        if (!question) return { exitCode: 2, stdout: '', stderr: 'answer requires a question\n' };
        const filter = parseItemFilter(p), itemIds = list(p, 'item-id');
        const base: AnswerInput = {
          question, ...(itemIds?.length ? { item_ids: itemIds } : {}), ...(Object.keys(filter).length ? { filter } : {}),
          ...(str(p, 'conversation-id') ? { conversation_id: str(p, 'conversation-id') } : {}),
          ...(p.bools.get('deep-read') ? { deep_read: true } : {}),
        };
        return await runVerb((cid) => client.answer({ ...base, ...(cid ? { call_id: cid } : {}) }, turn), sanitizeAnswerForCli, formatAnswerPlain);
      }
      case 'import': {
        const filePath = p.positionals[0];
        if (!filePath) return { exitCode: 2, stdout: '', stderr: 'import requires a file path\n' };
        const res = await runImportFile(filePath, p, client);
        return emit(res, formatImportPlain(res));
      }
      default:
        return { exitCode: 2, stdout: '', stderr: `Unknown command: ${p.command}\n${USAGE}` };
    }
  } catch (err) {
    const msg = err instanceof EngineUnavailableError ? ENGINE_DOWN_MESSAGE : (err instanceof Error ? err.message : String(err));
    return asJson ? { exitCode: 1, stdout: formatJson({ ok: false, error: msg }), stderr: '' } : { exitCode: 1, stdout: '', stderr: `${msg}\n` };
  }
}

const isMain = typeof process !== 'undefined' && process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const res = await runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
