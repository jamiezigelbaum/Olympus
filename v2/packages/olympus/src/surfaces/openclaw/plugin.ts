// OpenClaw plugin entry for Olympus 2.0 (Plan 5, 6, R18, R27, R36, M0 tests 3 & 6, A13).
// Zero top-level await; builds tool table from StatusResponse.limits; before_tool_call asks
// the engine via checkApproval and carries only approval ids; execute awaits any in-flight
// decision by host tool-call id and calls SurfaceClient directly.

import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  AnswerInput,
  ApprovalPromptRef,
  Limits,
  ListInput,
  ReadInput,
  ReadResult,
  SearchInput,
  SearchResult,
  SurfaceApprovalCheck,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';
import type { EngineReadResult, LimitsResponse, ManageOperation } from '../../engine/api-types.ts';
import { resolveInstall, type InstallFacts } from '../../install-defaults.ts';
import { createToolTable, type OlympusToolDefinition, type OlympusToolName } from '../tools.ts';
import {
  ENGINE_UNAVAILABLE_MESSAGE,
  EngineApiError,
  EngineUnavailableError,
  REFUSAL_MESSAGES,
  classifyRefusalKind,
  createOpenClawClient,
  fetchEngineLimits,
  formatDecisionFailureNotice,
  limitsFromStatusEntries,
  parseConfigPort,
  resolveTransportOptions,
  stripDirectSendHandoff,
  waitForVerbOutcome,
  type FailedApprovalDecision,
  type OpenClawSurfaceClient,
} from './client.ts';
import { executeDirectSend } from './direct-send.ts';
import {
  extractAgentId,
  extractHookTurnFacts,
  extractToolTurnFacts,
  isPrivateModelAgent,
  sanitizeTurnFacts,
} from './host-facts.ts';
import type {
  OpenClawBeforeToolCallEvent,
  OpenClawBeforeToolCallResult,
  OpenClawCronService,
  OpenClawGatewayServiceContext,
  OpenClawPluginApi,
  OpenClawPluginHostApi,
  OpenClawPluginOptions,
  OpenClawPluginToolContext,
  OpenClawToolResult,
  PluginHookToolContext,
} from './types.ts';

const OLYMPUS_TOOL_NAMES: readonly OlympusToolName[] = [
  'olympus_list',
  'olympus_read',
  'olympus_search',
  'olympus_answer',
  'olympus_manage',
];

interface SurfaceRuntime {
  readonly limits: Limits;
  readonly client: OpenClawSurfaceClient;
  readonly secureClient?: OpenClawSurfaceClient;
  readonly toolsByName: Readonly<Partial<Record<OlympusToolName, OlympusToolDefinition>>>;
}

