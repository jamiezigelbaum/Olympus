import type {
  OpenClawBeforeToolCallResult,
  OpenClawGatewayServiceContext,
  OpenClawPluginApi,
  OpenClawTool,
  OpenClawToolContext,
  OpenClawToolFactory,
} from '../../src/surfaces/openclaw/index.ts';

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
    ctx?: OpenClawToolContext,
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
        const res = (await fn({ toolName, params, toolCallId }, ctx)) as
          | OpenClawBeforeToolCallResult
          | undefined;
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

// --- Recorded OpenClaw tool-context fixtures (OpenClaw docs + M0 test 3) ---

export const OWNER_DM_CTX: OpenClawToolContext = {
  sessionId: 'sess-owner-dm',
  sessionKey: 'agent:main:main',
  turnId: 'turn-owner-1',
  trigger: 'user',
  senderIsOwner: true,
  requester: { senderIsOwner: true, senderId: 'owner-tg-1' },
  inputProvenance: { kind: 'external_user' },
  deliveryContext: { channel: 'chatapp', to: 'other-chat-999' },
};

export const HOOK_CTX_WITHOUT_PROVENANCE: OpenClawToolContext = {
  sessionId: 'sess-owner-dm',
  sessionKey: 'agent:main:main',
  turnId: 'turn-owner-1',
};

export const OTHER_SENDER_DM_CTX: OpenClawToolContext = {
  sessionId: 'sess-other-dm',
  sessionKey: 'agent:main:main',
  turnId: 'turn-other-1',
  trigger: 'user',
  senderIsOwner: false,
  requester: { senderIsOwner: false, senderId: 'stranger-2' },
  inputProvenance: { kind: 'external_user' },
};

export const GROUP_CTX: OpenClawToolContext = {
  sessionId: 'sess-group-1',
  sessionKey: 'agent:main:group:grp-42',
  turnId: 'turn-grp-1',
  trigger: 'user',
  isGroup: true,
  senderIsOwner: true,
  requester: { senderIsOwner: true, senderId: 'owner-tg-1' },
  inputProvenance: { kind: 'external_user' },
};

export const CRON_CTX: OpenClawToolContext = {
  sessionId: 'sess-cron-run-77',
  sessionKey: 'agent:main:cron:run-77',
  trigger: 'cron',
  senderIsOwner: false,
  inputProvenance: { kind: 'internal_system', sourceTool: 'cron', jobId: 'job-daily-digest' },
};

export const SUBAGENT_CTX: OpenClawToolContext = {
  sessionId: 'sess-sub-1',
  sessionKey: 'agent:main:subagent:child-3',
  senderIsOwner: true,
  inputProvenance: { kind: 'inter_session' },
};

export const HEARTBEAT_IN_MAIN_CTX: OpenClawToolContext = {
  sessionId: 'sess-owner-dm',
  sessionKey: 'agent:main:main',
  trigger: 'heartbeat',
  senderIsOwner: true,
  inputProvenance: { kind: 'internal_system', sourceTool: 'cron', jobId: 'job-heartbeat-1' },
};

export const MISSING_PROVENANCE_CTX: OpenClawToolContext = {
  sessionId: 'sess-no-prov',
  sessionKey: 'agent:main:main',
  senderIsOwner: true,
};
