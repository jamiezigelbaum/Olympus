// OpenClaw plugin entry for Olympus 2.0 (Plan 5, 6, R18, R27, R36, M0 tests 3 & 6).
// Zero top-level await; thin /v1 HTTP client; imports tool table directly from ../tools.ts.

import {
  DEFAULT_LIMITS,
  type ApprovalPromptRef, type Limits, type SurfaceApprovalDecisionResult, type TurnFacts,
} from '@olympus/memory-core';
import { ENGINE_V1_ROUTES, type EngineReadResult } from '../../engine/api-types.ts';
import { createToolTable, type OlympusToolDefinition } from '../tools.ts';
import {
  ENGINE_UNAVAILABLE_MESSAGE, EngineApiError, EngineUnavailableError,
  createOpenClawClient, stripDirectSendHandoff, waitForVerbOutcome,
} from './client.ts';
import { executeDirectSend } from './direct-send.ts';
import { extractTurnFacts, isPrivateModelAgent, sanitizeTurnFacts } from './host-facts.ts';
import type {
  OpenClawBeforeToolCallEvent, OpenClawBeforeToolCallResult, OpenClawCronService,
  OpenClawGatewayServiceContext, OpenClawPluginApi, OpenClawSurfaceOptions,
  OpenClawToolContext, OpenClawToolResult,
} from './types.ts';

type PrefetchedCall =
  | { readonly kind: 'done'; readonly result: unknown }
  | { readonly kind: 'approved'; readonly decisionPromise: Promise<SurfaceApprovalDecisionResult> }
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'error'; readonly error: EngineApiError };

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function extractApproval(value: unknown): ApprovalPromptRef | undefined {
  const rec = asRecord(value);
  const c = asRecord(rec.approval_required ?? rec);
  if (typeof c.approval_id === 'string' && typeof c.approval_url === 'string' &&
      typeof c.expires_at === 'number' && typeof c.summary === 'string') {
    return { approval_id: c.approval_id, approval_url: c.approval_url, expires_at: c.expires_at, summary: c.summary };
  }
  return undefined;
}

const textResult = (text: string, details?: unknown, isError?: boolean): OpenClawToolResult => ({
  content: [{ type: 'text', text }], ...(details !== undefined ? { details } : {}), ...(isError ? { isError: true } : {}),
});

const callKey = (id: string | undefined, toolName: string, params: unknown): string =>
  id && id.trim().length > 0 ? `id:${id}` : `sig:${toolName}:${JSON.stringify(asRecord(params))}`;

