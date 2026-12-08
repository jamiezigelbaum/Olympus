// OpenClaw plugin entry for Olympus 2.0 (Plan 5, 6, R18, R27, R36, M0 tests 3 & 6).
// Zero top-level await; builds tool table from StatusResponse.limits; before_tool_call prepares
// and checks pending approvals without running engine operations; execute runs the final
// host-approved call through SurfaceClient with factory-bound host facts.

import type {
  AnswerInput, ApprovalPromptRef, Limits, ListInput, ReadInput, SearchInput, SearchResult,
  SurfaceApprovalDecisionResult, TurnFacts,
} from '@olympus/memory-core';
import type { EngineReadResult, ManageOperation, StatusResponse } from '../../engine/api-types.ts';
import { createToolTable, type OlympusToolDefinition, type OlympusToolName } from '../tools.ts';
import {
  asRecord, extractApproval, isOwnerApprovalResolution, matchServerApproval, requestKey,
} from './approvals.ts';
import {
  ENGINE_UNAVAILABLE_MESSAGE, EngineApiError, EngineUnavailableError, createOpenClawClient,
  fetchEngineStatus, limitsFromStatusEntries, stripDirectSendHandoff, waitForVerbOutcome,
  type OpenClawSurfaceClient,
} from './client.ts';
import { executeDirectSend } from './direct-send.ts';
import { extractTurnFacts, isPrivateModelAgent, sanitizeTurnFacts } from './host-facts.ts';
import type {
  OpenClawBeforeToolCallEvent, OpenClawBeforeToolCallResult, OpenClawCronService,
  OpenClawGatewayServiceContext, OpenClawPluginApi, OpenClawPluginOptions, OpenClawToolContext,
  OpenClawToolResult,
} from './types.ts';

const OLYMPUS_TOOL_NAMES: readonly OlympusToolName[] = [
  'olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer', 'olympus_manage',
];
const APPROVAL_ELIGIBLE = new Set<OlympusToolName>([
  'olympus_read', 'olympus_answer', 'olympus_manage',
]);

type CallGateState =
  | { readonly kind: 'approved'; readonly decisionPromise: Promise<SurfaceApprovalDecisionResult> }
  | { readonly kind: 'blocked'; readonly reason: string };

interface SurfaceRuntime {
  readonly limits: Limits;
  readonly client: OpenClawSurfaceClient;
  readonly toolsByName: ReadonlyMap<OlympusToolName, OlympusToolDefinition>;
}

function gateKeyFor(
  toolCallId: string | undefined,
  toolName: OlympusToolName,
  params: unknown,
): string {
  return toolCallId && toolCallId.trim().length > 0
    ? `id:${toolCallId}`
    : `sig:${requestKey(toolName, params)}`;
}

const textResult = (text: string, details?: unknown, isError?: boolean): OpenClawToolResult => ({
  content: [{ type: 'text', text }],
  ...(details !== undefined ? { details } : {}),
  ...(isError ? { isError: true } : {}),
});

function mergeFactoryContext(
  hookCtx: OpenClawToolContext | undefined,
  factoryContexts: ReadonlyMap<string, OpenClawToolContext>,
): OpenClawToolContext | undefined {
  const byKey = hookCtx?.sessionKey ? factoryContexts.get(`key:${hookCtx.sessionKey}`) : undefined;
  const byId = hookCtx?.sessionId ? factoryContexts.get(`id:${hookCtx.sessionId}`) : undefined;
  const factoryCtx = byKey ?? byId;
  if (!factoryCtx) return hookCtx;
  if (!hookCtx) return factoryCtx;
  return {
    ...factoryCtx,
    ...hookCtx,
    senderIsOwner: hookCtx.senderIsOwner ?? factoryCtx.senderIsOwner,
    requester: hookCtx.requester ?? factoryCtx.requester,
    inputProvenance: hookCtx.inputProvenance ?? factoryCtx.inputProvenance,
    trigger: hookCtx.trigger ?? factoryCtx.trigger,
  };
}

