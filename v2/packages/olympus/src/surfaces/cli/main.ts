// Local Olympus CLI (`olympus`): setup, status, doctor, list, read, search, answer, import.
// Client of /v1 only; uses only its own registered CLI bearer; single wait budget per call (R36).
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  AnswerInput,
  ListGroupBy,
  ListInput,
  ListKind,
  ListSort,
  NormalizedBatch,
  NormalizedItem,
  ReadInput,
  ReadOrder,
  SearchInput,
  SearchSort,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';
import type { IngestRequest, IngestResponse, ManageResult } from '../../engine/api-types.ts';
import {
  ENGINE_DOWN_MESSAGE,
  EngineUnavailableError,
  createEngineSurfaceClient,
  findLimitValue,
  type EngineSurfaceClient,
  type EngineSurfaceClientOptions,
} from '../mcp/client.ts';
import {
  flagInt,
  flagList,
  flagStr,
  parseArgv,
  parseItemFilter,
  parseSpan,
  type ParsedArgs,
} from './args.ts';
import {
  formatAnswerPlain,
  formatDoctorPlain,
  formatImportPlain,
  formatJson,
  formatListPlain,
  formatReadPlain,
  formatSearchPlain,
  formatSetupPlain,
  formatStatusPlain,
} from './format.ts';
import { DEFAULT_SETUP_PROVISIONER, runCliSetup, type CliSetupProvisioner } from './setup.ts';

export function createCliSurfaceClient(
  options: Omit<EngineSurfaceClientOptions, 'surfaceKind'> = {},
): EngineSurfaceClient {
  return createEngineSurfaceClient({ ...options, surfaceKind: 'cli' });
}

export interface RunCliOptions {
  readonly client?: EngineSurfaceClient;
  readonly setupProvisioner?: CliSetupProvisioner;
  readonly sessionId?: string;
}

export interface RunCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const USAGE =
  'Usage: olympus <setup|status|doctor|list|read|search|answer|import> [options] [--json]\n';

