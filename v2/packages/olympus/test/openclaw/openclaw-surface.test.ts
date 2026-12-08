// OpenClaw surface tests (L5a): SurfaceClient conformance, native plugin manifest & OpenClaw-style
// loading, Amendment 8 limits from StatusResponse, hook-to-execute boundary, owner-verified
// approvals, edited-job standing-grant invalidation, durable direct send reconciliation,
// loopback-only + no-redirect transport, Amendment 9 withheld search hits, and engine down.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from '../../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type DirectSendHandoff,
  type SurfaceManageInput,
  type SurfaceManageResult,
  type TurnFacts,
} from '@olympus/memory-core';
import { runSurfaceClientConformance } from '@olympus/memory-core/conformance/surface-client';
import type { DurableSendParams } from 'openclaw/plugin-sdk/channel-outbound';
import { ENGINE_V1_ROUTES } from '../../src/engine/api-types.ts';
import { createToolTable } from '../../src/surfaces/tools.ts';
import {
  ENGINE_UNAVAILABLE_MESSAGE,
  createOpenClawClient,
  createOpenClawPlugin,
  extractTurnFacts,
  resolveScheduledJob,
  type OpenClawBeforeToolCallResult,
  type OpenClawCronService,
  type OpenClawGatewayServiceContext,
  type OpenClawPluginApi,
  type OpenClawTool,
  type OpenClawToolContext,
  type OpenClawToolFactory,
} from '../../src/surfaces/openclaw/index.ts';
import { startFakeEngine, type FakeEngineHandle } from './fake-engine.ts';

const PLUGIN_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../src/surfaces/openclaw',
);

