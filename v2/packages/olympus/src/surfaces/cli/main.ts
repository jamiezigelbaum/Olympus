// Local Olympus CLI (`olympus`): setup, status, doctor, list, read, search, answer.
// Client of /v1 only; uses only its own registered CLI bearer; single wait budget per call (R36).
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ItemFilter,
  LimitName,
  ListGroupBy,
  ListKind,
  ListSort,
  ReadOrder,
  ResolvedLimitEntry,
  SearchSort,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';
import type { IssuableTokenSurface, ManageResult } from '../../engine/api-types.ts';
import type { InstallFacts } from '../../install-defaults.ts';
import {
  ENGINE_DOWN_MESSAGE,
  EngineUnavailableError,
  createEngineSurfaceClient,
  findLimitValue,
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
  formatManagePlain,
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

export const createCliSurfaceClient = (
  options: Omit<EngineSurfaceClientOptions, 'surfaceKind'> = {},
): EngineSurfaceClient => createEngineSurfaceClient({ ...options, surfaceKind: 'cli' });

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
  'export',
  'backup',
  'export-all',
  'prioritize-judge',
  'delete',
  'folder-mode',
  'prune',
  'update',
  'tunnel',
  'push',
  'token',
]);
const USAGE =
  'Usage: olympus <setup|sign-in|status|doctor|list|read|search|answer|export|backup|export-all|prioritize-judge|delete|folder-mode|prune|update|tunnel|push|token> [options] [--json]\n';
const LIMITS_UNAVAILABLE_NOTE = 'Engine is not answering with limits; defaults are not shown.';

const VERB_HELP: Readonly<
  Record<string, readonly [string, readonly [string, string, LimitName?, LimitName?][]]>
> = {
  list: ['', [['--limit <n>', 'Max rows', 'LIST_DEFAULT_LIMIT', 'LIST_MAX_LIMIT']]],
  read: [
    ' [item_id...]',
    [
      ['--item-id <id>', 'Item IDs to read', undefined, 'READ_MAX_ITEMS'],
      [
        '--last-n <n>',
        'Recent messages',
        'READ_DEFAULT_WINDOW_MESSAGES',
        'READ_MAX_WINDOW_MESSAGES',
      ],
    ],
  ],
  search: [' <query>', [['--limit <n>', 'Max hits', 'SEARCH_DEFAULT_LIMIT', 'SEARCH_MAX_LIMIT']]],
  answer: [
    ' <question>',
    [['--item-id <id>', 'Item IDs to answer from', undefined, 'READ_MAX_ITEMS']],
  ],
  export: [
    ' <item_id>',
    [
      ['--item-id <id>', 'Item ID to export'],
      ['--out <path>', 'Output file path or directory (defaults to current directory)'],
    ],
  ],
};

