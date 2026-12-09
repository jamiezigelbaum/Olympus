import type {
  OpenClawPluginApi as SdkApi,
  OpenClawPluginToolContext,
} from 'openclaw/plugin-sdk/core';
import type {
  OpenClawBeforeToolCallResult,
  OpenClawGatewayServiceContext,
  OpenClawPluginApi,
  OpenClawTool,
  OpenClawToolContext,
  OpenClawToolFactory,
} from '../../src/surfaces/openclaw/index.ts';

declare const sdkOn: SdkApi['on'];
type BeforeToolCall = Parameters<typeof sdkOn<'before_tool_call'>>[1];
export type PluginHookToolContext = Parameters<BeforeToolCall>[1];
export type { OpenClawPluginToolContext };

export const CODEX_BUILTIN_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'apply_patch',
  'exec',
  'bash',
  'process',
  'web_search',
  'web_fetch',
  'memory_search',
  'memory_get',
  'sessions_list',
  'sessions_send',
  'sessions_history',
  'sessions_spawn',
  'session_status',
  'subagents',
  'agents_list',
  'cron',
  'message',
  'canvas',
  'nodes',
  'browser',
  'gateway',
  'image',
  'tts',
]);

interface MockHost {
  readonly api: OpenClawPluginApi;
  readonly toolFactories: Map<string, OpenClawToolFactory>;
  readonly hooks: Map<string, ((...args: unknown[]) => unknown)[]>;
  startServices(ctx?: OpenClawGatewayServiceContext): Promise<void>;
  prepareTurnTools(ctx?: OpenClawToolContext): Map<string, OpenClawTool>;
  runBeforeToolCall(
    toolName: string,
    params: unknown,
    ctx?: PluginHookToolContext,
    toolCallId?: string,
  ): Promise<OpenClawBeforeToolCallResult | undefined>;
  executeTool(
    toolName: string,
    params: unknown,
    ctx?: OpenClawToolContext,
    toolCallId?: string,
  ): ReturnType<OpenClawTool['execute']>;
}

export function createCodexRuntimeHost(
  config: { pluginConfig?: unknown; openClawConfig?: unknown } = {},
): MockHost {
  const toolFactories = new Map<string, OpenClawToolFactory>();
  const hooks = new Map<string, ((...args: unknown[]) => unknown)[]>();
  const services: { start(ctx?: OpenClawGatewayServiceContext): Promise<void> | void }[] = [];

  const api: OpenClawPluginApi = {
    pluginConfig: config.pluginConfig,
    config: config.openClawConfig ?? { gateway: 'test-codex-runtime' },
    registerTool(toolOrFactory) {
      const factory: OpenClawToolFactory =
        typeof toolOrFactory === 'function' ? toolOrFactory : () => toolOrFactory;
      const sample = factory(undefined);
      if (CODEX_BUILTIN_TOOLS.has(sample.name)) {
        throw new Error(`Tool name clash with OpenClaw Codex built-in "${sample.name}"`);
      }
      if (toolFactories.has(sample.name)) {
        throw new Error(`Duplicate plugin tool registration "${sample.name}"`);
      }
      toolFactories.set(sample.name, factory);
    },
    on(hookName, handler) {
      const list = hooks.get(hookName) ?? [];
      list.push(handler);
      hooks.set(hookName, list);
    },
    registerService(service) {
      services.push(service);
    },
  };

  return {
    api,
    toolFactories,
    hooks,
    async startServices(ctx) {
      for (const svc of services) {
        await svc.start(ctx);
      }
    },
    prepareTurnTools(ctx) {
      const built = new Map<string, OpenClawTool>();
      for (const [name, factory] of toolFactories.entries()) {
        built.set(name, factory(ctx));
      }
      return built;
    },
    async runBeforeToolCall(toolName, params, ctx, toolCallId) {
      const handlers = hooks.get('before_tool_call') ?? [];
      for (const fn of handlers) {
        const res = (await fn(
          { toolName, params, toolCallId },
          ctx && { ...ctx, toolName, toolCallId },
        )) as OpenClawBeforeToolCallResult | undefined;
        if (res) return res;
      }
      return undefined;
    },
    executeTool(toolName, params, ctx, toolCallId = 'tc-1') {
      const factory = toolFactories.get(toolName);
      if (!factory) throw new Error(`Tool "${toolName}" is not registered`);
      return factory(ctx).execute(toolCallId, params);
    },
  };
}