interface PendingDecisionEntry {
  readonly sessionId: string;
  readonly promise: Promise<void>;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function isConfirmedApprovalDecision(
  decided: unknown,
  expectedApprovalId: string,
  expectedStatus: 'approved' | 'denied',
): boolean {
  if (!decided || typeof decided !== 'object' || Array.isArray(decided)) return false;
  const record = decided as Record<string, unknown>;
  return record.approval_id === expectedApprovalId && record.status === expectedStatus;
}

const textResult = (text: string, details?: unknown, isError?: boolean): OpenClawToolResult => ({
  content: [{ type: 'text', text }],
  ...(details !== undefined ? { details } : {}),
  ...(isError ? { isError: true } : {}),
});

function extractApproval(value: unknown): ApprovalPromptRef | undefined {
  const c = asRecord(asRecord(value).approval_required);
  return typeof c.approval_id === 'string' &&
    typeof c.approval_url === 'string' &&
    typeof c.expires_at === 'number' &&
    typeof c.summary === 'string'
    ? (c as unknown as ApprovalPromptRef)
    : undefined;
}

function buildApprovalCheck(
  toolName: string,
  params: unknown,
): SurfaceApprovalCheck<ManageOperation> | undefined {
  const args = asRecord(params);
  if (toolName === 'olympus_read') return { verb: 'read', input: args as unknown as ReadInput };
  if (toolName === 'olympus_export' && typeof args.item_id === 'string' && args.item_id.trim()) {
    return { verb: 'read', input: { item_ids: [args.item_id.trim()] } };
  }
  if (toolName === 'olympus_answer') {
    return { verb: 'answer', input: args as unknown as AnswerInput };
  }
  if (toolName === 'olympus_manage') {
    const { call_id: _ignored, ...operation } = args;
    return { verb: 'manage', operation: operation as unknown as ManageOperation };
  }
  return undefined;
}

const PROTECTED_WORKSPACE_ROOTS = new Set([
  '.git',
  '.gitignore',
  '.openclaw',
  '.env',
  'agents.md',
  'soul.md',
  'identity.md',
  'user.md',
  'heartbeat.md',
  'skills',
]);

function isProtectedWorkspaceRoot(segment: string): boolean {
  return PROTECTED_WORKSPACE_ROOTS.has(segment.toLowerCase());
}

function isEnoent(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOENT';
}

function isEexist(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'EEXIST';
}

function assertRelativeWithinWorkspace(wsReal: string, targetPath: string): string {
  const rel = relative(wsReal, targetPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('output_path escapes the agent workspace.');
  }
  const topSeg = rel.split(sep)[0] ?? '';
  if (!topSeg || isProtectedWorkspaceRoot(topSeg)) {
    throw new Error(`Refused to write inside protected workspace path "${topSeg}".`);
  }
  return rel;
}

function resolveAgentWorkspace(
  openClawConfig: unknown,
  agentId: string | undefined,
  toolContext?: OpenClawPluginToolContext,
): string | null {
  const direct = (toolContext as { readonly workspaceDir?: unknown } | undefined)?.workspaceDir;
  if (typeof direct === 'string' && isAbsolute(direct.trim())) return direct.trim();
  if (!agentId) return null;
  const agents = asRecord(asRecord(openClawConfig).agents);
  const entries = asRecord(agents.entries);
  const byEntry = asRecord(entries[agentId]).workspace;
  if (typeof byEntry === 'string' && isAbsolute(byEntry.trim())) return byEntry.trim();
  if (Array.isArray(agents.list)) {
    for (const raw of agents.list) {
      const rec = asRecord(raw);
      if (
        rec.id === agentId &&
        typeof rec.workspace === 'string' &&
        isAbsolute(rec.workspace.trim())
      ) {
        return rec.workspace.trim();
      }
    }
  }
  return null;
}

export async function resolveSafeWorkspaceExportPath(
  workspaceDir: string,
  rawOutputPath: unknown,
  filename: string,
): Promise<{ readonly wsReal: string; readonly absPath: string; readonly relPath: string }> {
  const safeName =
    filename
      .replace(/[\\/\0\r\n]+/g, '_')
      .replace(/^\.+/, '')
      .trim() || 'original.bin';
  const wsReal = await realpath(workspaceDir);
  const relInput =
    typeof rawOutputPath === 'string' && rawOutputPath.trim().length > 0
      ? rawOutputPath.trim()
      : join('outputs', safeName);
  if (relInput.includes('\0') || isAbsolute(relInput)) {
    throw new Error('output_path must be a relative path inside the agent workspace.');
  }
  const trailingSlash = relInput.endsWith('/') || relInput.endsWith('\\');
  let candidate = resolve(wsReal, relInput);
  if (trailingSlash) {
    candidate = join(candidate, safeName);
  }
  let rel = assertRelativeWithinWorkspace(wsReal, candidate);
  const segments = rel.split(sep);
  let cur = wsReal;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] ?? '';
    if (!seg || seg === '.' || seg === '..') {
      throw new Error('output_path contains an invalid path segment.');
    }
    cur = join(cur, seg);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(cur);
    } catch (err) {
      if (isEnoent(err)) break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error('output_path cannot traverse or target a symlink.');
    }
    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) {
        throw new Error('output_path parent is not a directory.');
      }
      continue;
    }
    if (st.isDirectory()) {
      candidate = join(candidate, safeName);
      rel = assertRelativeWithinWorkspace(wsReal, candidate);
      try {
        const finalSt = await lstat(candidate);
        if (finalSt.isSymbolicLink()) {
          throw new Error('output_path cannot traverse or target a symlink.');
        }
        if (!finalSt.isFile()) {
          throw new Error('output_path must target a regular file.');
        }
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
    } else if (!st.isFile()) {
      throw new Error('output_path must target a regular file.');
    }
  }
  return { wsReal, absPath: candidate, relPath: rel };
}