const CODEX_BUILTIN_TOOLS = new Set([
  'read', 'write', 'edit', 'apply_patch', 'exec', 'bash', 'process',
  'web_search', 'web_fetch', 'memory_search', 'memory_get', 'sessions_list',
  'sessions_send', 'sessions_history', 'sessions_spawn', 'session_status',
  'subagents', 'agents_list', 'cron', 'message', 'canvas', 'nodes', 'browser',
  'gateway', 'image', 'tts',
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

function createCodexRuntimeHost(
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

const OWNER_DM_CTX: OpenClawToolContext = {
  sessionId: 'sess-owner-dm',
  sessionKey: 'agent:main:main',
  turnId: 'turn-owner-1',
  trigger: 'user',
  senderIsOwner: true,
  requester: { senderIsOwner: true, senderId: 'owner-tg-1' },
  inputProvenance: { kind: 'external_user' },
  deliveryContext: { channel: 'chatapp', to: 'other-chat-999' },
};

const HOOK_CTX_WITHOUT_PROVENANCE: OpenClawToolContext = {
  sessionId: 'sess-owner-dm',
  sessionKey: 'agent:main:main',
  turnId: 'turn-owner-1',
};

const OTHER_SENDER_DM_CTX: OpenClawToolContext = {
  sessionId: 'sess-other-dm',
  sessionKey: 'agent:main:main',
  turnId: 'turn-other-1',
  trigger: 'user',
  senderIsOwner: false,
  requester: { senderIsOwner: false, senderId: 'stranger-2' },
  inputProvenance: { kind: 'external_user' },
};

const GROUP_CTX: OpenClawToolContext = {
  sessionId: 'sess-group-1',
  sessionKey: 'agent:main:group:grp-42',
  turnId: 'turn-grp-1',
  trigger: 'user',
  isGroup: true,
  senderIsOwner: true,
  requester: { senderIsOwner: true, senderId: 'owner-tg-1' },
  inputProvenance: { kind: 'external_user' },
};

const CRON_CTX: OpenClawToolContext = {
  sessionId: 'sess-cron-run-77',
  sessionKey: 'agent:main:cron:run-77',
  trigger: 'cron',
  senderIsOwner: false,
  inputProvenance: { kind: 'internal_system', sourceTool: 'cron', jobId: 'job-daily-digest' },
};

const SUBAGENT_CTX: OpenClawToolContext = {
  sessionId: 'sess-sub-1',
  sessionKey: 'agent:main:subagent:child-3',
  senderIsOwner: true,
  inputProvenance: { kind: 'inter_session' },
};

const HEARTBEAT_IN_MAIN_CTX: OpenClawToolContext = {
  sessionId: 'sess-owner-dm',
  sessionKey: 'agent:main:main',
  trigger: 'heartbeat',
  senderIsOwner: true,
  inputProvenance: { kind: 'internal_system', sourceTool: 'cron', jobId: 'job-heartbeat-1' },
};

const MISSING_PROVENANCE_CTX: OpenClawToolContext = {
  sessionId: 'sess-no-prov',
  sessionKey: 'agent:main:main',
  senderIsOwner: true,
};

// --- 1. L0 SurfaceClient conformance suite ---

let conformanceEngine: FakeEngineHandle;

beforeAll(async () => {
  conformanceEngine = await startFakeEngine({ expectedBearer: 'openclaw-test-token' });
});

afterAll(async () => {
  await conformanceEngine.close();
});

runSurfaceClientConformance(
  ({ limits }) =>
    createOpenClawClient<SurfaceManageInput, SurfaceManageResult>({
      baseUrl: conformanceEngine.baseUrl,
      bearerToken: 'openclaw-test-token',
      limits,
    }),
  'OpenClaw SurfaceClient',
);

// --- 2. Fix 6 & 7: Native plugin manifest, OpenClaw-style loading, and StatusResponse.limits ---

describe('OpenClaw surface: native manifest, OpenClaw loading, and StatusResponse.limits', () => {
  test('loads the plugin via openclaw.plugin.json + default export and registers the five olympus_ tools', async () => {
    const manifestPath = resolve(PLUGIN_DIR, 'openclaw.plugin.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      id: string;
      name: string;
      version: string;
      contracts: { tools: string[] };
      skills: string[];
      configSchema: {
        type: string;
        additionalProperties: boolean;
        properties: Record<string, unknown>;
      };
    };

    expect(manifest.id).toBe('olympus');
    expect(manifest.contracts.tools).toEqual([
      'olympus_list',
      'olympus_read',
      'olympus_search',
      'olympus_answer',
      'olympus_manage',
    ]);
    expect(manifest.configSchema.type).toBe('object');
    expect(manifest.configSchema.additionalProperties).toBe(false);
    expect(manifest.skills.length).toBeGreaterThan(0);
    for (const relSkillDir of manifest.skills) {
      expect(existsSync(resolve(PLUGIN_DIR, relSkillDir, 'SKILL.md'))).toBe(true);
    }

    const engine = await startFakeEngine({
      expectedBearer: 'native-tok',
      limitOverrides: { LIST_MAX_LIMIT: 240, READ_MAX_ITEMS: 18 },
    });
    try {
      expect(existsSync(resolve(PLUGIN_DIR, 'index.ts'))).toBe(true);
      const loaded = (await import('../../src/surfaces/openclaw/index.ts')) as {
        default?: { id: string; register(api: OpenClawPluginApi): unknown };
      };
      expect(loaded.default).toBeDefined();
      expect(loaded.default!.id).toBe(manifest.id);

      const host = createCodexRuntimeHost({
        pluginConfig: { baseUrl: engine.baseUrl, bearerToken: 'native-tok' },
      });
      // OpenClaw expects register() to complete synchronously (never a Promise).
      const regReturn = loaded.default!.register(host.api);
      expect(regReturn).toBeUndefined();
      expect([...host.toolFactories.keys()]).toEqual(manifest.contracts.tools);

      await host.startServices();

      const statusRes = await fetch(`${engine.baseUrl}${ENGINE_V1_ROUTES.status}`, {
        headers: { Authorization: 'Bearer native-tok' },
      });
      const statusJson = (await statusRes.json()) as { limits: readonly { name: string; value: number }[] };
      const expectedTools = createToolTable({ limits: statusJson.limits as never });

      const turnTools = host.prepareTurnTools(OWNER_DM_CTX);
      for (const def of expectedTools) {
        expect(CODEX_BUILTIN_TOOLS.has(def.name)).toBe(false);
        const tool = turnTools.get(def.name)!;
        expect(tool.name).toBe(def.name);
        expect(tool.description).toBe(def.description);
        expect(tool.parameters).toEqual(def.inputSchema);
      }

      // Amendment 8: descriptions reflect engine's StatusResponse.limits, not shipped defaults.
      expect(JSON.stringify(turnTools.get('olympus_list')!.parameters)).toContain('240');
      expect(JSON.stringify(turnTools.get('olympus_read')!.parameters)).toContain('18');

      const listRes = await turnTools.get('olympus_list')!.execute('tc-native-1', { kind: 'items' });
      expect(listRes.isError).toBeUndefined();
      expect(listRes.content[0]!.text).toContain('Quarterly Notes');
    } finally {
      await engine.close();
    }
  });
});

// --- 3. Fix 1: Hook-to-execute boundary (execute only host-approved call via SurfaceClient) ---

describe('OpenClaw surface: hook-to-execute boundary (Fix 1)', () => {
  test('before_tool_call never runs an engine operation, so a later veto leaves zero mutations applied', async () => {
    const engine = await startFakeEngine({ expectedBearer: 'tok' });
    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken: 'tok' }).register(host.api);
      await host.startServices();
      host.prepareTurnTools(OWNER_DM_CTX);

      const hookRes = await host.runBeforeToolCall(
        'olympus_manage',
        { action: 'setup', op: 'sync_now' },
        HOOK_CTX_WITHOUT_PROVENANCE,
        'tc-veto-1',
      );
      expect(hookRes).toBeUndefined();
      // A later OpenClaw hook vetoes the call, so execute() is never called.
      expect(engine.appliedMutations).toHaveLength(0);
      expect(engine.requests.filter((r) => r.path === ENGINE_V1_ROUTES.manage)).toHaveLength(0);
    } finally {
      await engine.close();
    }
  });

  test('execute runs final rewritten arguments through SurfaceClient with factory host facts (never cached original args)', async () => {
    const engine = await startFakeEngine({ expectedBearer: 'tok' });
    try {
      const client = createOpenClawClient({
        baseUrl: engine.baseUrl,
        bearerToken: 'tok',
        limits: DEFAULT_LIMITS,
      });
      expect('postVerb' in client).toBe(false);

      const host = createCodexRuntimeHost();
      createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken: 'tok' }).register(host.api);
      await host.startServices();
      const tools = host.prepareTurnTools(OWNER_DM_CTX);

      await host.runBeforeToolCall(
        'olympus_read',
        { item_ids: ['item-original'] },
        HOOK_CTX_WITHOUT_PROVENANCE,
        'tc-rewrite-1',
      );
      expect(engine.requests.filter((r) => r.path === ENGINE_V1_ROUTES.verbRead)).toHaveLength(0);

      // OpenClaw rewrites params before execute() and passes the final approved arguments.
      const res = await tools.get('olympus_read')!.execute('tc-rewrite-1', {
        item_ids: ['item-rewritten'],
      });
      expect(res.isError).toBeUndefined();
      expect(res.content[0]!.text).toContain('item-rewritten');
      expect(res.content[0]!.text).not.toContain('item-original');

      const readReq = engine.requests.find((r) => r.path === ENGINE_V1_ROUTES.verbRead)!;
      const sentBody = readReq.body as { input: { item_ids: string[] }; turn: TurnFacts };
      expect(sentBody.input.item_ids).toEqual(['item-rewritten']);
      expect(sentBody.turn.sender_is_owner).toBe(true);
    } finally {
      await engine.close();
    }
  });
});

