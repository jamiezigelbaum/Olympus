// Local Olympus CLI (`olympus`): setup, status, doctor, list, read, search, answer.
// Client of /v1 only; uses only its own registered CLI bearer; single wait budget per call (R36).
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AnswerInput,
  ListGroupBy,
  ListInput,
  ListKind,
  ListSort,
  ReadInput,
  ReadOrder,
  SearchInput,
  SearchSort,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';
import type { ManageResult } from '../../engine/api-types.ts';
import type { InstallFacts } from '../../install-defaults.ts';
import {
  ENGINE_DOWN_MESSAGE,
  EngineUnavailableError,
  createEngineSurfaceClient,
  readInstallFacts,
  resolveSurfaceInstall,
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
  formatCliOutput,
  formatDoctorPlain,
  formatJson,
  formatListPlain,
  formatReadPlain,
  formatSearchPlain,
  formatSetupErrorPlain,
  formatSetupPlain,
  formatStatusPlain,
} from './format.ts';
import {
  CliSetupError,
  DEFAULT_SETUP_PROVISIONER,
  runCliSetup,
  type CliSetupProvisioner,
} from './setup.ts';
import { formatSignInPlain, runCliSignIn } from './sign-in.ts';

export function createCliSurfaceClient(
  options: Omit<EngineSurfaceClientOptions, 'surfaceKind'> = {},
): EngineSurfaceClient {
  return createEngineSurfaceClient({ ...options, surfaceKind: 'cli' });
}

export interface RunCliOptions {
  readonly client?: EngineSurfaceClient;
  readonly setupProvisioner?: CliSetupProvisioner;
  readonly sessionId?: string;
  readonly installFacts?: InstallFacts;
}

export interface RunCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const KNOWN_COMMANDS = new Set([
  'setup',
  'sign-in',
  'status',
  'doctor',
  'list',
  'read',
  'search',
  'answer',
]);
const USAGE =
  'Usage: olympus <setup|sign-in|status|doctor|list|read|search|answer> [options] [--json]\n';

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
  if (!KNOWN_COMMANDS.has(p.command)) {
    return { exitCode: 2, stdout: '', stderr: `Unknown command: ${p.command}\n${USAGE}` };
  }

  const emit = <T>(data: T, formatPlain: (value: T) => string): RunCliResult =>
    formatCliOutput(data, asJson, formatPlain);

  try {
    if (p.command === 'setup') {
      const res = await runCliSetup({
        dataDir: flagStr(p, 'data-dir'),
        port: flagInt(p, 'port'),
        installFacts: options.installFacts,
        provisioner: options.setupProvisioner,
      });
      return emit(res, formatSetupPlain);
    }

    if (p.command === 'sign-in') {
      const source = p.positionals[0] ?? flagStr(p, 'source') ?? '';
      if (!source.trim()) {
        return { exitCode: 2, stdout: '', stderr: 'sign-in requires a source\n' };
      }
      const res = await runCliSignIn({
        source,
        dataDir: flagStr(p, 'data-dir'),
        port: flagInt(p, 'port'),
        installFacts: options.installFacts,
      });
      return emit(res, formatSignInPlain);
    }

    const client =
      options.client ??
      (() => {
        const install = resolveSurfaceInstall(
          { dataDir: flagStr(p, 'data-dir'), port: flagInt(p, 'port') },
          options.installFacts,
        );
        return createCliSurfaceClient({
          dataDir: install.dataDir,
          host: install.host,
          port: install.port,
        });
      })();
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
        return emit(out, (r) => `Still running (call_id: ${r.call_id})\n`);
      }
      return emit(out, format);
    };

    switch (p.command) {
      case 'status': {
        const res = await client.status();
        return emit(res, formatStatusPlain);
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
      default:
        return { exitCode: 2, stdout: '', stderr: `Unknown command: ${p.command}\n${USAGE}` };
    }
  } catch (err) {
    if (err instanceof CliSetupError) {
      return asJson
        ? {
            exitCode: 1,
            stdout: formatJson({ ok: false, error: err.message, created: err.created }),
            stderr: '',
          }
        : { exitCode: 1, stdout: '', stderr: formatSetupErrorPlain(err) };
    }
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
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const res = await runCli(process.argv.slice(2), {
    installFacts: readInstallFacts(process.platform, homedir(), process.env),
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
