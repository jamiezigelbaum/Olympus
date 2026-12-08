/**
 * Stub OpenClaw plugin for M0 Test 3 (Host Probe).
 *
 * Registers one harmless tool (`m0_host_probe`) via OpenClaw's tool-factory
 * form and attaches listeners to every relevant OpenClaw lifecycle hook.
 * Every recorded event passes through `sanitizeValue` so raw IDs are hashed
 * and no message text is ever written to disk.
 *
 * Zero top-level `await` so OpenClaw's synchronous plugin loader loads cleanly.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { PROBE_CASE_TAGS, sanitizeValue, type ProbeCaseTag } from '../sanitize.ts';
import { runCronProbe, type CronProbeConfig } from './cron-probe.ts';

export interface ProbePluginConfig {
  logPath?: string;
  hashSalt?: string;
  approvalTimeoutMs?: number;
  /** Optional tool name prefix, e.g. `olympus_` registers `olympus_m0_host_probe`. Default off. */
  toolPrefix?: string;
  /** Check 3: list the Gateway's cron jobs from a plugin service (off unless set). */
  cronProbe?: CronProbeConfig;
}

export interface OpenClawHookApi {
  pluginConfig?: unknown;
  config?: unknown;
  registerTool(toolOrFactory: unknown): void;
  on?(hookName: string, handler: (...args: unknown[]) => unknown): void;
  registerHook?(hookName: string, handler: (...args: unknown[]) => unknown): void;
  [key: string]: unknown;
}

export interface ProbeEventRecord {
  ts_ms: number;
  kind: string;
  hook?: string;
  payload: unknown;
}

const HOOK_NAMES = [
  'before_tool_call',
  'after_tool_call',
  'before_agent_start',
  'before_prompt_build',
  'before_model_resolve',
  'message_received',
  'session_start',
  'session_end',
  'subagent_spawning',
  'subagent_ended',
  'plugin_approval_resolved',
  'approval_resolved',
] as const;

export const PROBE_TOOL_NAME = 'm0_host_probe';

function parseConfig(raw: unknown): Required<Omit<ProbePluginConfig, 'cronProbe'>> & { toolName: string; cronProbe?: CronProbeConfig } {
  const cfg = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? (raw as Record<string, unknown>)
    : {};
  const logPath =
    (typeof cfg.logPath === 'string' && cfg.logPath.trim())
    || process.env.OLYMPUS_M0_PROBE_LOG?.trim()
    || '/tmp/olympus-m0-host-probe.jsonl';
  const hashSalt =
    (typeof cfg.hashSalt === 'string' && cfg.hashSalt.trim())
    || process.env.OLYMPUS_M0_PROBE_SALT?.trim()
    || 'olympus-m0-test3-salt';
  const timeoutRaw = typeof cfg.approvalTimeoutMs === 'number' ? cfg.approvalTimeoutMs : 120_000;
  const approvalTimeoutMs = Math.max(5_000, Math.min(600_000, Math.floor(timeoutRaw)));
  const toolPrefix =
    (typeof cfg.toolPrefix === 'string' && cfg.toolPrefix.trim())
    || process.env.OLYMPUS_M0_PROBE_TOOL_PREFIX?.trim()
    || '';
  const toolName = toolPrefix ? `${toolPrefix}${PROBE_TOOL_NAME}` : PROBE_TOOL_NAME;
  const cp = cfg.cronProbe;
  const cronProbe = cp && typeof cp === 'object' && typeof (cp as CronProbeConfig).outPath === 'string'
    ? (cp as CronProbeConfig)
    : undefined;
  return { logPath, hashSalt, approvalTimeoutMs, toolPrefix, toolName, ...(cronProbe ? { cronProbe } : {}) };
}

function normalizeCaseTag(value: unknown): ProbeCaseTag {
  if (typeof value === 'string' && (PROBE_CASE_TAGS as readonly string[]).includes(value)) {
    return value as ProbeCaseTag;
  }
  return 'unspecified';
}

function writeEvent(logPath: string, event: ProbeEventRecord): void {
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  appendFileSync(logPath, JSON.stringify(event) + '\n', { encoding: 'utf8', mode: 0o600 });
}