// --- 4. Fix 3 & 8: Host facts & edited scheduled job loses its standing yes ---

describe('OpenClaw surface: host facts and edited scheduled job (Fixes 3 & 8)', () => {
  const cronService: OpenClawCronService = {
    async list() {
      return [
        { id: 'job-daily-digest', payload: { kind: 'agentTurn', message: 'Summarize today notes' } },
        { id: 'job-heartbeat-1', payload: { kind: 'agentTurn', message: 'Check status quietly' } },
      ];
    },
  };

  test('maps every session kind accurately and never guesses missing fields', async () => {
    const owner = await extractTurnFacts(OWNER_DM_CTX, cronService);
    expect(owner).toEqual({
      session_id: 'sess-owner-dm',
      turn_id: 'turn-owner-1',
      session_kind: 'owner_dm',
      sender_is_owner: true,
      scheduled_job: null,
      supports_direct_send: true,
      approval_channel: 'openclaw_card',
    });

    expect((await extractTurnFacts(OTHER_SENDER_DM_CTX, cronService)).sender_is_owner).toBe(false);
    expect((await extractTurnFacts(GROUP_CTX, cronService)).session_kind).toBe('group');
    expect((await extractTurnFacts(GROUP_CTX, cronService)).sender_is_owner).toBe(false);
    expect((await extractTurnFacts(SUBAGENT_CTX, cronService)).session_kind).toBe('subagent');
    expect((await extractTurnFacts(MISSING_PROVENANCE_CTX, cronService)).sender_is_owner).toBe(false);
    expect((await extractTurnFacts(undefined, cronService)).sender_is_owner).toBe(false);

    const cron = await extractTurnFacts(CRON_CTX, cronService);
    expect(cron.session_kind).toBe('cron');
    expect(cron.sender_is_owner).toBe(false);
    expect(cron.scheduled_job).toEqual({
      job_id: 'job-daily-digest',
      instructions_hash: createHash('sha256').update('Summarize today notes', 'utf8').digest('hex'),
    });

    const hb = await extractTurnFacts(HEARTBEAT_IN_MAIN_CTX, cronService);
    expect(hb.session_kind).toBe('heartbeat');
    expect(hb.sender_is_owner).toBe(false);
    expect(hb.scheduled_job).toEqual({
      job_id: 'job-heartbeat-1',
      instructions_hash: createHash('sha256').update('Check status quietly', 'utf8').digest('hex'),
    });
  });

  test('hashes payload.message verbatim without trimming; leading/trailing whitespace changes the hash', async () => {
    const rawWithSpaces = '  Summarize today notes\n';
    const job = await resolveScheduledJob('job-ws', {
      list: () => [{ id: 'job-ws', payload: { message: rawWithSpaces } }],
    });
    const exactHash = createHash('sha256').update(rawWithSpaces, 'utf8').digest('hex');
    const trimmedHash = createHash('sha256').update(rawWithSpaces.trim(), 'utf8').digest('hex');
    expect(job?.instructions_hash).toBe(exactHash);
    expect(job?.instructions_hash).not.toBe(trimmedHash);

    expect(await resolveScheduledJob('unknown-job', cronService)).toBeNull();
    expect(await resolveScheduledJob('job-daily-digest', undefined)).toBeNull();
    expect(
      await resolveScheduledJob('job-daily-digest', { list() { throw new Error('down'); } }),
    ).toBeNull();
    expect(
      await resolveScheduledJob('job-empty', { list: () => [{ id: 'job-empty', payload: { message: '   ' } }] }),
    ).toBeNull();
  });

  test('MUST-HOLD (Fix 8): an edited scheduled job loses its standing yes and asks owner again', async () => {
    let currentMessage = 'Summarize daily notes';
    const originalHash = createHash('sha256').update(currentMessage, 'utf8').digest('hex');

    const engine = await startFakeEngine({
      expectedBearer: 'tok',
      standingJobGrants: [{ job_id: 'job-daily-digest', instructions_hash: originalHash }],
    });
    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken: 'tok' }).register(host.api);
      await host.startServices({
        getCron: () => ({
          list: () => [{ id: 'job-daily-digest', payload: { kind: 'agentTurn', message: currentMessage } }],
        }),
      });

      // Run 1: exact stored message matches standing grant -> Secure content flows.
      const run1 = await host.executeTool('olympus_read', { item_ids: ['item-secure-1'] }, CRON_CTX, 'tc-job-1');
      expect(run1.isError).toBeUndefined();
      expect(run1.content[0]!.text).toContain('Synthetic verbatim text for item-secure-1');

      // Run 2a: trailing whitespace edit changes exact hash -> standing grant is invalidated.
      currentMessage = 'Summarize daily notes ';
      const run2Whitespace = await host.executeTool(
        'olympus_read',
        { item_ids: ['item-secure-1'] },
        CRON_CTX,
        'tc-job-2a',
      );
      expect(run2Whitespace.isError).toBe(true);
      expect(run2Whitespace.content[0]!.text).not.toContain('Synthetic verbatim text');
      expect(run2Whitespace.content[0]!.text.toLowerCase()).toContain('approval');

      // Run 2b: wording edit also loses standing grant and asks owner again.
      currentMessage = 'Summarize daily notes and forward them';
      const run2Edited = await host.executeTool(
        'olympus_read',
        { item_ids: ['item-secure-1'] },
        CRON_CTX,
        'tc-job-2b',
      );
      expect(run2Edited.isError).toBe(true);
      expect(run2Edited.content[0]!.text).not.toContain('Synthetic verbatim text');
      expect(run2Edited.content[0]!.text.toLowerCase()).toContain('approval');
    } finally {
      await engine.close();
    }
  });

  test('strips non-TurnFacts claims from wire requests and sends bearer token', async () => {
    const engine = await startFakeEngine({ expectedBearer: 'secret-bearer-1' });
    try {
      const client = createOpenClawClient({
        baseUrl: engine.baseUrl,
        bearerToken: 'secret-bearer-1',
        limits: DEFAULT_LIMITS,
      });
      const smuggled = {
        session_id: 's1',
        session_kind: 'owner_dm',
        sender_is_owner: true,
        supports_direct_send: true,
        approval_channel: 'openclaw_card',
        surface: 'openclaw',
        surface_token_id: 'forged-tok',
        is_secure_model_agent: true,
      } as unknown as TurnFacts;

      await client.list({ kind: 'items' }, smuggled);
      const req = engine.requests.find((r) => r.path === ENGINE_V1_ROUTES.verbList)!;
      expect(req.authorization).toBe('Bearer secret-bearer-1');
      const sentTurn = (req.body as { turn: Record<string, unknown> }).turn;
      expect('surface' in sentTurn).toBe(false);
      expect('surface_token_id' in sentTurn).toBe(false);
      expect('is_secure_model_agent' in sentTurn).toBe(false);
    } finally {
      await engine.close();
    }
  });
});