// Owner/requester, trigger and provenance follow the Codex M0 test 3 record,
// docs/v2/m0-results/test-3-codex-runtime.json, lines 40–157. IDs are synthetic.
export const OWNER_DM_CTX = {
  sessionId: 'sess-owner-dm',
  sessionKey: 'agent:main:main',
  runId: 'turn-owner-1',
  senderIsOwner: true,
  deliveryContext: { channel: 'telegram', to: 'other-chat' },
} satisfies OpenClawPluginToolContext;

export const OWNER_DM_HOOK = {
  sessionId: OWNER_DM_CTX.sessionId,
  sessionKey: OWNER_DM_CTX.sessionKey,
  runId: OWNER_DM_CTX.runId,
  toolName: 'olympus_read',
  trigger: 'user',
  requester: { senderIsOwner: true, senderId: 'fixture-owner' },
} satisfies PluginHookToolContext;

export const OTHER_SENDER_DM_CTX = {
  ...OWNER_DM_CTX,
  sessionId: 'sess-other-dm',
  runId: 'turn-other',
  senderIsOwner: false,
} satisfies OpenClawPluginToolContext;

export const OTHER_SENDER_DM_HOOK = {
  ...OWNER_DM_HOOK,
  sessionId: OTHER_SENDER_DM_CTX.sessionId,
  runId: OTHER_SENDER_DM_CTX.runId,
  requester: { senderIsOwner: false, senderId: 'fixture-other-sender' },
} satisfies PluginHookToolContext;

export const GROUP_CTX = {
  sessionId: 'sess-group',
  sessionKey: 'agent:main:telegram:group:fixture-group',
  runId: 'turn-group',
  senderIsOwner: true,
} satisfies OpenClawPluginToolContext;

export const GROUP_HOOK = {
  ...OWNER_DM_HOOK,
  sessionId: GROUP_CTX.sessionId,
  sessionKey: GROUP_CTX.sessionKey,
  runId: GROUP_CTX.runId,
} satisfies PluginHookToolContext;

export const CRON_CTX = {
  sessionId: 'sess-cron-run',
  sessionKey: 'agent:main:cron:fixture-job',
  runId: 'turn-cron',
  inputProvenance: { kind: 'internal_system', sourceTool: 'cron', jobId: 'job-daily-digest' },
} satisfies OpenClawPluginToolContext;

export const CRON_HOOK = {
  sessionId: CRON_CTX.sessionId,
  sessionKey: CRON_CTX.sessionKey,
  runId: CRON_CTX.runId,
  toolName: 'olympus_read',
  trigger: 'cron',
} satisfies PluginHookToolContext;

export const SUBAGENT_CTX = {
  sessionId: 'sess-subagent',
  sessionKey: 'agent:main:subagent:fixture-child',
  runId: 'turn-subagent',
  senderIsOwner: true,
} satisfies OpenClawPluginToolContext;

export const SUBAGENT_HOOK = {
  ...OWNER_DM_HOOK,
  sessionId: SUBAGENT_CTX.sessionId,
  sessionKey: SUBAGENT_CTX.sessionKey,
  runId: SUBAGENT_CTX.runId,
  requester: { senderIsOwner: true },
} satisfies PluginHookToolContext;

export const HEARTBEAT_IN_MAIN_CTX = {
  sessionId: OWNER_DM_CTX.sessionId,
  sessionKey: OWNER_DM_CTX.sessionKey,
  runId: 'turn-heartbeat',
  senderIsOwner: false,
  inputProvenance: { kind: 'internal_system', sourceTool: 'cron', jobId: 'job-heartbeat-1' },
} satisfies OpenClawPluginToolContext;

export const HEARTBEAT_IN_MAIN_HOOK = {
  ...CRON_HOOK,
  sessionId: HEARTBEAT_IN_MAIN_CTX.sessionId,
  sessionKey: HEARTBEAT_IN_MAIN_CTX.sessionKey,
  runId: HEARTBEAT_IN_MAIN_CTX.runId,
  requester: { senderIsOwner: false },
} satisfies PluginHookToolContext;