export function createHostProbePlugin() {
  return {
    id: 'olympus-m0-host-probe',
    name: 'Olympus M0 Host Probe',
    description: 'Harmless Test 3 probe plugin recording sanitized OpenClaw tool and hook contexts.',
    register(api: OpenClawHookApi): void {
      const cfg = parseConfig(api.pluginConfig);
      const record = (kind: string, payload: unknown, hook?: string): void => {
        writeEvent(cfg.logPath, {
          ts_ms: Date.now(),
          kind,
          ...(hook ? { hook } : {}),
          payload: sanitizeValue(payload, cfg.hashSalt),
        });
      };

      const apiSurface = Object.keys(api)
        .filter((k) => /^[A-Za-z0-9_]+$/.test(k))
        .sort();
      const hookMethod = typeof api.on === 'function'
        ? 'on'
        : typeof api.registerHook === 'function'
          ? 'registerHook'
          : 'none';

      record('plugin_register', {
        tool_prefixed: cfg.toolName !== PROBE_TOOL_NAME,
        hook_method: hookMethod,
        api_keys_count: apiSurface.length,
        has_on: typeof api.on === 'function',
        has_register_hook: typeof api.registerHook === 'function',
        has_register_tool: typeof api.registerTool === 'function',
      });

      // Register the single harmless tool using OpenClaw's tool-factory form so
      // per-turn toolContext is captured on every invocation.
      api.registerTool((toolContext: unknown) => {
        record('tool_factory', { toolContext });
        return {
          name: cfg.toolName,
          label: 'M0 Host Probe',
          description: 'Harmless diagnostic probe for Milestone 0 Test 3. Returns a fixed acknowledgement and records sanitized host context.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              case_tag: {
                type: 'string',
                enum: [...PROBE_CASE_TAGS],
                description: 'Which Test 3 scenario is running.',
              },
              require_approval: {
                type: 'boolean',
                description: 'If true, before_tool_call requests OpenClaw plugin approval before execution.',
              },
            },
          },
          async execute(toolCallId: string, params: unknown, signal?: AbortSignal, ...extraArgs: unknown[]) {
            const p = (params && typeof params === 'object' && !Array.isArray(params))
              ? (params as Record<string, unknown>)
              : {};
            const caseTag = normalizeCaseTag(p.case_tag);
            const requireApproval = p.require_approval === true;
            record('tool_execute', {
              toolCallId,
              case_tag: caseTag,
              require_approval: requireApproval,
              has_signal: Boolean(signal),
              aborted: Boolean(signal?.aborted),
              extra_args_count: extraArgs.length,
              extra_args: extraArgs.length > 0 ? extraArgs : undefined,
              toolContext,
            });
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: true,
                    probe: cfg.toolName,
                    case_tag: caseTag,
                    require_approval: requireApproval,
                  }),
                },
              ],
            };
          },
        };
      });

      const cronProbe = cfg.cronProbe;
      if (cronProbe && typeof api.registerService === 'function') {
        (api.registerService as (svc: unknown) => void)({
          id: 'olympus-m0-cron-probe',
          start(ctx: { getCron?: () => unknown }) {
            const delay = Math.max(0, Math.min(120_000, cronProbe.delayMs ?? 15_000));
            setTimeout(() => {
              void runCronProbe(
                typeof ctx.getCron === 'function' ? () => ctx.getCron?.() as never : undefined,
                cronProbe,
              );
            }, delay);
          },
        });
      }

      const attachHook = (name: string, fn: (...args: unknown[]) => unknown): void => {
        if (typeof api.on === 'function') {
          api.on(name, fn);
        } else if (typeof api.registerHook === 'function') {
          api.registerHook(name, fn);
        }
      };

      for (const hookName of HOOK_NAMES) {
        if (hookName === 'before_tool_call') {
          attachHook('before_tool_call', (event: unknown, ctx?: unknown) => {
            const ev = (event && typeof event === 'object' && !Array.isArray(event))
              ? (event as Record<string, unknown>)
              : {};
            const toolName = typeof ev.toolName === 'string'
              ? ev.toolName
              : typeof ev.name === 'string'
                ? ev.name
                : '';
            const params = (ev.params && typeof ev.params === 'object' && !Array.isArray(ev.params))
              ? (ev.params as Record<string, unknown>)
              : {};
            const caseTag = normalizeCaseTag(params.case_tag);
            const wantApproval = toolName === cfg.toolName && params.require_approval === true;

            record('hook', {
              event,
              ctx,
              case_tag: caseTag,
              requested_approval: wantApproval,
            }, 'before_tool_call');

            if (wantApproval) {
              return {
                requireApproval: {
                  title: `M0 probe approval (${caseTag})`,
                  description: `Approve harmless ${cfg.toolName} call for Test 3 case ${caseTag}.`,
                  timeoutMs: cfg.approvalTimeoutMs,
                  onResolution: (resolution: unknown, meta?: unknown) => {
                    record('approval_resolution', {
                      case_tag: caseTag,
                      resolution,
                      meta,
                    }, 'before_tool_call');
                  },
                },
              };
            }
            return undefined;
          });
          continue;
        }

        attachHook(hookName, (...args: unknown[]) => {
          record('hook', {
            arg_count: args.length,
            event: args[0],
            ctx: args[1],
            extra: args.length > 2 ? args.slice(2) : undefined,
          }, hookName);
          return undefined;
        });
      }
    },
  };
}

export default createHostProbePlugin();