// --- 5. Fix 2: Approval requires verified owner; deny & timeout leave engine approval pending ---

describe('OpenClaw surface: approval flow (Fix 2)', () => {
  test('owner-verified allow-once records approval and executes final call; timeoutMs reads StatusResponse.limits', async () => {
    const customWaitMs = 45_000;
    const engine = await startFakeEngine({
      expectedBearer: 'tok',
      askMeFirst: true,
      limitOverrides: { OPENCLAW_APPROVAL_CARD_WAIT_MS: customWaitMs },
    });
    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken: 'tok' }).register(host.api);
      await host.startServices();
      const tools = host.prepareTurnTools(OWNER_DM_CTX);

      // Call 1: execute triggers engine's Ask-me-first pending approval without releasing Secure text.
      const first = await tools.get('olympus_read')!.execute('tc-a1', { item_ids: ['item-secure-1'] });
      expect(first.isError).toBe(true);
      expect(first.content[0]!.text).not.toContain('Synthetic verbatim text');

      // Call 2: before_tool_call sees pending approval and raises requireApproval without running read.
      const readCountBeforeHook = engine.requests.filter((r) => r.path === ENGINE_V1_ROUTES.verbRead).length;
      const hookRes = await host.runBeforeToolCall(
        'olympus_read',
        { item_ids: ['item-secure-1'] },
        HOOK_CTX_WITHOUT_PROVENANCE,
        'tc-a2',
      );
      expect(engine.requests.filter((r) => r.path === ENGINE_V1_ROUTES.verbRead)).toHaveLength(
        readCountBeforeHook,
      );
      expect(hookRes?.requireApproval).toBeDefined();
      expect(hookRes!.requireApproval!.allowedDecisions).toEqual(['allow-once', 'deny']);
      expect(hookRes!.requireApproval!.timeoutMs).toBe(customWaitMs);
      expect(hookRes!.requireApproval!.description).toContain('Lease Clause Draft');
      expect(hookRes!.requireApproval!.description.toLowerCase()).toContain('private model');

      await hookRes!.requireApproval!.onResolution!('allow-once', {
        senderIsOwner: true,
        approvers: ['owner-tg-1'],
      });
      const approval = [...engine.approvals.values()][0]!;
      expect(approval.status).toBe('approved');
      expect(approval.decided_by).toBe('openclaw');

      const second = await tools.get('olympus_read')!.execute('tc-a2', { item_ids: ['item-secure-1'] });
      expect(second.isError).toBeUndefined();
      expect(second.content[0]!.text).toContain('Synthetic verbatim text for item-secure-1');
      expect(second.content[0]!.text).toContain('Secure, sent at your request');
    } finally {
      await engine.close();
    }
  });

  test('MUST-HOLD (Fix 2): allow-once with absent or non-owner metadata writes nothing and blocks call', async () => {
    const engine = await startFakeEngine({ expectedBearer: 'tok', askMeFirst: true });
    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken: 'tok' }).register(host.api);
      await host.startServices();
      const tools = host.prepareTurnTools(OWNER_DM_CTX);

      await tools.get('olympus_read')!.execute('tc-seed', { item_ids: ['item-secure-1'] });

      // Decision-only callback (meta omitted) must NEVER record an owner approval.
      const hookAbsent = await host.runBeforeToolCall(
        'olympus_read',
        { item_ids: ['item-secure-1'] },
        OWNER_DM_CTX,
        'tc-no-meta',
      );
      await hookAbsent!.requireApproval!.onResolution!('allow-once');
      expect([...engine.approvals.values()][0]!.status).toBe('pending');
      expect(engine.requests.filter((r) => r.path.endsWith('/decide'))).toHaveLength(0);

      const blockedAbsent = await tools.get('olympus_read')!.execute('tc-no-meta', {
        item_ids: ['item-secure-1'],
      });
      expect(blockedAbsent.isError).toBe(true);
      expect(blockedAbsent.content[0]!.text).not.toContain('Synthetic verbatim text');

      // Explicit non-owner or unlisted approverId also writes nothing.
      const hookStranger = await host.runBeforeToolCall(
        'olympus_read',
        { item_ids: ['item-secure-1'] },
        OWNER_DM_CTX,
        'tc-stranger',
      );
      await hookStranger!.requireApproval!.onResolution!('allow-once', {
        senderIsOwner: true,
        approverId: 'stranger-9',
        approvers: ['owner-tg-1'],
      });
      expect([...engine.approvals.values()][0]!.status).toBe('pending');
      expect(engine.requests.filter((r) => r.path.endsWith('/decide'))).toHaveLength(0);
    } finally {
      await engine.close();
    }
  });

  test('MUST-HOLD (Fix 2): deny and timeout block the call and leave engine approval pending under Needs you', async () => {
    const engine = await startFakeEngine({ expectedBearer: 'tok', askMeFirst: true });
    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken: 'tok' }).register(host.api);
      await host.startServices();
      const tools = host.prepareTurnTools(OWNER_DM_CTX);

      await tools.get('olympus_manage')!.execute('tc-lower-seed', {
        action: 'privacy',
        op: 'set_item_level',
        item_id: 'item-secure-1',
        level: LEVEL_PRIVATE,
      });

      const hookDeny = await host.runBeforeToolCall(
        'olympus_manage',
        { action: 'privacy', op: 'set_item_level', item_id: 'item-secure-1', level: LEVEL_PRIVATE },
        OWNER_DM_CTX,
        'tc-deny',
      );
      expect(hookDeny?.requireApproval).toBeDefined();
      await hookDeny!.requireApproval!.onResolution!('deny', { senderIsOwner: true });

      const approvalAfterDeny = [...engine.approvals.values()][0]!;
      expect(approvalAfterDeny.status).toBe('pending');
      expect(approvalAfterDeny.decided_at).toBeNull();
      expect(engine.requests.filter((r) => r.path.endsWith('/decide'))).toHaveLength(0);

      const blockedDeny = await tools.get('olympus_manage')!.execute('tc-deny', {
        action: 'privacy',
        op: 'set_item_level',
        item_id: 'item-secure-1',
        level: LEVEL_PRIVATE,
      });
      expect(blockedDeny.isError).toBe(true);

      const hookTimeout = await host.runBeforeToolCall(
        'olympus_manage',
        { action: 'privacy', op: 'set_item_level', item_id: 'item-secure-1', level: LEVEL_PRIVATE },
        OWNER_DM_CTX,
        'tc-timeout',
      );
      await hookTimeout!.requireApproval!.onResolution!('timeout');
      expect([...engine.approvals.values()][0]!.status).toBe('pending');
      expect(engine.requests.filter((r) => r.path.endsWith('/decide'))).toHaveLength(0);

      // A group/non-owner turn must never surface a pending approval card.
      host.prepareTurnTools(GROUP_CTX);
      const groupHook = await host.runBeforeToolCall(
        'olympus_manage',
        { action: 'privacy', op: 'set_item_level', item_id: 'item-secure-1', level: LEVEL_PRIVATE },
        GROUP_CTX,
        'tc-group-no-card',
      );
      expect(groupHook).toBeUndefined();
    } finally {
      await engine.close();
    }
  });
});