export async function writeWorkspaceExportFile(
  dest: { readonly wsReal: string; readonly absPath: string; readonly relPath: string },
  bytes: Uint8Array,
): Promise<void> {
  const parentRel = relative(dest.wsReal, dirname(dest.absPath));
  if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
    throw new Error('output_path escapes the agent workspace.');
  }
  if (parentRel) {
    const parentSegments = parentRel.split(sep);
    if (isProtectedWorkspaceRoot(parentSegments[0] ?? '')) {
      throw new Error(
        `Refused to write inside protected workspace path "${parentSegments[0] ?? ''}".`,
      );
    }
    let cur = dest.wsReal;
    for (const seg of parentSegments) {
      cur = join(cur, seg);
      try {
        await mkdir(cur, { mode: 0o700 });
      } catch (err) {
        if (!isEexist(err)) throw err;
      }
      const st = await lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('output_path cannot traverse a symlink or non-directory.');
      }
    }
  }
  const parentReal = await realpath(dirname(dest.absPath));
  if (parentReal !== dest.wsReal) {
    assertRelativeWithinWorkspace(dest.wsReal, parentReal);
  }
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fh = await open(dest.absPath, flags, 0o600);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error('output_path must target a regular file.');
    }
    await fh.writeFile(bytes);
  } finally {
    await fh.close();
  }
}

function formatSearchResult(result: SearchResult): OpenClawToolResult {
  const hasWithheld = result.hits.some((hit) => asRecord(hit).content_withheld === true);
  if (!hasWithheld) return textResult(JSON.stringify(result), result);
  const decorated = {
    ...result,
    hits: result.hits.map((hit) =>
      asRecord(hit).content_withheld === true
        ? { ...hit, display_note: 'Confidential, needs your approval' }
        : hit,
    ),
  };
  return textResult(JSON.stringify(decorated), result);
}

function formatError(err: unknown, signal?: AbortSignal): OpenClawToolResult {
  if (err instanceof EngineUnavailableError) {
    return textResult(ENGINE_UNAVAILABLE_MESSAGE, undefined, true);
  }
  if (!(err instanceof EngineApiError) && signal?.aborted) throw err;
  const code = err instanceof EngineApiError ? err.code : 'internal_error';
  const message = err instanceof EngineApiError ? err.message : REFUSAL_MESSAGES.internal_error;
  return textResult(message, { code, message }, true);
}

function executeViaClient(
  rt: SurfaceRuntime,
  client: OpenClawSurfaceClient,
  toolName: OlympusToolName,
  params: unknown,
  turn: TurnFacts,
  signal?: AbortSignal,
): Promise<unknown> {
  const args = asRecord(params);
  const cleanTurn = sanitizeTurnFacts(turn);
  const withCallId = <T>(cid?: string): T =>
    ({ ...args, ...(cid ? { call_id: cid } : {}) }) as unknown as T;

  return waitForVerbOutcome<unknown>(
    (cid): Promise<VerbOutcome<unknown>> => {
      switch (toolName) {
        case 'olympus_list':
          return client.list(withCallId<ListInput>(cid), cleanTurn, signal);
        case 'olympus_read':
          return client.read(withCallId<ReadInput>(cid), cleanTurn, signal);
        case 'olympus_search':
          return client.search(withCallId<SearchInput>(cid), cleanTurn, signal);
        case 'olympus_answer':
          return client.answer(withCallId<AnswerInput>(cid), cleanTurn, signal);
        case 'olympus_manage': {
          const { call_id: initialCallId, ...operation } = args;
          const callId = cid ?? (typeof initialCallId === 'string' ? initialCallId : undefined);
          return client.manage(operation as unknown as ManageOperation, cleanTurn, callId, signal);
        }
      }
    },
    { maxWaitMs: rt.limits.ASYNC_CALL_TTL_MS, signal },
  );
}