async function runImportFile(
  filePath: string,
  p: ParsedArgs,
  client: EngineSurfaceClient,
): Promise<IngestResponse> {
  const raw = (await readFile(filePath, 'utf8')).trim();
  if (!raw) {
    throw new Error(`Import file is empty: ${filePath}`);
  }
  let accountId = flagStr(p, 'account-id');
  let source = flagStr(p, 'source');
  let part = flagStr(p, 'part') ?? 'import';
  let doc: Record<string, unknown> | null = null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      doc = v as Record<string, unknown>;
    }
  } catch {
    // Treat as JSONL when not a single JSON object.
  }

  let batch: NormalizedBatch;
  if (doc?.batch && typeof doc.batch === 'object' && !Array.isArray(doc.batch)) {
    accountId ??= typeof doc.account_id === 'string' ? doc.account_id : undefined;
    source ??= typeof doc.source === 'string' ? doc.source : undefined;
    part = flagStr(p, 'part') ?? (typeof doc.part === 'string' ? doc.part : 'import');
    batch = doc.batch as NormalizedBatch;
  } else if (doc) {
    batch = Array.isArray(doc.items)
      ? (doc as unknown as NormalizedBatch)
      : { items: [doc as unknown as NormalizedItem] };
  } else {
    const items = raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as NormalizedItem);
    batch = { items };
  }
  if (!accountId || !source) {
    throw new Error('import requires --source and --account-id (or fields in JSON envelope)');
  }

  const status = await client.status();
  const maxItems = Math.max(1, findLimitValue(status.limits, 'PUSH_BATCH_MAX_ITEMS'));
  let accepted = 0;
  let created = 0;
  let updated = 0;
  let rejected = 0;
  const errors: NonNullable<IngestResponse['errors']>[number][] = [];
  for (let i = 0; i < Math.max(1, batch.items.length); i += maxItems) {
    const res = await client.ingest({
      account_id: accountId,
      source,
      part,
      batch: {
        ...batch,
        items: batch.items.slice(i, i + maxItems),
        ...(i > 0 ? { conversations: undefined, folders: undefined, edges: undefined } : {}),
      },
    } satisfies IngestRequest);
    accepted += res.accepted;
    created += res.created;
    updated += res.updated;
    rejected += res.rejected;
    if (res.errors) {
      errors.push(...res.errors);
    }
  }
  return {
    accepted,
    created,
    updated,
    rejected,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<RunCliResult> {
  let p: ParsedArgs;
  try {
    p = parseArgv(argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exitCode: 2, stdout: '', stderr: `${msg}\n` };
  }
  const asJson = p.bools.get('json') === true;
  if (!p.command || p.bools.get('help') === true) {
    return { exitCode: 0, stdout: USAGE, stderr: '' };
  }

  const emit = (data: unknown, plain: string): RunCliResult => ({
    exitCode: 0,
    stdout: asJson ? formatJson(data) : plain,
    stderr: '',
  });

  try {
    if (p.command === 'setup') {
      const res = await runCliSetup({
        dataDir: flagStr(p, 'data-dir'),
        port: flagInt(p, 'port'),
        provisioner: options.setupProvisioner,
      });
      return emit(res, formatSetupPlain(res));
    }

    const client =
      options.client ??
      createCliSurfaceClient({ dataDir: flagStr(p, 'data-dir'), port: flagInt(p, 'port') });
    const turn: TurnFacts = {
      session_id: options.sessionId ?? `cli_${randomUUID()}`,
      session_kind: 'cli',
      sender_is_owner: true,
      supports_direct_send: false,
      approval_channel: 'approval_page',
    };
    const callId = flagStr(p, 'call-id');

    const runVerb = async <T>(
      invoke: (cid?: string) => Promise<VerbOutcome<T>>,
      format: (r: T) => string,
    ): Promise<RunCliResult> => {
      // Single wait budget (R36): return running result and call_id immediately on first timeout.
      const out = await invoke(callId);
      if (out.status === 'running') {
        return emit(out, `Still running (call_id: ${out.call_id})\n`);
      }
      return emit(out, format(out));
    };

    switch (p.command) {
      case 'status': {
        const res = await client.status();
        return emit(res, formatStatusPlain(res));
      }
      case 'doctor':
        return await runVerb(
          (cid) =>
            client.manageTyped(
              { action: 'doctor', ...(p.bools.get('fix') ? { fix: true } : {}) },
              turn,
              cid,
            ),
          (r) => formatDoctorPlain(r as Extract<ManageResult, { readonly action: 'doctor' }>),
        );
      case 'list': {
        const base: ListInput = {
          ...parseItemFilter(p),
          ...(flagStr(p, 'kind') ? { kind: flagStr(p, 'kind') as ListKind } : {}),
          ...(flagStr(p, 'group-by') ? { group_by: flagStr(p, 'group-by') as ListGroupBy } : {}),
          ...(flagStr(p, 'sort') ? { sort: flagStr(p, 'sort') as ListSort } : {}),
          ...(flagInt(p, 'limit') !== undefined ? { limit: flagInt(p, 'limit') } : {}),
          ...(flagStr(p, 'cursor') ? { cursor: flagStr(p, 'cursor') } : {}),
        };
        return await runVerb(
          (cid) => client.list({ ...base, ...(cid ? { call_id: cid } : {}) }, turn),
          formatListPlain,
        );
      }
      case 'read': {
        const filter = parseItemFilter(p);
        const itemIds = [...(flagList(p, 'item-id') ?? []), ...p.positionals];
        const base: ReadInput = {
          ...(itemIds.length > 0 ? { item_ids: itemIds } : {}),
          ...(flagStr(p, 'conversation-id')
            ? { conversation_id: flagStr(p, 'conversation-id') }
            : {}),
          ...(flagInt(p, 'last-n') !== undefined ? { last_n: flagInt(p, 'last-n') } : {}),
          ...(Object.keys(filter).length > 0 ? { filter } : {}),
          ...(flagStr(p, 'order') ? { order: flagStr(p, 'order') as ReadOrder } : {}),
          ...(flagStr(p, 'cursor') ? { cursor: flagStr(p, 'cursor') } : {}),
          ...(flagStr(p, 'span') ? { span: parseSpan(flagStr(p, 'span')!) } : {}),
        };
        return await runVerb(
          (cid) => client.read({ ...base, ...(cid ? { call_id: cid } : {}) }, turn),
          formatReadPlain,
        );
      }
      case 'search': {
        const query = p.positionals.join(' ').trim();
        if (!query) {
          return { exitCode: 2, stdout: '', stderr: 'search requires a query\n' };
        }
        const filter = parseItemFilter(p);
        const base: SearchInput = {
          query,
          ...(Object.keys(filter).length > 0 ? { filter } : {}),
          ...(flagStr(p, 'sort') ? { sort: flagStr(p, 'sort') as SearchSort } : {}),
          ...(flagInt(p, 'limit') !== undefined ? { limit: flagInt(p, 'limit') } : {}),
          ...(flagStr(p, 'cursor') ? { cursor: flagStr(p, 'cursor') } : {}),
        };
        return await runVerb(
          (cid) => client.search({ ...base, ...(cid ? { call_id: cid } : {}) }, turn),
          formatSearchPlain,
        );
      }
      case 'answer': {
        const question = p.positionals.join(' ').trim();
        if (!question) {
          return { exitCode: 2, stdout: '', stderr: 'answer requires a question\n' };
        }
        const filter = parseItemFilter(p);
        const itemIds = flagList(p, 'item-id');
        const base: AnswerInput = {
          question,
          ...(itemIds && itemIds.length > 0 ? { item_ids: itemIds } : {}),
          ...(Object.keys(filter).length > 0 ? { filter } : {}),
          ...(flagStr(p, 'conversation-id')
            ? { conversation_id: flagStr(p, 'conversation-id') }
            : {}),
          ...(p.bools.get('deep-read') ? { deep_read: true } : {}),
        };
        return await runVerb(
          (cid) => client.answer({ ...base, ...(cid ? { call_id: cid } : {}) }, turn),
          formatAnswerPlain,
        );
      }
      case 'import': {
        const filePath = p.positionals[0];
        if (!filePath) {
          return { exitCode: 2, stdout: '', stderr: 'import requires a file path\n' };
        }
        const res = await runImportFile(filePath, p, client);
        return emit(res, formatImportPlain(res));
      }
      default:
        return { exitCode: 2, stdout: '', stderr: `Unknown command: ${p.command}\n${USAGE}` };
    }
  } catch (err) {
    const msg =
      err instanceof EngineUnavailableError
        ? ENGINE_DOWN_MESSAGE
        : err instanceof Error
          ? err.message
          : String(err);
    return asJson
      ? { exitCode: 1, stdout: formatJson({ ok: false, error: msg }), stderr: '' }
      : { exitCode: 1, stdout: '', stderr: `${msg}\n` };
  }
}

const isMain =
  typeof process !== 'undefined' &&
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const res = await runCli(process.argv.slice(2), {
    setupProvisioner: DEFAULT_SETUP_PROVISIONER,
  });
  if (res.stdout) {
    process.stdout.write(res.stdout);
  }
  if (res.stderr) {
    process.stderr.write(res.stderr);
  }
  process.exit(res.exitCode);
}