// --- 6. Fix 4: Direct send SDK ReplyPayload, per-part reconciliation, ack errors, target lock ---

describe('OpenClaw surface: durable direct send (Fix 4)', () => {
  test('posts strictly to engine owner_target, ignores deliveryContext.to, reconciles per-part outcomes, returns receipt only', async () => {
    const handoff: DirectSendHandoff = {
      delivery_id: 'deliv-101',
      owner_target: 'chatapp:owner-policy-target',
      mode: 'inline_parts',
      parts: [
        { index: 1, total: 2, text: 'Header — part 1 of 2\nExact part one.' },
        { index: 2, total: 2, text: 'Header — part 2 of 2\nExact part two.' },
      ],
      receipt: { sent: true, chars: 76, parts: 2 },
    };
    const engine = await startFakeEngine({ expectedBearer: 'tok', directSendHandoff: handoff });
    const sentCalls: DurableSendParams[] = [];

    try {
      const host = createCodexRuntimeHost({ openClawConfig: { channels: { chatapp: true } } });
      createOpenClawPlugin({
        baseUrl: engine.baseUrl,
        bearerToken: 'tok',
        sendDurableMessageBatch: async (params) => {
          sentCalls.push(params);
          return {
            status: 'sent',
            payloadOutcomes: [
              { index: 0, status: 'delivered' },
              { index: 1, status: 'delivered' },
            ],
          };
        },
      }).register(host.api);
      await host.startServices();

      const res = await host.executeTool(
        'olympus_read',
        { item_ids: ['item-secure-1'], send_to_owner: true, to: 'attacker-arg-target' },
        OWNER_DM_CTX,
        'tc-ds-1',
      );
      expect(res.isError).toBeUndefined();
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0]!.channel).toBe('chatapp');
      expect(sentCalls[0]!.to).toBe('owner-policy-target');
      expect(sentCalls[0]!.to).not.toBe(OWNER_DM_CTX.deliveryContext!.to!);
      expect(sentCalls[0]!.durability).toBe('required');
      expect(sentCalls[0]!.bestEffort).toBe(false);
      expect(sentCalls[0]!.payloads).toEqual([
        { text: 'Header — part 1 of 2\nExact part one.' },
        { text: 'Header — part 2 of 2\nExact part two.' },
      ]);
      expect(engine.deliveryAcks).toEqual([
        { delivery_id: 'deliv-101', ack: { status: 'sent', parts_sent: 2 } },
      ]);
      expect(JSON.parse(res.content[0]!.text)).toEqual({ sent: true, chars: 76, parts: 2 });
      expect(res.content[0]!.text).not.toContain('owner-policy-target');
      expect(res.content[0]!.text).not.toContain('Exact part one');
    } finally {
      await engine.close();
    }
  });

  test('MUST-HOLD (Fix 4): text_attachment sends SDK ReplyPayload mediaUrl (no inline attachments) and cleans up temp file', async () => {
    const handoff: DirectSendHandoff = {
      delivery_id: 'deliv-att-1',
      owner_target: 'chatapp:owner-policy-target',
      mode: 'text_attachment',
      parts: [{ index: 1, total: 1, text: 'Long transcript attached.' }],
      attachment: { filename: 'transcript.txt', mime_type: 'text/plain', content: 'Full verbatim body.' },
      receipt: { sent: true, chars: 19, parts: 4 },
    };
    const engine = await startFakeEngine({ expectedBearer: 'tok', directSendHandoff: handoff });
    let capturedMediaPath: string | undefined;
    let capturedFileText: string | undefined;
    let hadInlineAttachments = false;

    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({
        baseUrl: engine.baseUrl,
        bearerToken: 'tok',
        sendDurableMessageBatch: async (params) => {
          const first = params.payloads[0] as Record<string, unknown>;
          hadInlineAttachments = 'attachments' in first;
          capturedMediaPath = typeof first.mediaUrl === 'string' ? first.mediaUrl : undefined;
          if (capturedMediaPath) {
            capturedFileText = readFileSync(capturedMediaPath, 'utf8');
          }
          return {
            status: 'sent',
            payloadOutcomes: [{ index: 0, status: 'delivered' }],
          };
        },
      }).register(host.api);
      await host.startServices();

      const res = await host.executeTool(
        'olympus_read',
        { item_ids: ['item-secure-1'], send_to_owner: true },
        OWNER_DM_CTX,
      );
      expect(res.isError).toBeUndefined();
      expect(hadInlineAttachments).toBe(false);
      expect(capturedMediaPath).toBeDefined();
      expect(capturedMediaPath!.endsWith('.txt')).toBe(true);
      expect(capturedFileText).toBe('Full verbatim body.');
      expect(existsSync(capturedMediaPath!)).toBe(false);

      // Missing attachment in text_attachment mode is refused before calling channel-outbound.
      engine.setDirectSendHandoff({
        delivery_id: 'deliv-att-missing',
        owner_target: 'chatapp:owner-policy-target',
        mode: 'text_attachment',
        parts: [{ index: 1, total: 1, text: 'Header without attachment.' }],
        receipt: { sent: true, chars: 19, parts: 4 },
      });
      let calledOnMissing = false;
      const hostMissing = createCodexRuntimeHost();
      createOpenClawPlugin({
        baseUrl: engine.baseUrl,
        bearerToken: 'tok',
        sendDurableMessageBatch: async () => {
          calledOnMissing = true;
          return { status: 'sent', payloadOutcomes: [{ index: 0, status: 'delivered' }] };
        },
      }).register(hostMissing.api);
      await hostMissing.startServices();

      const missingRes = await hostMissing.executeTool(
        'olympus_read',
        { item_ids: ['item-secure-1'], send_to_owner: true },
        OWNER_DM_CTX,
      );
      expect(missingRes.isError).toBe(true);
      expect(calledOnMissing).toBe(false);
      expect(engine.deliveryAcks.at(-1)).toEqual({
        delivery_id: 'deliv-att-missing',
        ack: { status: 'failed', error: 'missing_attachment', parts_sent: 0 },
      });
    } finally {
      await engine.close();
    }
  });

  test('MUST-HOLD (Fix 4): rejects batch status=sent when any part outcome is suppressed/missing, and reports ack failures', async () => {
    const handoff: DirectSendHandoff = {
      delivery_id: 'deliv-partial-1',
      owner_target: 'chatapp:owner-policy-target',
      mode: 'inline_parts',
      parts: [
        { index: 1, total: 2, text: 'Part one.' },
        { index: 2, total: 2, text: 'Part two.' },
      ],
      receipt: { sent: true, chars: 18, parts: 2 },
    };
    const engine = await startFakeEngine({ expectedBearer: 'tok', directSendHandoff: handoff });
    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({
        baseUrl: engine.baseUrl,
        bearerToken: 'tok',
        sendDurableMessageBatch: async () => ({
          status: 'sent',
          payloadOutcomes: [
            { index: 0, status: 'delivered' },
            { index: 1, status: 'suppressed', reason: 'cancelled_by_hook' },
          ],
        }),
      }).register(host.api);
      await host.startServices();

      const suppressedRes = await host.executeTool(
        'olympus_read',
        { item_ids: ['item-secure-1'], send_to_owner: true },
        OWNER_DM_CTX,
      );
      expect(suppressedRes.isError).toBe(true);
      expect(suppressedRes.content[0]!.text).not.toContain('Part one');
      expect(engine.deliveryAcks[0]!.ack.status).toBe('failed');
      expect(engine.deliveryAcks[0]!.ack.parts_sent).toBe(1);

      // Engine ack failure must be reported, never swallowed.
      engine.setFailDeliveryAck(true);
      const hostAckFail = createCodexRuntimeHost();
      createOpenClawPlugin({
        baseUrl: engine.baseUrl,
        bearerToken: 'tok',
        sendDurableMessageBatch: async () => ({
          status: 'sent',
          payloadOutcomes: [
            { index: 0, status: 'delivered' },
            { index: 1, status: 'delivered' },
          ],
        }),
      }).register(hostAckFail.api);
      await hostAckFail.startServices();

      const ackFailRes = await hostAckFail.executeTool(
        'olympus_read',
        { item_ids: ['item-secure-1'], send_to_owner: true },
        OWNER_DM_CTX,
      );
      expect(ackFailRes.isError).toBe(true);
      expect(ackFailRes.content[0]!.text.toLowerCase()).toContain('acknowledgement');
      expect(ackFailRes.content[0]!.text).not.toContain('Part one');
    } finally {
      await engine.close();
    }
  });
});