function formatSearchResult(result: SearchResult): OpenClawToolResult {
  const hasWithheld = result.hits.some((hit) => asRecord(hit).content_withheld === true);
  if (!hasWithheld) return textResult(JSON.stringify(result), result);
  const decorated = {
    ...result,
    hits: result.hits.map((hit) =>
      asRecord(hit).content_withheld === true
        ? { ...hit, display_note: 'Secure, needs your approval' }
        : hit,
    ),
  };
  return textResult(JSON.stringify(decorated), result);
}

function formatError(err: unknown): OpenClawToolResult {
  if (err instanceof EngineUnavailableError) {
    return textResult(ENGINE_UNAVAILABLE_MESSAGE, undefined, true);
  }
  if (err instanceof EngineApiError) {
    return textResult(err.message, { code: err.code, message: err.message }, true);
  }
  throw err;
}

export function createOpenClawPlugin(options: OpenClawPluginOptions = {}) {
  return {
    id: 'olympus',
    name: 'Olympus',
    description: 'Thin OpenClaw surface client for the local Olympus 2.0 engine.',

    register(api: OpenClawPluginApi): void {
      const cfg = asRecord(api.pluginConfig);
      const cfgBase =
        typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim() ? cfg.baseUrl.trim() : undefined;
      const cfgPort =
        typeof cfg.port === 'number' || typeof cfg.port === 'string' ? cfg.port : undefined;
      const cfgToken =
        typeof cfg.bearerToken === 'string' && cfg.bearerToken.trim()
          ? cfg.bearerToken.trim()
          : undefined;

      const baseUrl =
        options.baseUrl ??
        cfgBase ??
        (cfgPort !== undefined ? `http://127.0.0.1:${String(cfgPort)}` : undefined);
      const bearerToken = options.bearerToken ?? cfgToken;
      const transportOpts = {
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(bearerToken !== undefined ? { bearerToken } : {}),
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      };

      const buildRuntimeFromStatus = (status: StatusResponse): SurfaceRuntime => {
        const limits = limitsFromStatusEntries(status.limits);
        const client = createOpenClawClient({ ...transportOpts, limits });
        const table = createToolTable({ limits: status.limits, registry: options.registry });
        const toolsByName = new Map<OlympusToolName, OlympusToolDefinition>(
          table.map((entry) => [entry.name, entry]),
        );
        return { limits, client, toolsByName };
      };

      let runtime: SurfaceRuntime | undefined = options.initialStatus
        ? buildRuntimeFromStatus(options.initialStatus)
        : undefined;
      let bootstrapPromise: Promise<SurfaceRuntime> | undefined;

      const ensureRuntime = async (signal?: AbortSignal): Promise<SurfaceRuntime> => {
        if (runtime) return runtime;
        if (!bootstrapPromise) {
          bootstrapPromise = fetchEngineStatus(transportOpts, signal)
            .then((status) => {
              runtime = buildRuntimeFromStatus(status);
              return runtime;
            })
            .finally(() => {
              bootstrapPromise = undefined;
            });
        }
        return bootstrapPromise;
      };

      let hostCron: OpenClawCronService | undefined;
      const getCron = (): OpenClawCronService | undefined => options.getCron?.() ?? hostCron;
      const factoryContexts = new Map<string, OpenClawToolContext>();
      const pendingApprovals = new Map<string, ApprovalPromptRef>();
      const callGates = new Map<string, CallGateState>();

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

      function executeViaClient(
        rt: SurfaceRuntime,
        toolName: OlympusToolName,
        params: unknown,
        turn: TurnFacts,
        signal?: AbortSignal,
      ): Promise<unknown> {
        const args = asRecord(params);
        const cleanTurn = sanitizeTurnFacts(turn);
        const waitOpts = {
          maxWaitMs: rt.limits.ASYNC_CALL_TTL_MS,
          signal,
          pollDelayMs: options.pollDelayMs,
        };
        const withCallId = <T>(cid?: string): T =>
          ({ ...args, ...(cid ? { call_id: cid } : {}) }) as unknown as T;

        if (toolName === 'olympus_list') {
          return waitForVerbOutcome(
            (cid) => rt.client.list(withCallId<ListInput>(cid), cleanTurn, signal),
            waitOpts,
          );
        }
        if (toolName === 'olympus_read') {
          const readArgs = args as unknown as ReadInput;
          return waitForVerbOutcome((cid) => {
            const input = withCallId<ReadInput>(cid);
            return readArgs.send_to_owner === true
              ? rt.client.readWithHandoff(input, cleanTurn, signal)
              : rt.client.read(input, cleanTurn, signal);
          }, waitOpts);
        }
        if (toolName === 'olympus_search') {
          return waitForVerbOutcome(
            (cid) => rt.client.search(withCallId<SearchInput>(cid), cleanTurn, signal),
            waitOpts,
          );
        }
        if (toolName === 'olympus_answer') {
          return waitForVerbOutcome(
            (cid) => rt.client.answer(withCallId<AnswerInput>(cid), cleanTurn, signal),
            waitOpts,
          );
        }
        const { call_id: initialCallId, ...operation } = args;
        return waitForVerbOutcome(
          (cid) =>
            rt.client.manage(
              operation as unknown as ManageOperation,
              cleanTurn,
              cid ?? (typeof initialCallId === 'string' ? initialCallId : undefined),
              signal,
            ),
          waitOpts,
        );
      }

      async function formatDoneResult(
        rt: SurfaceRuntime,
        toolName: OlympusToolName,
        params: unknown,
        result: unknown,
      ): Promise<OpenClawToolResult> {
        const approval = extractApproval(result);
        if (approval) {
          pendingApprovals.set(requestKey(toolName, params), approval);
          const urlPart = approval.approval_url ? ` (${approval.approval_url})` : '';
          return textResult(
            `Approval required from the owner before continuing: ${approval.summary}${urlPart}`,
            { approval_required: approval },
            true,
          );
        }
        if (toolName === 'olympus_read') {
          const readResult = result as EngineReadResult;
          if (readResult.direct_send_handoff) {
            const delivered = await executeDirectSend(readResult.direct_send_handoff, {
              openClawConfig: api.config,
              sendDurableMessageBatch: options.sendDurableMessageBatch,
              acknowledgeDirectSend: (ack) => rt.client.acknowledgeDirectSend(ack),
            });
            return delivered.ok
              ? textResult(JSON.stringify(delivered.receipt), delivered.receipt)
              : textResult(delivered.error, undefined, true);
          }
          const clean = stripDirectSendHandoff(readResult);
          return textResult(JSON.stringify(clean), clean);
        }
        if (toolName === 'olympus_search') return formatSearchResult(result as SearchResult);
        return textResult(JSON.stringify(result), result);
      }

      attachHook(
        'before_tool_call',
        async (
          rawEvent: unknown,
          rawCtx?: unknown,
        ): Promise<OpenClawBeforeToolCallResult | undefined> => {
          const ev = asRecord(rawEvent) as OpenClawBeforeToolCallEvent;
          const rawName =
            typeof ev.toolName === 'string'
              ? ev.toolName
              : typeof ev.name === 'string'
                ? ev.name
                : '';
          if (!(OLYMPUS_TOOL_NAMES as readonly string[]).includes(rawName)) return undefined;
          const toolName = rawName as OlympusToolName;
          if (!APPROVAL_ELIGIBLE.has(toolName)) return undefined;

          const effectiveCtx = mergeFactoryContext(
            rawCtx as OpenClawToolContext | undefined,
            factoryContexts,
          );
          const turn = await extractTurnFacts(effectiveCtx, getCron());
          if (!turn.sender_is_owner && !turn.scheduled_job) return undefined;

          let rt: SurfaceRuntime;
          try {
            rt = await ensureRuntime();
          } catch {
            return undefined;
          }

          const nowMs = Date.now();
          const reqKey = requestKey(toolName, ev.params);
          let approval = pendingApprovals.get(reqKey);
          if (approval && approval.expires_at <= nowMs) {
            pendingApprovals.delete(reqKey);
            approval = undefined;
          }
          if (!approval) {
            try {
              const listed = await rt.client.listApprovals();
              approval = matchServerApproval(toolName, ev.params, listed.approvals, nowMs);
            } catch {
              approval = undefined;
            }
          }
          if (!approval) return undefined;

          const gateKey = gateKeyFor(ev.toolCallId, toolName, ev.params);
          callGates.set(gateKey, { kind: 'blocked', reason: 'Waiting for owner approval.' });

          const modelLine = isPrivateModelAgent(api.config, options.verifySecureModelSlots)
            ? 'This agent is running on a private model.'
            : 'This agent is running on a secure model.';
          const approvalRef = approval;

          return {
            requireApproval: {
              title: 'Olympus approval required',
              description:
                `${approvalRef.summary}\n\n${modelLine} Approve once to allow this call, ` +
                'or deny to block it. If unanswered or denied, it stays under Needs you.',
              severity: 'warning',
              timeoutMs: rt.limits.OPENCLAW_APPROVAL_CARD_WAIT_MS,
              allowedDecisions: ['allow-once', 'deny'],
              onResolution: async (resolution, meta) => {
                if (resolution === 'allow-once' && isOwnerApprovalResolution(meta)) {
                  const decisionPromise = rt.client.decideApproval({
                    approval_id: approvalRef.approval_id,
                    decision: 'approve',
                    channel: 'openclaw',
                  });
                  callGates.set(gateKey, { kind: 'approved', decisionPromise });
                  const decided = await decisionPromise;
                  if (decided.status === 'approved') pendingApprovals.delete(reqKey);
                  return;
                }
                const reason =
                  resolution === 'deny'
                    ? 'Owner denied approval; the pending request stays under Needs you.'
                    : resolution === 'allow-once'
                      ? 'Owner approval could not be verified; call not executed.'
                      : 'Approval did not complete; the pending request stays under Needs you.';
                callGates.set(gateKey, { kind: 'blocked', reason });
              },
            },
          };
        },
      );

      for (const toolName of OLYMPUS_TOOL_NAMES) {
        api.registerTool((toolContext?: OpenClawToolContext) => {
          if (toolContext?.sessionKey) {
            factoryContexts.set(`key:${toolContext.sessionKey}`, toolContext);
          }
          if (toolContext?.sessionId) {
            factoryContexts.set(`id:${toolContext.sessionId}`, toolContext);
          }
          const def = runtime?.toolsByName.get(toolName);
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
              const gateKey = gateKeyFor(toolCallId, toolName, params);
              const gate = callGates.get(gateKey);
              if (gate) callGates.delete(gateKey);
              try {
                if (gate?.kind === 'blocked') return textResult(gate.reason, undefined, true);
                if (gate?.kind === 'approved') {
                  const decided = await gate.decisionPromise;
                  if (decided.status !== 'approved') {
                    const msg = `Approval is ${decided.status}; call not executed.`;
                    return textResult(msg, undefined, true);
                  }
                }
                const rt = await ensureRuntime(signal);
                const turn = await extractTurnFacts(toolContext, getCron());
                const outcome = await executeViaClient(rt, toolName, params, turn, signal);
                return await formatDoneResult(rt, toolName, params, outcome);
              } catch (err) {
                if (err instanceof EngineApiError && err.code === 'approval_required') {
                  const approval = extractApproval(err.detail);
                  if (approval) pendingApprovals.set(requestKey(toolName, params), approval);
                }
                return formatError(err);
              }
            },
          };
        });
      }
    },
  };
}

export default createOpenClawPlugin();
