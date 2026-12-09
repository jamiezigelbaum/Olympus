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
  LEVEL_SECURE,
  type SurfaceManageInput,
  type SurfaceManageResult,
  type TurnFacts,
} from '@olympus/memory-core';
import { runSurfaceClientConformance } from '@olympus/memory-core/conformance/surface-client';
import { ENGINE_V1_ROUTES } from '../../src/engine/api-types.ts';
import { ENGINE_DEFAULT_HOST, ENGINE_DEFAULT_PORT, ENV_PORT } from '../../src/install-defaults.ts';
import { createToolTable } from '../../src/surfaces/tools.ts';
import openClawPlugin, {
  ENGINE_UNAVAILABLE_MESSAGE,
  createOpenClawClient,
  createOpenClawPlugin,
  extractTurnFacts,
  resolveScheduledJob,
  type OpenClawCronService,
  type OpenClawPluginApi,
} from '../../src/surfaces/openclaw/index.ts';
import { startFakeEngine, type FakeEngineHandle } from './fake-engine.ts';

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/surfaces/openclaw');

import {
  CODEX_BUILTIN_TOOLS,
  createCodexRuntimeHost,
  CRON_CTX,
  GROUP_CTX,
  HEARTBEAT_IN_MAIN_CTX,
  HOOK_CTX_WITHOUT_PROVENANCE,
  MISSING_PROVENANCE_CTX,
  OTHER_SENDER_DM_CTX,
  OWNER_DM_CTX,
  SUBAGENT_CTX,
} from './openclaw-test-host.ts';

// --- 1. L0 SurfaceClient conformance suite ---

let conformanceEngine: FakeEngineHandle;

beforeAll(async () => {
  conformanceEngine = await startFakeEngine({
    expectedBearer: 'openclaw-test-token',
    askMeFirst: true,
  });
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
  {
    approvalCheck: {
      heldRead: { item_ids: ['conformance-item-1'] },
      otherHeldRead: { item_ids: ['conformance-item-2'] },
      decisionChannel: 'openclaw',
    },
  },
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
      const statusJson = (await statusRes.json()) as {
        limits: readonly { name: string; value: number }[];
      };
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

      const listRes = await turnTools
        .get('olympus_list')!
        .execute('tc-native-1', { kind: 'items' });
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
        {
          id: 'job-daily-digest',
          payload: { kind: 'agentTurn', message: 'Summarize today notes' },
        },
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
    expect((await extractTurnFacts(MISSING_PROVENANCE_CTX, cronService)).sender_is_owner).toBe(
      false,
    );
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
      await resolveScheduledJob('job-daily-digest', {
        list() {
          throw new Error('down');
        },
      }),
    ).toBeNull();
    expect(
      await resolveScheduledJob('job-spaces', {
        list: () => [{ id: 'job-spaces', payload: { message: '   ' } }],
      }),
    ).toEqual({
      job_id: 'job-spaces',
      instructions_hash: createHash('sha256').update('   ', 'utf8').digest('hex'),
    });
    expect(
      await resolveScheduledJob('job-missing-message', {
        list: () => [{ id: 'job-missing-message', payload: {} }],
      }),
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
          list: () => [
            { id: 'job-daily-digest', payload: { kind: 'agentTurn', message: currentMessage } },
          ],
        }),
      });

      // Run 1: exact stored message matches standing grant -> Secure content flows.
      const run1 = await host.executeTool(
        'olympus_read',
        { item_ids: ['item-secure-1'] },
        CRON_CTX,
        'tc-job-1',
      );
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

test('must-hold: empty stored cron instructions are hashed as stored', async () => {
  const engine = await startFakeEngine();
  try {
    const host = createCodexRuntimeHost();
    const jobId = CRON_CTX.inputProvenance!.jobId!;
    createOpenClawPlugin({
      baseUrl: engine.baseUrl,
      getCron: () => ({ list: () => [{ id: jobId, payload: { message: '' } }] }),
    }).register(host.api);
    await host.startServices();
    await host.executeTool('olympus_read', { item_ids: ['fixture-item'] }, CRON_CTX);
    const request = engine.requests.find((row) => row.path === ENGINE_V1_ROUTES.verbRead);
    const body = request?.body as { turn: TurnFacts };
    expect(body.turn.scheduled_job).toEqual({
      job_id: jobId,
      instructions_hash: createHash('sha256').update('').digest('hex'),
    });
  } finally {
    await engine.close();
  }
});

// --- 7. Fix 5: Loopback-only HTTP transport and no redirects ---