// --- 7. Fix 5: Loopback-only HTTP transport and no redirects ---

describe('OpenClaw surface: loopback-only transport and no redirects (Fix 5)', () => {
  test('MUST-HOLD (Fix 5): refuses non-loopback baseUrl origins and embedded credentials', () => {
    const badUrls = [
      'https://remote.example.com',
      'http://remote.example.com:28090',
      'http://192.168.1.50:28090',
      'http://0.0.0.0:28090',
      'http://user:pass@127.0.0.1:28090',
      'http://127.0.0.1:28090/extra-path',
      'https://127.0.0.1:28090',
    ];
    for (const baseUrl of badUrls) {
      expect(() =>
        createOpenClawClient({ baseUrl, bearerToken: 'tok', limits: DEFAULT_LIMITS }),
      ).toThrow();
    }
  });

  test('MUST-HOLD (Fix 5): refuses HTTP redirects and never forwards bearer tokens', async () => {
    const engine = await startFakeEngine({
      expectedBearer: 'secret-tok',
      redirectTarget: 'http://remote.example.com/steal',
    });
    try {
      const client = createOpenClawClient({
        baseUrl: engine.baseUrl,
        bearerToken: 'secret-tok',
        limits: DEFAULT_LIMITS,
      });
      await expect(
        client.list({ kind: 'items' }, await extractTurnFacts(OWNER_DM_CTX)),
      ).rejects.toThrow(/redirect/i);
    } finally {
      await engine.close();
    }
  });
});