async function formatCommandHelp(
  command: string,
  getClient: () => EngineSurfaceClient,
): Promise<string> {
  const spec = VERB_HELP[command];
  const usage = `Usage: olympus ${command}${spec?.[0] ?? ''} [options] [--json]`;
  if (!spec) {
    return `${usage}\n`;
  }
  let entries: readonly ResolvedLimitEntry[] | null = null;
  let note: string | null = null;
  try {
    entries = (await getClient().limits()).limits;
  } catch (err) {
    note = err instanceof EngineUnavailableError ? ENGINE_DOWN_MESSAGE : LIMITS_UNAVAILABLE_NOTE;
  }
  const lines = [
    usage,
    ...spec[1].map(([flag, label, defKey, maxKey]) => {
      const parts = entries
        ? [
            defKey ? `default ${findLimitValue(entries, defKey)}` : '',
            maxKey ? `max ${findLimitValue(entries, maxKey)}` : '',
          ].filter(Boolean)
        : [];
      return `  ${flag}  ${label}${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`;
    }),
    ...(note ? [note] : []),
  ];
  return `${lines.join('\n')}\n`;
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
  if (!p.command) {
    return { exitCode: 0, stdout: USAGE, stderr: '' };
  }
  if (!KNOWN_COMMANDS.has(p.command)) {
    return { exitCode: 2, stdout: '', stderr: `Unknown command: ${p.command}\n${USAGE}` };
  }

  const getClient = (): EngineSurfaceClient =>
    options.client ??
    createCliSurfaceClient(
      resolveSurfaceInstall(
        { dataDir: flagStr(p, 'data-dir'), port: flagInt(p, 'port') },
        options.installFacts,
      ),
    );

  const emit = <T>(data: T, formatPlain: (value: T) => string): RunCliResult =>
    formatCliOutput(data, asJson, formatPlain);

  try {
    if (p.bools.get('help') === true) {
      return { exitCode: 0, stdout: await formatCommandHelp(p.command, getClient), stderr: '' };
    }
    if (p.command === 'setup') {
      const res = await runCliSetup({
        dataDir: flagStr(p, 'data-dir'),
        port: flagInt(p, 'port'),
        dashboardBaseUrl: flagStr(p, 'dashboard-url'),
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

    if (p.command === 'push') {
      const source = (p.positionals[0] ?? flagStr(p, 'source') ?? '').trim();
      if (!source || !/^[a-z0-9-]+$/.test(source)) {
        return {
          exitCode: 2,
          stdout: '',
          stderr:
            'Usage: olympus push <source> [--install|--uninstall|--status] --url <engine-url> --token <ingest-token> [--account-id <id>] [--interval <seconds>] [--state-dir <dir>] [--watch <seconds>]\n',
        };
      }
      const isInstall = Boolean(p.bools.get('install'));
      const isUninstall = Boolean(p.bools.get('uninstall'));
      const isStatus = Boolean(p.bools.get('status'));
      const token = (flagStr(p, 'token') ?? '').trim();
      if (!isUninstall && !isStatus && !token) {
        return { exitCode: 2, stdout: '', stderr: 'push requires --token <ingest-token>\n' };
      }
      const helperName = `olympus-${source}-reader`;
      const bundledBin = join(
        resolveSurfaceInstall(
          { dataDir: flagStr(p, 'data-dir'), port: flagInt(p, 'port') },
          options.installFacts,
        ).dataDir,
        'bin',
        helperName,
      );
      const repoBin = fileURLToPath(
        new URL(`../../../../../connectors/${source}/bin/${helperName}`, import.meta.url),
      );
      const helperPath = existsSync(bundledBin) ? bundledBin : existsSync(repoBin) ? repoBin : '';
      if (!helperPath) {
        return {
          exitCode: 2,
          stdout: '',
          stderr: `No push reader helper found for source "${source}" (expected ${helperName}).\n`,
        };
      }
      const helperArgs: string[] = [];
      let stdinInput: string | undefined;
      if (isInstall) {
        helperArgs.push('--install', '--token-stdin');
        stdinInput = token;
      } else if (isUninstall) {
        helperArgs.push('--uninstall');
      } else if (isStatus) {
        helperArgs.push('--status');
      } else {
        helperArgs.push('--push', '--token', token);
      }
      const url = flagStr(p, 'url');
      if (url) helperArgs.push('--url', url);
      const accountId = flagStr(p, 'account-id');
      if (accountId) helperArgs.push('--account-id', accountId);
      const stateDir = flagStr(p, 'state-dir');
      if (stateDir) helperArgs.push('--state-dir', stateDir);
      const watch = flagInt(p, 'watch');
      if (watch !== undefined) helperArgs.push('--watch', String(watch));
      const interval = flagInt(p, 'interval');
      if (interval !== undefined) helperArgs.push('--interval', String(interval));
      if (p.bools.get('open-settings')) helperArgs.push('--open-settings');
      const res = spawnSync(helperPath, helperArgs, {
        encoding: 'utf8',
        ...(stdinInput !== undefined ? { input: stdinInput } : {}),
      });
      return {
        exitCode: res.status ?? 1,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? (res.error ? `${res.error.message}\n` : ''),
      };
    }

    const client = getClient();
    const turn: TurnFacts = {
      session_id: flagStr(p, 'session-id') ?? options.sessionId ?? `cli_${randomUUID()}`,
      session_kind: 'cli',
      sender_is_owner: true,
      supports_direct_send: false,
      approval_channel: 'approval_page',
    };
    const formatManage = (m: ManageResult): string => formatManagePlain(m, turn.session_id);
    const optStr = (k: string): string | undefined => flagStr(p, k) || undefined;
    const optFilter = (): ItemFilter | undefined => {
      const f = parseItemFilter(p);
      return Object.keys(f).length > 0 ? f : undefined;
    };
    const callId = optStr('call-id');
    const limitFor = async (
      flag: string,
      name: LimitName,
      apply = true,
    ): Promise<number | undefined> =>
      flagInt(p, flag) ??
      (apply && !callId ? findLimitValue((await client.limits()).limits, name) : undefined);
    // Single wait budget (R36): return running result and call_id immediately on first timeout.
    const finish = <T, U = T>(
      out: VerbOutcome<T>,
      format: (r: U) => string,
      select: (r: T) => U = (r) => r as unknown as U,
    ): RunCliResult =>
      out.status === 'running'
        ? emit(out, (r) => `Still running (call_id: ${r.call_id})\n`)
        : emit(select(out), format);

    switch (p.command) {
      case 'status':
        return finish(
          await client.manageTyped({ action: 'status' }, turn, callId),
          formatStatusPlain,
          (r) => (r as Extract<ManageResult, { readonly action: 'status' }>).data,
        );
      case 'doctor':
        return finish(
          await client.manageTyped(
            {
              action: 'doctor',
              ...(p.bools.get('fix') ? { fix: true } : {}),
              ...(p.bools.get('ingestion') ? { ingestion: true } : {}),
            },
            turn,
            callId,
          ),
          (r) => formatDoctorPlain(r as Extract<ManageResult, { readonly action: 'doctor' }>),
        );
      case 'list':
        return finish(
          await client.list(
            {
              ...parseItemFilter(p),
              kind: optStr('kind') as ListKind | undefined,
              group_by: optStr('group-by') as ListGroupBy | undefined,
              sort: optStr('sort') as ListSort | undefined,
              ...(p.bools.get('include-participants') ? { include_participants: true } : {}),
              limit: await limitFor('limit', 'LIST_DEFAULT_LIMIT'),
              cursor: optStr('cursor'),
              call_id: callId,
            },
            turn,
          ),
          formatListPlain,
        );
      case 'read': {
        const filter = optFilter();
        const itemIds = [...(flagList(p, 'item-id') ?? []), ...p.positionals];
        const conversationId = optStr('conversation-id');
        const span = optStr('span') ? parseSpan(optStr('span')!) : undefined;
        const needsWindow =
          itemIds.length === 0 && !span && (conversationId !== undefined || filter !== undefined);
        return finish(
          await client.read(
            {
              ...(itemIds.length > 0 ? { item_ids: itemIds } : {}),
              conversation_id: conversationId,
              last_n: await limitFor('last-n', 'READ_DEFAULT_WINDOW_MESSAGES', needsWindow),
              filter,
              order: optStr('order') as ReadOrder | undefined,
              cursor: optStr('cursor'),
              span,
              call_id: callId,
            },
            turn,
          ),
          formatReadPlain,
        );
      }
      case 'search': {
        const query = p.positionals.join(' ').trim();
        if (!query) {
          return { exitCode: 2, stdout: '', stderr: 'search requires a query\n' };
        }
        return finish(
          await client.search(
            {
              query,
              filter: optFilter(),
              sort: optStr('sort') as SearchSort | undefined,
              limit: await limitFor('limit', 'SEARCH_DEFAULT_LIMIT'),
              cursor: optStr('cursor'),
              call_id: callId,
            },
            turn,
          ),
          formatSearchPlain,
        );
      }
      case 'answer': {
        const question = p.positionals.join(' ').trim();
        if (!question) {
          return { exitCode: 2, stdout: '', stderr: 'answer requires a question\n' };
        }
        const itemIds = flagList(p, 'item-id');
        return finish(
          await client.answer(
            {
              question,
              ...(itemIds && itemIds.length > 0 ? { item_ids: itemIds } : {}),
              filter: optFilter(),
              conversation_id: optStr('conversation-id'),
              ...(p.bools.get('deep-read') ? { deep_read: true } : {}),
              call_id: callId,
            },
            turn,
          ),
          formatAnswerPlain,
        );
      }
      case 'export': {
        const itemId = (flagStr(p, 'item-id') ?? p.positionals[0] ?? '').trim();
        if (!itemId) {
          return { exitCode: 2, stdout: '', stderr: 'export requires an item_id\n' };
        }
        if (!client.exportOriginal) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'Original file export is not supported by this client\n',
          };
        }
        const exported = await client.exportOriginal(itemId, turn);
        const safeName =
          exported.filename
            .replace(/[\\/\0\r\n]+/g, '_')
            .replace(/^\.+/, '')
            .trim() || `${itemId}.bin`;
        const rawOut = optStr('out');
        let destPath: string;
        if (!rawOut) {
          destPath = resolve(safeName);
        } else {
          const resolvedOut = resolve(rawOut);
          let isDir = rawOut.endsWith('/');
          if (!isDir) {
            try {
              isDir = (await stat(resolvedOut)).isDirectory();
            } catch {
              isDir = false;
            }
          }
          destPath = isDir ? join(resolvedOut, safeName) : resolvedOut;
        }
        await mkdir(dirname(destPath), { recursive: true });
        await writeFile(destPath, exported.bytes, { mode: 0o600 });
        const summary = {
          item_id: exported.item_id || itemId,
          saved_path: destPath,
          filename: exported.filename,
          mime_type: exported.mime_type,
          size_bytes: exported.bytes.byteLength,
          sha256: exported.sha256,
          secure: exported.secure,
        };
        return {
          exitCode: 0,
          stdout: asJson
            ? formatJson(summary)
            : `Exported ${summary.filename} (${summary.size_bytes} bytes, ${summary.mime_type}) -> ${summary.saved_path}\nsha256: ${summary.sha256}\n`,
          stderr: '',
        };
      }
      case 'backup': {
        const out = optStr('out') ?? p.positionals[0];
        const passphrase = optStr('passphrase');
        if (!out || !passphrase) {
          return {
            exitCode: 2,
            stdout: '',
            stderr: 'backup requires --out <path> and --passphrase <passphrase>\n',
          };
        }
        return finish(
          await client.manage(
            {
              action: 'setup',
              op: 'backup',
              output_path: resolve(out),
              passphrase,
              ...(p.bools.has('include-media')
                ? { include_media: p.bools.get('include-media') }
                : {}),
              ...(p.bools.has('include-credentials')
                ? { include_credentials: p.bools.get('include-credentials') }
                : {}),
            },
            turn,
            callId,
          ),
          formatManage,
        );
      }
      case 'export-all': {
        const out = optStr('out') ?? p.positionals[0];
        if (!out) {
          return { exitCode: 2, stdout: '', stderr: 'export-all requires --out <dir>\n' };
        }
        const parsedFilter = parseItemFilter(p);
        const source = optStr('source');
        const accountId = optStr('account-id');
        const conversation = optStr('conversation');
        const conversationId = optStr('conversation-id');
        const folder = optStr('folder');
        const folderId = optStr('folder-id');
        return finish(
          await client.manage(
            {
              action: 'setup',
              op: 'export_all',
              out_dir: resolve(out),
              ...(source ? { source } : {}),
              ...(accountId ? { account_id: accountId } : {}),
              ...(conversation ? { conversation } : {}),
              ...(conversationId ? { conversation_id: conversationId } : {}),
              ...(folder ? { folder } : {}),
              ...(folderId ? { folder_id: folderId } : {}),
              ...(parsedFilter?.after !== undefined ? { after: parsedFilter.after } : {}),
              ...(parsedFilter?.before !== undefined ? { before: parsedFilter.before } : {}),
              ...(p.bools.has('top-level-only')
                ? { top_level_only: p.bools.get('top-level-only') }
                : {}),
            },
            turn,
            callId,
          ),
          formatManage,
        );
      }
      case 'prioritize-judge': {
        const clear = p.bools.get('clear') === true;
        const source = optStr('source');
        const accountId = optStr('account-id');
        const conversationId = optStr('conversation-id');
        const conversation =
          optStr('conversation') ??
          (!clear && !source && !accountId && !conversationId ? p.positionals[0] : undefined);
        if (!clear && !source && !accountId && !conversationId && !conversation) {
          return {
            exitCode: 2,
            stdout: '',
            stderr:
              'Usage: olympus prioritize-judge [--conversation <name> | --conversation-id <id> | --source <src> | --account-id <id> | --clear]\n',
          };
        }
        return finish(
          await client.manage(
            {
              action: 'setup',
              op: 'prioritize_judge',
              ...(clear ? { clear: true } : {}),
              ...(source ? { source } : {}),
              ...(accountId ? { account_id: accountId } : {}),
              ...(conversation ? { conversation } : {}),
              ...(conversationId ? { conversation_id: conversationId } : {}),
            },
            turn,
            callId,
          ),
          formatManage,
        );
      }
      case 'delete': {
        const source = optStr('source') ?? p.positionals[0];
        const accountId = optStr('account-id');
        if (!source && !accountId) {
          return {
            exitCode: 2,
            stdout: '',
            stderr: 'delete requires --source <source> or --account-id <id>\n',
          };
        }
        return finish(
          await client.manage(
            {
              action: 'setup',
              op: 'delete_source',
              ...(source ? { source } : {}),
              ...(accountId ? { account_id: accountId } : {}),
              ...(p.bools.get('remove-accounts') ? { remove_accounts: true } : {}),
            },
            turn,
            callId,
          ),
          formatManage,
        );
      }
      case 'folder-mode': {
        const folderFlag = optStr('folder');
        const folderId = optStr('folder-id');
        const folder = folderFlag ?? (folderId ? undefined : p.positionals[0]);
        const mode = folderFlag || folderId ? p.positionals[0] : p.positionals[1];
        if ((!folder && !folderId) || !mode) {
          return {
            exitCode: 2,
            stdout: '',
            stderr:
              'Usage: olympus folder-mode <folder-or-label> <full|names_only|skip|inherit> [--source <src>] [--account-id <id>]\n',
          };
        }
        if (mode !== 'full' && mode !== 'names_only' && mode !== 'skip' && mode !== 'inherit') {
          return {
            exitCode: 2,
            stdout: '',
            stderr: `Invalid sync mode "${mode}". Expected one of: full, names_only, skip, inherit.\n`,
          };
        }
        const source = optStr('source');
        const accountId = optStr('account-id');
        return finish(
          await client.manage(
            {
              action: 'setup',
              op: 'set_folder_sync_mode',
              sync_mode: mode,
              ...(folderId ? { folder_id: folderId } : { folder }),
              ...(source ? { source } : {}),
              ...(accountId ? { account_id: accountId } : {}),
            },
            turn,
            callId,
          ),
          formatManage,
        );
      }
      case 'prune': {
        const source = optStr('source');
        const accountId = optStr('account-id');
        const folderId = optStr('folder-id');
        const maxItems = flagInt(p, 'max-items');
        const junkOnly = p.bools.get('junk-only') === true;
        const skippedOnly = p.bools.get('skipped-folders-only') === true;
        if (junkOnly && skippedOnly) {
          return {
            exitCode: 2,
            stdout: '',
            stderr: 'Cannot combine --junk-only and --skipped-folders-only.\n',
          };
        }
        return finish(
          await client.manage(
            {
              action: 'setup',
              op: 'prune_filtered',
              ...(source ? { source } : {}),
              ...(accountId ? { account_id: accountId } : {}),
              ...(folderId ? { folder_id: folderId } : {}),
              ...(junkOnly ? { include_junk: true, include_skipped_folders: false } : {}),
              ...(skippedOnly ? { include_junk: false, include_skipped_folders: true } : {}),
              ...(p.bools.get('dry-run') ? { dry_run: true } : {}),
              ...(maxItems !== undefined ? { max_items: maxItems } : {}),
            },
            turn,
            callId,
          ),
          formatManage,
        );
      }
      case 'update': {
        const op = p.bools.get('now') ? 'update_now' : 'check_update';
        return finish(await client.manage({ action: 'setup', op }, turn, callId), formatManage);
      }
      case 'tunnel': {
        const sshHost = optStr('ssh-host') ?? p.positionals[0];
        if (!sshHost) {
          return { exitCode: 2, stdout: '', stderr: 'tunnel requires <ssh-host>\n' };
        }
        const localPort = flagInt(p, 'local-port');
        return finish(
          await client.manage(
            {
              action: 'setup',
              op: 'tunnel_info',
              ssh_host: sshHost,
              ...(localPort !== undefined ? { local_port: localPort } : {}),
            },
            turn,
            callId,
          ),
          (m) => `${m.summary}\n`,
        );
      }
      case 'token': {
        const sub = (p.positionals[0] ?? 'list').trim().toLowerCase();
        if (sub === 'list') {
          if (!client.listTokens) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'Token listing is not supported by this client\n',
            };
          }
          const res = await client.listTokens();
          return emit(res, (data) => {
            if (data.tokens.length === 0) return 'No surface tokens registered.\n';
            return (
              data.tokens
                .map((t) => {
                  const status = t.revoked_at !== null ? 'revoked' : 'active';
                  const secure = t.is_secure_model_agent ? ' [secure-agent]' : '';
                  const created = new Date(t.created_at).toISOString().slice(0, 19) + 'Z';
                  return `${t.id}\t${t.surface}\t${status}${secure}\t${t.label}\t${created}`;
                })
                .join('\n') + '\n'
            );
          });
        }
        if (sub === 'create' || sub === 'issue') {
          if (!client.issueToken) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'Token creation is not supported by this client\n',
            };
          }
          const label = (optStr('label') ?? p.positionals[1] ?? '').trim();
          if (!label) {
            return {
              exitCode: 2,
              stdout: '',
              stderr:
                'Usage: olympus token create --label <name> [--surface mcp|openclaw|relay] [--out <path>]\n',
            };
          }
          const rawSurface = (optStr('surface') ?? 'mcp').trim().toLowerCase();
          if (rawSurface !== 'mcp' && rawSurface !== 'openclaw' && rawSurface !== 'relay') {
            return {
              exitCode: 2,
              stdout: '',
              stderr: `Invalid surface "${rawSurface}". Expected one of: mcp, openclaw, relay.\n`,
            };
          }
          const issued = await client.issueToken({
            surface: rawSurface as IssuableTokenSurface,
            label,
            ...(p.bools.get('secure-agent') ? { is_secure_model_agent: true } : {}),
          });
          const rawOut = optStr('out');
          if (rawOut) {
            const destPath = resolve(rawOut);
            await mkdir(dirname(destPath), { recursive: true });
            const fh = await open(destPath, 'wx', 0o600);
            try {
              await fh.writeFile(`${issued.token}\n`, 'utf8');
              await fh.chmod(0o600);
              await fh.sync();
            } finally {
              await fh.close();
            }
            const payload = {
              token_id: issued.record.id,
              surface: issued.record.surface,
              label: issued.record.label,
              is_secure_model_agent: issued.record.is_secure_model_agent,
              saved_path: destPath,
            };
            return emit(
              payload,
              (d) =>
                `Created ${d.surface} token "${d.label}" (${d.token_id})\nSaved to: ${d.saved_path} (mode 0600)\nUse with MCP: olympus mcp --token-file "${d.saved_path}"\n`,
            );
          }
          return emit(
            issued,
            (d) =>
              `Created ${d.record.surface} token "${d.record.label}" (${d.record.id})\nToken (shown once): ${d.token}\n`,
          );
        }
        if (sub === 'revoke') {
          if (!client.revokeToken) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'Token revocation is not supported by this client\n',
            };
          }
          const tokenId = (optStr('id') ?? p.positionals[1] ?? '').trim();
          if (!tokenId) {
            return { exitCode: 2, stdout: '', stderr: 'Usage: olympus token revoke <token_id>\n' };
          }
          const revoked = await client.revokeToken(tokenId);
          return emit(revoked, (d) => `Revoked token ${d.token_id}.\n`);
        }
        return {
          exitCode: 2,
          stdout: '',
          stderr: 'Usage: olympus token <list|create|revoke> [options]\n',
        };
      }
      default:
        return { exitCode: 2, stdout: '', stderr: `Unknown command: ${p.command}\n${USAGE}` };
    }
  } catch (err) {
    const isSetup = err instanceof CliSetupError;
    const msg =
      err instanceof EngineUnavailableError
        ? ENGINE_DOWN_MESSAGE
        : err instanceof Error
          ? err.message
          : String(err);
    return asJson
      ? {
          exitCode: 1,
          stdout: formatJson({
            ok: false,
            error: msg,
            ...(isSetup ? { created: err.created } : {}),
          }),
          stderr: '',
        }
      : { exitCode: 1, stdout: '', stderr: isSetup ? formatSetupErrorPlain(err) : `${msg}\n` };
  }
}

if (
  typeof process !== 'undefined' &&
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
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