describe('OpenClaw surface: loopback-only transport and no redirects (Fix 5)', () => {
  test('must-hold: refuses non-loopback origins and embedded credentials', async () => {
    const badUrls = [
      'https://remote.example.com',
      'http://remote.example.com',
      'http://0.0.0.0',
      'http://user:pass@127.0.0.1',
      'http://127.0.0.1/extra-path',
      'https://127.0.0.1',
    ];
    for (const baseUrl of badUrls) {
      const host = createCodexRuntimeHost({ pluginConfig: { baseUrl, bearerToken: 'fixture' } });
      await expect(
        (async () => {
          openClawPlugin.register(host.api);
          await host.startServices();
        })(),
      ).rejects.toThrow(/loopback/);
    }
  });

  test('must-hold: refuses HTTP redirects and never forwards bearer tokens', async () => {
    const bearerToken = 'fixture-token';
    const destination = await startFakeEngine();
    const engine = await startFakeEngine({ expectedBearer: bearerToken });
    try {
      const host = createCodexRuntimeHost({
        pluginConfig: { baseUrl: engine.baseUrl, bearerToken },
      });
      openClawPlugin.register(host.api);
      await host.startServices();
      engine.setRedirectTarget(destination.baseUrl + ENGINE_V1_ROUTES.status);
      const result = await host.executeTool('olympus_list', { kind: 'items' }, OWNER_DM_CTX);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/redirect/i);
      const request = engine.requests.find((row) => row.path === ENGINE_V1_ROUTES.verbList);
      expect(request?.authorization).toBe(`Bearer ${bearerToken}`);
      expect(destination.requests).toHaveLength(0);
    } finally {
      await engine.close();
      await destination.close();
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
          list: () => [
            { id: 'job-daily-digest', payload: { message: 'Daily digest instructions' } },
          ],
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
    const defaultBaseUrl = `http://${ENGINE_DEFAULT_HOST}:${ENGINE_DEFAULT_PORT}`;
    const deadFetch: typeof fetch = async () => {
      const err = new Error(`connect ECONNREFUSED ${ENGINE_DEFAULT_HOST}:${ENGINE_DEFAULT_PORT}`);
      (err as { code?: string }).code = 'ECONNREFUSED';
      throw err;
    };

    const client = createOpenClawClient({
      baseUrl: defaultBaseUrl,
      fetchImpl: deadFetch,
      limits: DEFAULT_LIMITS,
    });
    expect(await client.health()).toEqual({
      reachable: false,
      message: ENGINE_UNAVAILABLE_MESSAGE,
    });

    const host = createCodexRuntimeHost();
    createOpenClawPlugin({
      baseUrl: defaultBaseUrl,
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

  test('Amendment 22: resolves default port 41900, honors OLYMPUS_PORT and explicit port, and rejects bad ports', async () => {
    const seenUrls: string[] = [];
    const probeFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      const err = new Error('connect ECONNREFUSED');
      (err as { code?: string }).code = 'ECONNREFUSED';
      throw err;
    };
    const baseFacts = { platform: 'darwin' as const, home: '/Users/fixture', env: {} };

    const defaultHost = createCodexRuntimeHost();
    createOpenClawPlugin({ fetchImpl: probeFetch, installFacts: baseFacts }).register(
      defaultHost.api,
    );
    await defaultHost.startServices();
    expect(seenUrls.at(-1)).toBe(
      `http://${ENGINE_DEFAULT_HOST}:${ENGINE_DEFAULT_PORT}${ENGINE_V1_ROUTES.status}`,
    );

    const envHost = createCodexRuntimeHost();
    createOpenClawPlugin({
      fetchImpl: probeFetch,
      installFacts: { ...baseFacts, env: { [ENV_PORT]: '42123' } },
    }).register(envHost.api);
    await envHost.startServices();
    expect(seenUrls.at(-1)).toBe(`http://${ENGINE_DEFAULT_HOST}:42123${ENGINE_V1_ROUTES.status}`);

    const explicitHost = createCodexRuntimeHost({ pluginConfig: { port: 42124 } });
    createOpenClawPlugin({
      fetchImpl: probeFetch,
      installFacts: { ...baseFacts, env: { [ENV_PORT]: '42123' } },
    }).register(explicitHost.api);
    await explicitHost.startServices();
    expect(seenUrls.at(-1)).toBe(`http://${ENGINE_DEFAULT_HOST}:42124${ENGINE_V1_ROUTES.status}`);

    for (const badPort of [0, 65536, 'abc']) {
      const badHost = createCodexRuntimeHost({ pluginConfig: { port: badPort } });
      expect(() =>
        createOpenClawPlugin({ fetchImpl: probeFetch, installFacts: baseFacts }).register(
          badHost.api,
        ),
      ).toThrow();
    }
    const badEnvHost = createCodexRuntimeHost();
    expect(() =>
      createOpenClawPlugin({
        fetchImpl: probeFetch,
        installFacts: { ...baseFacts, env: { [ENV_PORT]: 'not-a-port' } },
      }).register(badEnvHost.api),
    ).toThrow();
  });
});