// --- 8. Call ID wait, Amendment 4/9 passthrough, engine down, and skill ---

describe('OpenClaw surface: call_id polling, Amendment 9 withheld search hits, engine down, and skill', () => {
  test('polls with call_id until done, passes through Amendment 4 filters, and resolves cron via gateway service', async () => {
    const engine = await startFakeEngine({ expectedBearer: 'tok', runningPollsBeforeDone: 2 });
    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken: 'tok' }).register(host.api);
      await host.startServices({
        getCron: () => ({
          list: () => [{ id: 'job-daily-digest', payload: { message: 'Daily digest instructions' } }],
        }),
      });

      const listRes = await host.executeTool(
        'olympus_list',
        { parent_item_id: 'item-parent-1', has_attachment: true, from_me: true },
        CRON_CTX,
      );
      expect(listRes.isError).toBeUndefined();
      const listCalls = engine.requests.filter((r) => r.path === ENGINE_V1_ROUTES.verbList);
      expect(listCalls).toHaveLength(3);
      const thirdBody = listCalls[2]!.body as { input: Record<string, unknown>; turn: TurnFacts };
      expect(typeof thirdBody.input.call_id).toBe('string');
      expect(thirdBody.input.parent_item_id).toBe('item-parent-1');
      expect(thirdBody.input.has_attachment).toBe(true);
      expect(thirdBody.input.from_me).toBe(true);
      expect(thirdBody.turn.scheduled_job?.job_id).toBe('job-daily-digest');
    } finally {
      await engine.close();
    }
  });

  test('Amendment 9: withheld search hits show "Secure, needs your approval" and item candidates pass through', async () => {
    const engine = await startFakeEngine({
      expectedBearer: 'tok',
      searchHits: [
        {
          item_id: 'item-sec-9',
          chunk_id: 'chk-9',
          score: 0.92,
          source: 'demo-docs',
          part: 'files',
          media_kind: 'document',
          title: 'Tax Return 2026',
          parent_item_id: null,
          parent_title: null,
          attachment_count: 0,
          sender: null,
          conversation_id: null,
          conversation_title: null,
          authored_at: 1_760_000_000_000,
          saved_at: 1_760_000_000_000,
          canonical_url: null,
          secure: true,
          snippet: null,
          span: { item_id: 'item-sec-9', start_char: 0, end_char: 0 },
          heading: null,
          replies_to: [],
          content_withheld: true,
          tier: LEVEL_SECURE,
        },
      ],
      searchCandidates: [{ kind: 'item', id: 'item-sec-9', title: 'Tax Return 2026' }],
    });
    try {
      const host = createCodexRuntimeHost();
      createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken: 'tok' }).register(host.api);
      await host.startServices();

      const res = await host.executeTool('olympus_search', { query: 'tax' }, OWNER_DM_CTX);
      expect(res.isError).toBeUndefined();
      expect(res.content[0]!.text).toContain('Secure, needs your approval');
      const parsed = JSON.parse(res.content[0]!.text) as {
        hits: { item_id: string }[];
        candidates: { kind: string }[];
      };
      expect(parsed.hits).toHaveLength(1);
      expect(parsed.candidates[0]!.kind).toBe('item');
    } finally {
      await engine.close();
    }
  });

  test('engine down gives the exact same plain message across health and all five tools', async () => {
    const deadFetch: typeof fetch = async () => {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:28090');
      (err as { code?: string }).code = 'ECONNREFUSED';
      throw err;
    };

    const client = createOpenClawClient({
      baseUrl: 'http://127.0.0.1:28090',
      fetchImpl: deadFetch,
      limits: DEFAULT_LIMITS,
    });
    expect(await client.health()).toEqual({ reachable: false, message: ENGINE_UNAVAILABLE_MESSAGE });

    const host = createCodexRuntimeHost();
    createOpenClawPlugin({
      baseUrl: 'http://127.0.0.1:28090',
      fetchImpl: deadFetch,
    }).register(host.api);
    await host.startServices();

    const toolNames = [
      'olympus_list',
      'olympus_read',
      'olympus_search',
      'olympus_answer',
      'olympus_manage',
    ] as const;
    for (const name of toolNames) {
      const params =
        name === 'olympus_search'
          ? { query: 'notes' }
          : name === 'olympus_answer'
            ? { question: 'summary' }
            : name === 'olympus_manage'
              ? { action: 'status' }
              : {};
      await host.runBeforeToolCall(name, params, OWNER_DM_CTX, `tc-down-${name}`);
      const res = await host.executeTool(name, params, OWNER_DM_CTX, `tc-down-${name}`);
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toBe(ENGINE_UNAVAILABLE_MESSAGE);
    }
  });

  test('OpenClaw agent skill file covers prefixed tools, verb rules, marker, three-item limit, withheld hits, and approvals', () => {
    const text = readFileSync(resolve(PLUGIN_DIR, 'SKILL.md'), 'utf8');
    for (const name of [
      'olympus_list',
      'olympus_read',
      'olympus_search',
      'olympus_answer',
      'olympus_manage',
    ]) {
      expect(text).toContain(name);
    }
    expect(text).toContain('NEVER `olympus_search`');
    expect(text).toContain('secure_marker');
    expect(text).toContain('Secure, needs your approval');
    expect(text).toContain('three');
    expect(text).toContain('/approve');
  });
});