export function createOpenClawPlugin(options: OpenClawSurfaceOptions = {}) {
  return {
    id: 'olympus',
    name: 'Olympus',
    description: 'Thin OpenClaw surface client for the local Olympus 2.0 engine.',

    register(api: OpenClawPluginApi): void {
      const cfg = asRecord(api.pluginConfig);
      const cfgBase = typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim() ? cfg.baseUrl.trim() : undefined;
      const cfgPort = typeof cfg.port === 'number' || typeof cfg.port === 'string' ? cfg.port : undefined;
      const cfgToken = typeof cfg.bearerToken === 'string' && cfg.bearerToken.trim() ? cfg.bearerToken.trim() : undefined;
      const baseUrl = options.baseUrl ?? cfgBase ?? (cfgPort !== undefined ? `http://127.0.0.1:${String(cfgPort)}` : undefined);
      const bearerToken = options.bearerToken ?? cfgToken;

      const client = createOpenClawClient({ ...options, ...(baseUrl ? { baseUrl } : {}), ...(bearerToken ? { bearerToken } : {}) });
      const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
      const tools = createToolTable({ registry: options.registry, sourceIds: options.sourceIds });
      const toolByName = new Map<string, OlympusToolDefinition>(tools.map((t) => [t.name, t]));
      const prefetched = new Map<string, PrefetchedCall>();

      let hostCron: OpenClawCronService | undefined;
      const getCron = (): OpenClawCronService | undefined => options.getCron?.() ?? hostCron;

      api.registerService?.({
        id: 'olympus-cron-reader',
        start(ctx?: OpenClawGatewayServiceContext) { hostCron = ctx?.getCron?.(); },
        stop() { hostCron = undefined; },
      });

      const attachHook = (name: string, fn: (...args: unknown[]) => unknown): void => {
        if (typeof api.on === 'function') api.on(name, fn);
        else if (typeof api.registerHook === 'function') api.registerHook(name, fn);
      };
      attachHook('gateway_start', (_ev: unknown, ctx?: unknown) => {
        const svc = asRecord(ctx) as OpenClawGatewayServiceContext;
        if (typeof svc.getCron === 'function') hostCron = svc.getCron();
      });

      function invokeRoute(def: OlympusToolDefinition, params: unknown, turn: TurnFacts, signal?: AbortSignal): Promise<unknown> {
        const args = asRecord(params);
        const cleanTurn = sanitizeTurnFacts(turn);
        const waitOpts = { signal, maxWaitMs: limits.ASYNC_CALL_TTL_MS, pollDelayMs: options.pollDelayMs };
        if (def.route === ENGINE_V1_ROUTES.manage) {
          const { call_id: initCid, ...operation } = args;
          return waitForVerbOutcome((cid) => {
            const call_id = cid ?? (typeof initCid === 'string' ? initCid : undefined);
            return client.postVerb(def.route, { operation, turn: cleanTurn, ...(call_id ? { call_id } : {}) }, signal);
          }, waitOpts);
        }
        return waitForVerbOutcome((cid) => client.postVerb(def.route, { input: { ...args, ...(cid ? { call_id: cid } : {}) }, turn: cleanTurn }, signal), waitOpts);
      }

      async function formatDoneResult(def: OlympusToolDefinition, result: unknown): Promise<OpenClawToolResult> {
        const approval = extractApproval(result);
        if (approval) {
          return textResult(`Approval required from the owner before continuing: ${approval.summary} (${approval.approval_url})`, { approval_required: approval }, true);
        }
        if (def.route === ENGINE_V1_ROUTES.verbRead) {
          const readResult = result as EngineReadResult;
          if (readResult.direct_send_handoff) {
            const delivered = await executeDirectSend(readResult.direct_send_handoff, {
              openClawConfig: api.config,
              sendDurableMessageBatch: options.sendDurableMessageBatch,
              acknowledgeDirectSend: (ack) => client.acknowledgeDirectSend(ack),
            });
            return delivered.ok ? textResult(JSON.stringify(delivered.receipt), delivered.receipt) : textResult(delivered.error, undefined, true);
          }
          const clean = stripDirectSendHandoff(readResult);
          return textResult(JSON.stringify(clean), clean);
        }
        return textResult(JSON.stringify(result), result);
      }

      attachHook('before_tool_call', async (rawEvent: unknown, rawCtx?: unknown): Promise<OpenClawBeforeToolCallResult | undefined> => {
        const ev = asRecord(rawEvent) as OpenClawBeforeToolCallEvent;
        const toolName = typeof ev.toolName === 'string' ? ev.toolName : typeof ev.name === 'string' ? ev.name : '';
        const def = toolByName.get(toolName);
        if (!def) return undefined;

        const key = callKey(ev.toolCallId, def.name, ev.params);
        const turn = await extractTurnFacts(rawCtx as OpenClawToolContext | undefined, getCron());
        let outcome: unknown;
        let approval: ApprovalPromptRef | undefined;
        try {
          outcome = await invokeRoute(def, ev.params, turn);
          approval = extractApproval(outcome);
        } catch (err) {
          if (err instanceof EngineUnavailableError) { prefetched.set(key, { kind: 'unavailable' }); return undefined; }
          if (err instanceof EngineApiError) {
            approval = err.code === 'approval_required' ? extractApproval(err.detail) : undefined;
            if (!approval) { prefetched.set(key, { kind: 'error', error: err }); return undefined; }
          } else { throw err; }
        }
        if (!approval) { prefetched.set(key, { kind: 'done', result: outcome }); return undefined; }

        prefetched.set(key, { kind: 'blocked', reason: 'Waiting for owner approval.' });
        const modelLine = isPrivateModelAgent(api.config, options.verifySecureModelSlots)
          ? 'This agent is running on a private model.' : 'This agent is running on a secure model.';
        const approvalRef = approval;
        return {
          requireApproval: {
            title: 'Olympus approval required',
            description: `${approvalRef.summary}\n\n${modelLine} Approve once to allow this call, or deny to block it. If unanswered, it stays under Needs you.`,
            severity: 'warning',
            timeoutMs: limits.OPENCLAW_APPROVAL_CARD_WAIT_MS,
            allowedDecisions: ['allow-once', 'deny'],
            onResolution: async (resolution, meta) => {
              if (resolution === 'allow-once' && meta?.senderIsOwner !== false) {
                const decisionPromise = client.decideApproval({ approval_id: approvalRef.approval_id, decision: 'approve', channel: 'openclaw' });
                prefetched.set(key, { kind: 'approved', decisionPromise });
                await decisionPromise;
                return;
              }
              if (resolution === 'deny') {
                prefetched.set(key, { kind: 'blocked', reason: 'Owner denied approval.' });
                try { await client.decideApproval({ approval_id: approvalRef.approval_id, decision: 'deny', channel: 'openclaw' }); } catch { /* stays blocked */ }
                return;
              }
              prefetched.set(key, { kind: 'blocked', reason: 'Approval timed out; the pending request stays under Needs you.' });
            },
          },
        };
      });

      const formatError = (err: unknown): OpenClawToolResult => {
        if (err instanceof EngineUnavailableError) return textResult(ENGINE_UNAVAILABLE_MESSAGE, undefined, true);
        if (err instanceof EngineApiError) return textResult(err.message, { code: err.code, message: err.message }, true);
        throw err;
      };

      for (const def of tools) {
        api.registerTool((toolContext?: OpenClawToolContext) => ({
          name: def.name, label: def.name, description: def.description, parameters: def.inputSchema,
          async execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<OpenClawToolResult> {
            const key = callKey(toolCallId, def.name, params);
            const entry = prefetched.get(key);
            if (entry) prefetched.delete(key);
            try {
              if (entry?.kind === 'unavailable') return textResult(ENGINE_UNAVAILABLE_MESSAGE, undefined, true);
              if (entry?.kind === 'error') return formatError(entry.error);
              if (entry?.kind === 'blocked') return textResult(entry.reason, undefined, true);
              if (entry?.kind === 'done') return await formatDoneResult(def, entry.result);
              if (entry?.kind === 'approved') {
                const decided = await entry.decisionPromise;
                if (decided.status !== 'approved') return textResult(`Approval is ${decided.status}; call not executed.`, undefined, true);
              }
              const turn = await extractTurnFacts(toolContext, getCron());
              return await formatDoneResult(def, await invokeRoute(def, params, turn, signal));
            } catch (err) {
              return formatError(err);
            }
          },
        }));
      }
    },
  };
}

export default createOpenClawPlugin();