function attachDecisionFailureNotices(
  result: OpenClawToolResult,
  failures: readonly FailedApprovalDecision[],
): OpenClawToolResult {
  const notice = failures.map(formatDecisionFailureNotice).join(' ');
  if (result.isError) {
    const first = result.content[0]?.text ?? '';
    return {
      ...result,
      content: [
        { type: 'text', text: first ? `${notice}\n\n${first}` : notice },
        ...result.content.slice(1),
      ],
    };
  }
  return { ...result, content: [...result.content, { type: 'text', text: notice }] };
}

function readAmbientInstallFacts(): InstallFacts {
  return {
    platform: process.platform === 'darwin' ? 'darwin' : 'linux',
    home: homedir(),
    env: process.env,
  };
}

export function createOpenClawPlugin(options: OpenClawPluginOptions = {}) {
  return {
    id: 'olympus',
    name: 'Olympus',
    description: 'Thin OpenClaw surface client for the local Olympus 2.0 engine.',

    register(hostApi: OpenClawPluginHostApi): void {
      const api = hostApi as OpenClawPluginApi;
      const cfg = asRecord(api.pluginConfig);
      const cfgBase = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim() || undefined : undefined;
      const cfgPort = parseConfigPort(cfg.port);
      const install =
        (options.baseUrl ?? cfgBase) === undefined
          ? resolveInstall(
              cfgPort !== undefined ? { port: cfgPort } : {},
              options.installFacts ?? readAmbientInstallFacts(),
            )
          : undefined;
      const transportOpts = resolveTransportOptions(options, api.pluginConfig, install);

      const buildRuntime = (
        limitsRes: Pick<LimitsResponse, 'limits' | 'registered_sources'>,
      ): SurfaceRuntime => {
        const limits = limitsFromStatusEntries(limitsRes.limits);
        const client = createOpenClawClient({ ...transportOpts, limits });
        const secureClient = transportOpts.secureBearerToken
          ? createOpenClawClient({
              ...transportOpts,
              bearerToken: transportOpts.secureBearerToken,
              limits,
            })
          : undefined;
        const table = createToolTable({
          limits: limitsRes.limits,
          registry: options.registry,
          sourceIds: limitsRes.registered_sources,
        });
        const toolsByName: Partial<Record<OlympusToolName, OlympusToolDefinition>> = {};
        for (const entry of table) {
          toolsByName[entry.name] = entry;
        }
        return { limits, client, ...(secureClient ? { secureClient } : {}), toolsByName };
      };

      const clientForAgent = (
        rt: SurfaceRuntime,
        agentId: string | undefined,
      ): OpenClawSurfaceClient => {
        if (!rt.secureClient) return rt.client;
        return isPrivateModelAgent(api.config, options.verifySecureModelSlots, agentId)
          ? rt.client
          : rt.secureClient;
      };

      let runtime: SurfaceRuntime | undefined = options.initialStatus
        ? buildRuntime(options.initialStatus)
        : undefined;
      let bootstrapPromise: Promise<SurfaceRuntime> | undefined;

      const ensureRuntime = async (signal?: AbortSignal): Promise<SurfaceRuntime> => {
        if (runtime) return runtime;
        if (!bootstrapPromise) {
          bootstrapPromise = fetchEngineLimits(transportOpts, signal)
            .then((limitsRes) => {
              runtime = buildRuntime(limitsRes);
              return runtime;
            })
            .finally(() => {
              bootstrapPromise = undefined;
            });
        }
        return bootstrapPromise;
      };

      let hostCron: OpenClawCronService | undefined;
      const getCron = (): OpenClawCronService | undefined => {
        try {
          return options.getCron?.() ?? hostCron;
        } catch {
          return undefined;
        }
      };
      const pendingDecisions = new Map<string, PendingDecisionEntry>();
      const failedDecisions = new Map<string, FailedApprovalDecision[]>();

      const recordFailedDecision = (sessionId: string, failure: FailedApprovalDecision): void => {
        if (!sessionId) return;
        const list = failedDecisions.get(sessionId) ?? [];
        if (
          !list.some((item) => item.decision === failure.decision && item.kind === failure.kind)
        ) {
          list.push(failure);
          failedDecisions.set(sessionId, list);
        }
      };

      const finishReadResult = async (
        sessionId: string,
        result: OpenClawToolResult,
      ): Promise<OpenClawToolResult> => {
        if (!sessionId) return result;
        const inFlight: Promise<void>[] = [];
        for (const entry of pendingDecisions.values()) {
          if (entry.sessionId === sessionId) inFlight.push(entry.promise);
        }
        if (inFlight.length > 0) await Promise.all(inFlight);
        const failures = failedDecisions.get(sessionId);
        if (!failures || failures.length === 0) return result;
        failedDecisions.delete(sessionId);
        return attachDecisionFailureNotices(result, failures);
      };

      api.registerService?.({
        id: 'olympus-gateway-service',
        async start(ctx?: OpenClawGatewayServiceContext): Promise<void> {
          hostCron = ctx?.getCron?.();
          try {
            await ensureRuntime();
          } catch (err) {
            if (!(err instanceof EngineUnavailableError)) throw err;
          }
        },
        stop(): void {
          hostCron = undefined;
        },
      });

      const attachHook = (name: string, fn: (...args: unknown[]) => unknown): void => {
        if (typeof api.on === 'function') api.on(name, fn);
        else if (typeof api.registerHook === 'function') api.registerHook(name, fn);
      };

      attachHook('gateway_start', (_event: unknown, ctx?: unknown) => {
        const svc = asRecord(ctx) as OpenClawGatewayServiceContext;
        if (typeof svc.getCron === 'function') hostCron = svc.getCron();
        void ensureRuntime().catch(() => undefined);
      });

      async function formatDoneResult(
        client: OpenClawSurfaceClient,
        toolName: OlympusToolName,
        result: unknown,
        turn: TurnFacts,
      ): Promise<OpenClawToolResult> {
        if (toolName === 'olympus_read') {
          const readResult = result as EngineReadResult;
          let modelReply: ReadResult = stripDirectSendHandoff(readResult);
          if (readResult.direct_send_handoff) {
            const acked = await executeDirectSend(readResult.direct_send_handoff, {
              openClawConfig: api.config,
              sendDurableMessageBatch: options.sendDurableMessageBatch,
              saveMediaBuffer:
                options.saveMediaBuffer ??
                api.runtime?.media?.saveMediaBuffer ??
                api.runtime?.channel?.media?.saveMediaBuffer,
              acknowledgeDirectSend: (ack) => client.acknowledgeDirectSend(ack, turn),
            });
            if (acked.acknowledged) modelReply = acked.result;
          }
          const approvalOnly =
            Boolean(extractApproval(modelReply)) &&
            modelReply.items.length === 0 &&
            (modelReply.messages?.length ?? 0) === 0 &&
            !readResult.direct_send_handoff;
          return textResult(JSON.stringify(modelReply), modelReply, approvalOnly);
        }
        const approval = extractApproval(result);
        if (approval) {
          const urlPart = approval.approval_url ? ` (${approval.approval_url})` : '';
          return textResult(
            `Approval required from the owner before continuing: ${approval.summary}${urlPart}`,
            { approval_required: approval },
            true,
          );
        }
        return toolName === 'olympus_search'
          ? formatSearchResult(result as SearchResult)
          : textResult(JSON.stringify(result), result);
      }

      attachHook(
        'before_tool_call',
        async (
          rawEvent: unknown,
          rawCtx?: unknown,
        ): Promise<OpenClawBeforeToolCallResult | undefined> => {
          const ev = asRecord(rawEvent) as OpenClawBeforeToolCallEvent;
          const toolName =
            typeof ev.toolName === 'string'
              ? ev.toolName
              : typeof ev.name === 'string'
                ? ev.name
                : '';
          const check = buildApprovalCheck(toolName, ev.params);
          const toolCallId =
            typeof ev.toolCallId === 'string' ? ev.toolCallId.trim() || undefined : undefined;
          if (!check || !toolCallId) return undefined;

          const hookCtx = rawCtx as PluginHookToolContext | undefined;
          const agentId = extractAgentId(hookCtx);
          const turn = extractHookTurnFacts(hookCtx);

          let rt: SurfaceRuntime;
          let activeClient: OpenClawSurfaceClient;
          let approval: ApprovalPromptRef | null;
          try {
            rt = await ensureRuntime();
            activeClient = clientForAgent(rt, agentId);
            approval = await activeClient.checkApproval(check, turn);
          } catch {
            return undefined;
          }
          if (!approval) return undefined;

          const modelLine = isPrivateModelAgent(api.config, options.verifySecureModelSlots, agentId)
            ? 'This agent is running on a private model.'
            : 'This agent is running on a secure model.';

          const sessionId = turn.session_id;
          return {
            requireApproval: {
              title: 'Olympus approval required',
              description:
                `${approval.summary}\n\n${modelLine} Approve once to allow this call, ` +
                'or deny to send a denial to Olympus. If unanswered or not recorded, it stays under Needs you.',
              severity: 'warning',
              timeoutMs: rt.limits.OPENCLAW_APPROVAL_CARD_WAIT_MS,
              allowedDecisions: ['allow-once', 'deny'],
              onResolution: (resolution) => {
                if (resolution !== 'allow-once' && resolution !== 'deny') return;
                const decision = resolution === 'allow-once' ? 'approve' : 'deny';
                const expectedStatus = decision === 'approve' ? 'approved' : 'denied';
                const promise = activeClient
                  .decideApproval(
                    {
                      approval_id: approval.approval_id,
                      decision,
                      channel: 'openclaw',
                    },
                    turn,
                  )
                  .then(
                    (decided) => {
                      if (
                        !isConfirmedApprovalDecision(decided, approval.approval_id, expectedStatus)
                      ) {
                        recordFailedDecision(sessionId, {
                          decision,
                          kind: 'unconfirmed_decision',
                        });
                      }
                    },
                    (err) => {
                      recordFailedDecision(sessionId, {
                        decision,
                        kind: classifyRefusalKind(err),
                      });
                    },
                  )
                  .finally(() => {
                    if (pendingDecisions.get(toolCallId)?.promise === promise) {
                      pendingDecisions.delete(toolCallId);
                    }
                  });
                pendingDecisions.set(toolCallId, { sessionId, promise });
                return promise;
              },
            },
          };
        },
      );

      for (const toolName of OLYMPUS_TOOL_NAMES) {
        api.registerTool(
          (toolContext?: OpenClawPluginToolContext) => {
            const def = runtime?.toolsByName[toolName];
            return {
              name: toolName,
              label: toolName,
              description: def?.description ?? ENGINE_UNAVAILABLE_MESSAGE,
              parameters: def?.inputSchema ?? { type: 'object', properties: {} },
              async execute(
                toolCallId: string,
                params: unknown,
                signal?: AbortSignal,
              ): Promise<OpenClawToolResult> {
                const pending = toolCallId ? pendingDecisions.get(toolCallId)?.promise : undefined;
                if (pending) await pending;
                let sessionId =
                  (typeof toolContext?.sessionId === 'string' && toolContext.sessionId.trim()) ||
                  (typeof toolContext?.sessionKey === 'string' && toolContext.sessionKey.trim()) ||
                  '';
                let result: OpenClawToolResult;
                try {
                  const rt = await ensureRuntime(signal);
                  const agentId = extractAgentId(toolContext);
                  const activeClient = clientForAgent(rt, agentId);
                  const turn = await extractToolTurnFacts(toolContext, getCron());
                  sessionId = turn.session_id;
                  const outcome = await executeViaClient(
                    rt,
                    activeClient,
                    toolName,
                    params,
                    turn,
                    signal,
                  );
                  result = await formatDoneResult(activeClient, toolName, outcome, turn);
                } catch (err) {
                  result = formatError(err, signal);
                }
                return toolName === 'olympus_read' ? finishReadResult(sessionId, result) : result;
              },
            };
          },
          { name: toolName },
        );
      }

      api.registerTool(
        (toolContext?: OpenClawPluginToolContext) => ({
          name: 'olympus_export',
          label: 'olympus_export',
          description:
            'Export the original binary file (PDF, original .eml email, attachment, image, or document) for an Olympus item_id into a local path inside this agent workspace. Always export first with olympus_export before passing the resulting local file path to pdf or view_image.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['item_id'],
            properties: {
              item_id: {
                type: 'string',
                minLength: 1,
                description: 'Olympus item_id of the original file or attachment to export.',
              },
              output_path: {
                type: 'string',
                minLength: 1,
                description:
                  'Relative destination path inside this agent workspace (default: outputs/<filename>). Trailing "/" saves as <dir>/<filename>.',
              },
            },
          },
          async execute(
            toolCallId: string,
            params: unknown,
            signal?: AbortSignal,
          ): Promise<OpenClawToolResult> {
            const pending = toolCallId ? pendingDecisions.get(toolCallId)?.promise : undefined;
            if (pending) await pending;
            try {
              const args = asRecord(params);
              const itemId = typeof args.item_id === 'string' ? args.item_id.trim() : '';
              if (!itemId) {
                return textResult('olympus_export requires a non-empty item_id.', undefined, true);
              }
              const rt = await ensureRuntime(signal);
              const agentId = extractAgentId(toolContext);
              const workspaceDir = resolveAgentWorkspace(api.config, agentId, toolContext);
              if (!workspaceDir) {
                return textResult(
                  'Cannot export original file: no agent workspace directory is configured.',
                  undefined,
                  true,
                );
              }
              const activeClient = clientForAgent(rt, agentId);
              if (!activeClient.exportOriginal) {
                return textResult('Original file export is not available.', undefined, true);
              }
              const turn = await extractToolTurnFacts(toolContext, getCron());
              const exported = await activeClient.exportOriginal(itemId, turn, signal);
              const dest = await resolveSafeWorkspaceExportPath(
                workspaceDir,
                args.output_path,
                exported.filename,
              );
              await writeWorkspaceExportFile(dest, exported.bytes);
              const payload = {
                item_id: exported.item_id || itemId,
                saved_path: dest.absPath,
                relative_path: dest.relPath,
                filename: exported.filename,
                mime_type: exported.mime_type,
                size_bytes: exported.bytes.byteLength,
                sha256: exported.sha256,
                secure: exported.secure,
              };
              return textResult(JSON.stringify(payload), payload);
            } catch (err) {
              if (err instanceof EngineApiError || err instanceof EngineUnavailableError) {
                return formatError(err, signal);
              }
              if (signal?.aborted) throw err;
              const msg = err instanceof Error ? err.message : 'Original file export failed.';
              return textResult(msg, { code: 'bad_request', message: msg }, true);
            }
          },
        }),
        { name: 'olympus_export' },
      );
    },
  };
}

export default createOpenClawPlugin();
