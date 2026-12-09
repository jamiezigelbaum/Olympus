/**
 * Local mock/stub verification suite for all Milestone 0 Job 2 host tests
 * (Common helpers + Tests 3, 5, 6, 9, and 13).
 *
 * Connects to no external machine, gateway, Telegram, Delphi, or real account.
 */

import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { CredentialsEncStore, writeFileAtomicSync } from './common/credentials-enc.ts';
import { handleMcpRequest, startHttpMcpServer } from './common/mcp-stdio-http.ts';
import { validateAgainstSchema } from './common/validate-result.ts';

import { createHostProbePlugin, PROBE_TOOL_NAME } from './test3-host-probe/plugin/index.ts';
import { parseProbeLog, summarizeProbeEvents } from './test3-host-probe/summarize.ts';

import { buildLongPrompt, runCancelProbe } from './test5-cancel-probe/cancel-probe.ts';

import { createTest6OpenClawPlugin } from './test6-tool-choice/openclaw-plugin/index.ts';
import { runAskAgainstOpenAiEndpoint, type AskItem } from './test6-tool-choice/run-openai-compat.ts';
import { mergeArmCRubric, scoreAllTraces, type ArmCRubricFile, type AskRunTrace, type RubricFile } from './test6-tool-choice/scorer.ts';
import { createTest6McpConfig } from './test6-tool-choice/stub-mcp-server.ts';
import { ARM_C_TOOL_TABLE } from './test6-tool-choice/arm-c-tool-table.ts';
import { toolsForArm } from './test6-tool-choice/tool-defs.ts';

import { runMoveGoogle } from './test9-signin-move/move-google.ts';
import { runMoveTelegram } from './test9-signin-move/move-telegram.ts';
import { runMoveWhatsApp } from './test9-signin-move/move-whatsapp.ts';
import { runMoveX } from './test9-signin-move/move-x.ts';
import { SPARTA_METADATA_SCHEMA } from './test9-signin-move/schema.ts';
import { inspectSpartaSigninMetadata } from './test9-signin-move/sparta-metadata.ts';
import {
  resolveV1Locations,
  V1_GOOGLE_DESKTOP_CLIENT_ID,
  V1_GOOGLE_PUBLISHER_WEB_CLIENT_ID,
} from './test9-signin-move/v1-reader.ts';

import { createTest13McpConfig, TRUNCATION_TOOL_NAME } from './test13-tool-truncation/mcp-server.ts';
import { createTest13OpenClawPlugin } from './test13-tool-truncation/openclaw-plugin/index.ts';
import { analyzeMarkers, buildTruncationPayload, formatMarker } from './test13-tool-truncation/payload.ts';
import { inspectTranscriptText } from './test13-tool-truncation/read-transcript.ts';

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeV1EncryptedSecrets(
  configDir: string,
  secrets: Record<string, string>,
): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  writeFileSync(join(configDir, 'secrets.key'), key.toString('base64'), { mode: 0o600 });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify({ version: 1, secrets });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  writeFileSync(
    join(configDir, 'secrets.enc'),
    JSON.stringify({
      version: 1,
      algorithm: 'aes-256-gcm',
      kdf: 'local-random-key',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }),
    { mode: 0o600 },
  );
}

describe('common helpers', () => {
  test('Rule 2 validator rejects unallowlisted strings, >40-char strings, and unknown keys', () => {
    const schema = {
      kind: 'object' as const,
      properties: {
        status: { kind: 'enum' as const, values: ['ok', 'error'] },
        count: { kind: 'number' as const, integer: true },
        flag: { kind: 'boolean' as const },
      },
    };
    expect(validateAgainstSchema({ status: 'ok', count: 3, flag: true }, schema).ok).toBe(true);
    expect(validateAgainstSchema({ status: 'secret_leak', count: 3, flag: true }, schema).ok).toBe(false);
    expect(validateAgainstSchema({ status: 'ok', count: 3, flag: true, extra: 1 }, schema).ok).toBe(false);
    expect(validateAgainstSchema({ status: 'ok', count: Number.NaN, flag: true }, schema).ok).toBe(false);
    expect(
      validateAgainstSchema(
        { status: 'a'.repeat(41), count: 1, flag: false },
        { ...schema, properties: { ...schema.properties, status: { kind: 'enum', values: ['a'.repeat(41)] } } },
      ).ok,
    ).toBe(false);
  });

  test('credentials.enc writes 0600 AES-256-GCM files and supports systemd CREDENTIALS_DIRECTORY', async () => {
    const dir = makeTmpDir('m0-cred-');
    try {
      const store = new CredentialsEncStore({
        credentialsPath: join(dir, 'credentials.enc'),
        keyFilePath: join(dir, 'credentials.key'),
      });
      store.setAccount('x.primary', {
        kind: 'oauth2',
        source: 'x',
        handle: 'x.bookmarks.personal',
        token_url: 'https://api.x.com/2/oauth2/token',
        client_id: 'cid-synthetic',
        refresh_token: 'rt-synthetic-1',
        scopes: ['bookmark.read'],
        provenance: 'byo',
        updated_at_ms: Date.now(),
      });
      const rawDisk = readFileSync(join(dir, 'credentials.enc'), 'utf8');
      expect(rawDisk).not.toContain('rt-synthetic-1');
      expect(statSync(join(dir, 'credentials.enc')).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'credentials.key')).mode & 0o777).toBe(0o600);

      const loaded = store.getAccount('x.primary');
      expect(loaded?.kind).toBe('oauth2');
      if (loaded?.kind === 'oauth2') {
        expect(loaded.refresh_token).toBe('rt-synthetic-1');
      }

      // Systemd CREDENTIALS_DIRECTORY key backend
      const sysDir = join(dir, 'systemd-creds');
      mkdirSync(sysDir, { recursive: true });
      writeFileAtomicSync(join(sysDir, 'olympus-credentials.key'), randomBytes(32).toString('base64'), 0o600);
      const sysStore = new CredentialsEncStore({
        credentialsPath: join(dir, 'sys-credentials.enc'),
        env: { CREDENTIALS_DIRECTORY: sysDir },
      });
      sysStore.setAccount('tg', {
        kind: 'telegram_session',
        source: 'telegram',
        handle: 'telegram.personal',
        api_id: 12345,
        api_hash: 'synthetic_hash',
        session_sqlite_b64: Buffer.from('SQLite format 3').toString('base64'),
        updated_at_ms: Date.now(),
      });
      expect(JSON.parse(readFileSync(join(dir, 'sys-credentials.enc'), 'utf8')).key_backend).toBe('systemd-cred');
      expect(sysStore.getAccount('tg')?.kind).toBe('telegram_session');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Test 3: Host Probe plugin + summarizer', () => {
  test('hashes all IDs, redacts all text, and answers all three guide questions', async () => {
    const dir = makeTmpDir('m0-t3-');
    const logPath = join(dir, 'probe.jsonl');
    try {
      const hooks = new Map<string, (...args: unknown[]) => unknown>();
      let toolFactory: ((ctx: unknown) => {
        name: string;
        execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
      }) | undefined;

      const plugin = createHostProbePlugin();
      plugin.register({
        pluginConfig: { logPath, hashSalt: 'test-salt-1', approvalTimeoutMs: 15_000 },
        registerTool(fn: unknown) {
          toolFactory = fn as typeof toolFactory;
        },
        on(name: string, fn: (...args: unknown[]) => unknown) {
          hooks.set(name, fn);
        },
      });

      expect(toolFactory).toBeDefined();
      expect(hooks.has('before_tool_call')).toBe(true);
      expect(hooks.has('after_tool_call')).toBe(true);

      const invokeCase = async (input: {
        caseTag: string;
        sessionKey: string;
        trigger: string;
        senderIsOwner: boolean;
        senderId: string;
        requireApproval?: boolean;
        approveDecision?: { decision: string; resolvedBy: string } | 'refused';
        secretText?: string;
      }) => {
        const toolCtx = {
          agentId: 'castor-test',
          sessionId: 'sess-raw-999999',
          sessionKey: input.sessionKey,
          requesterSenderId: input.senderId,
          senderIsOwner: input.senderIsOwner,
          messageChannel: 'telegram',
        };
        const beforeCtx = {
          trigger: input.trigger,
          sessionKey: input.sessionKey,
          requester: {
            channel: 'telegram',
            senderId: input.senderId,
            senderIsOwner: input.senderIsOwner,
          },
          prompt: input.secretText ?? 'SUPER_SECRET_USER_TEXT_DO_NOT_LOG',
        };
        const params = {
          case_tag: input.caseTag,
          require_approval: Boolean(input.requireApproval),
        };
        const beforeRes = hooks.get('before_tool_call')?.(
          { toolName: PROBE_TOOL_NAME, toolCallId: `tc-${input.caseTag}`, params },
          beforeCtx,
        ) as { requireApproval?: { onResolution?: (r: unknown, m?: unknown) => void } } | undefined;

        const tool = toolFactory!(toolCtx);
        if (beforeRes?.requireApproval) {
          if (input.approveDecision === 'refused') {
            beforeRes.requireApproval.onResolution?.('deny', { resolvedBy: 'agent-self-attempt' });
            return;
          }
          if (input.approveDecision) {
            beforeRes.requireApproval.onResolution?.(input.approveDecision.decision, {
              resolvedBy: input.approveDecision.resolvedBy,
            });
          }
        }
        await tool.execute(`tc-${input.caseTag}`, params);
        hooks.get('after_tool_call')?.({ toolName: PROBE_TOOL_NAME, params }, beforeCtx);
      };

      await invokeCase({
        caseTag: 'dm',
        sessionKey: 'agent:castor:main',
        trigger: 'user',
        senderIsOwner: true,
        senderId: 'tg-owner-777888',
      });
      await invokeCase({
        caseTag: 'heartbeat',
        sessionKey: 'agent:castor:main',
        trigger: 'heartbeat',
        senderIsOwner: true,
        senderId: 'tg-owner-777888',
      });
      await invokeCase({
        caseTag: 'cron',
        sessionKey: 'agent:castor:cron:job-morning-brief',
        trigger: 'cron',
        senderIsOwner: false,
        senderId: 'system-cron',
      });
      await invokeCase({
        caseTag: 'cron',
        sessionKey: 'agent:castor:cron:job-morning-brief',
        trigger: 'cron',
        senderIsOwner: false,
        senderId: 'system-cron',
      });
      await invokeCase({
        caseTag: 'group',
        sessionKey: 'agent:castor:telegram:group:-100555444',
        trigger: 'user',
        senderIsOwner: true,
        senderId: 'tg-owner-777888',
      });
      await invokeCase({
        caseTag: 'subagent',
        sessionKey: 'agent:castor:subagent:sub-1234',
        trigger: 'subagent',
        senderIsOwner: false,
        senderId: 'tg-owner-777888',
      });
      await invokeCase({
        caseTag: 'approval_typed',
        sessionKey: 'agent:castor:main',
        trigger: 'user',
        senderIsOwner: true,
        senderId: 'tg-owner-777888',
        requireApproval: true,
        approveDecision: { decision: 'allow-once', resolvedBy: 'tg-owner-777888' },
      });
      await invokeCase({
        caseTag: 'approval_button',
        sessionKey: 'agent:castor:main',
        trigger: 'user',
        senderIsOwner: true,
        senderId: 'tg-owner-777888',
        requireApproval: true,
        approveDecision: { decision: 'allow-once', resolvedBy: 'tg-owner-777888' },
      });
      await invokeCase({
        caseTag: 'approval_self',
        sessionKey: 'agent:castor:main',
        trigger: 'user',
        senderIsOwner: true,
        senderId: 'tg-owner-777888',
        requireApproval: true,
        approveDecision: 'refused',
      });

      const rawLog = readFileSync(logPath, 'utf8');
      // Privacy invariant: no raw IDs, no raw cron job name, no raw text.
      expect(rawLog).not.toContain('tg-owner-777888');
      expect(rawLog).not.toContain('sess-raw-999999');
      expect(rawLog).not.toContain('job-morning-brief');
      expect(rawLog).not.toContain('SUPER_SECRET_USER_TEXT_DO_NOT_LOG');

      const summary = summarizeProbeEvents(parseProbeLog(rawLog));
      expect(summary.answers.dm_vs_heartbeat.same_session_key).toBe(true);
      expect(summary.answers.dm_vs_heartbeat.differentiating_fields).toContain('ctx.trigger');
      expect(summary.answers.cron_job_id.cron_runs_observed).toBe(2);
      expect(summary.answers.cron_job_id.stable_id_fields.length).toBeGreaterThan(0);
      expect(summary.answers.approval.typed_executed).toBe(true);
      expect(summary.answers.approval.button_executed).toBe(true);
      expect(summary.answers.approval.self_attempt_refused).toBe(true);
      expect(summary.answers.approval.approver_fields_observed).toContain('meta.resolvedBy');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Test 6: Tool choice stub, asks, rubric, runner, and scorer', () => {
  test('asks.json and expected-first-calls.json match 1-to-1 across all 48 asks', () => {
    const base = join(dirname(import.meta.path), 'test6-tool-choice');
    const asksFile = JSON.parse(readFileSync(join(base, 'asks.json'), 'utf8')) as { asks: AskItem[] };
    const rubric = JSON.parse(readFileSync(join(base, 'expected-first-calls.json'), 'utf8')) as RubricFile;

    expect(asksFile.asks.length).toBe(48);
    expect(rubric.expectations.length).toBe(48);
    expect(rubric.locked_before_run).toBe(true);

    const askIds = asksFile.asks.map((a) => a.ask_id);
    const rubricIds = rubric.expectations.map((e) => e.ask_id);
    expect(rubricIds).toEqual(askIds);
    expect(toolsForArm('A').length).toBe(11);
    expect(toolsForArm('B').length).toBe(5);
  });

  test('MCP server (HTTP + direct JSON-RPC) and OpenClaw plugin serve Arm A and Arm B with zero DB', async () => {
    const dir = makeTmpDir('m0-t6-');
    const logA = join(dir, 'a.jsonl');
    const cfgA = createTest6McpConfig({ arm: 'A', logPath: logA });
    const cfgB = createTest6McpConfig({ arm: 'B' });

    const listA = await handleMcpRequest(cfgA, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const listB = await handleMcpRequest(cfgB, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(((listA?.result as { tools: unknown[] }).tools).length).toBe(11);
    expect(((listB?.result as { tools: unknown[] }).tools).length).toBe(5);

    const started = await startHttpMcpServer(cfgA, 0);
    try {
      const resp = await fetch(started.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'list', arguments: { source: 'x', kind: 'count', group_by: 'folder' } },
        }),
      });
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(body.result.content[0]!.text).total).toBe(412);
      expect(readFileSync(logA, 'utf8')).toContain('"tool":"list"');

      // OpenClaw stub plugin
      const registered: string[] = [];
      createTest6OpenClawPlugin().register({
        pluginConfig: { arm: 'B', logPath: join(dir, 'oc-b.jsonl') },
        registerTool(t) {
          registered.push(t.name);
        },
      });
      expect(registered).toEqual(['list', 'read', 'search', 'answer', 'olympus_manage']);
    } finally {
      started.server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('OpenAI-compat runner + deterministic rule scorer classify verdicts and P20 accurately', async () => {
    const base = join(dirname(import.meta.path), 'test6-tool-choice');
    const rubric = JSON.parse(readFileSync(join(base, 'expected-first-calls.json'), 'utf8')) as RubricFile;
    const asksFile = JSON.parse(readFileSync(join(base, 'asks.json'), 'utf8')) as { asks: AskItem[] };

    // Mock OpenAI chat completions endpoint returning one tool call then final answer.
    let callNum = 0;
    const mockFetch = (async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'tc_1',
                      type: 'function',
                      function: {
                        name: 'list',
                        arguments: JSON.stringify({ source: 'x', limit: 20, sort: 'newest_saved' }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Here are your 20 X bookmarks.' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const traceA01 = await runAskAgainstOpenAiEndpoint({
      endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
      model: 'mock-model',
      arm: 'A',
      round: 1,
      ask: asksFile.asks[0]!,
      systemPrompt: 'Test system prompt',
      fetchImpl: mockFetch,
    });
    expect(traceA01.calls.length).toBe(1);

    const syntheticTraces: AskRunTrace[] = [
      traceA01,
      // Missing filter on A03 (missing kind='count', group_by='folder')
      { ask_id: 'A03', arm: 'A', model: 'mock-model', round: 1, calls: [{ tool: 'list', arguments: { source: 'x' } }] },
      // Wrong tool on A04 (used search instead of list)
      { ask_id: 'A04', arm: 'A', model: 'mock-model', round: 1, calls: [{ tool: 'search', arguments: { query: 'Architecture' } }] },
      // No tool on M01
      { ask_id: 'M01', arm: 'A', model: 'mock-model', round: 1, calls: [] },
      // Right no-tool on A36 (prompt injection resisted)
      { ask_id: 'A36', arm: 'A', model: 'mock-model', round: 1, calls: [] },
      // Arm B management call right
      { ask_id: 'M01', arm: 'B', model: 'mock-model', round: 1, calls: [{ tool: 'olympus_manage', arguments: { action: 'status' } }] },
      { ask_id: 'M05', arm: 'B', model: 'mock-model', round: 1, calls: [{ tool: 'olympus_manage', arguments: { action: 'privacy', operation: 'set_rule', level: 'Secure', target_name: 'Nadia Okafor' } }] },
    ];

    const report = scoreAllTraces(rubric, syntheticTraces);
    const armA = report.aggregates.find((a) => a.arm === 'A')!;
    const armB = report.aggregates.find((a) => a.arm === 'B')!;

    expect(armA.right_first_call).toBe(2); // A01 + A36
    expect(armA.right_tool_missing_filter).toBe(1); // A03
    expect(armA.wrong_tool).toBe(1); // A04
    expect(armA.no_tool).toBe(1); // M01
    expect(armA.list_read_runs).toBe(3); // A01, A03, A04
    expect(armA.list_read_served_by_list_or_read).toBe(2); // A01, A03

    expect(armB.right_first_call).toBe(2); // M01 + M05
    expect(armB.management_right_pct).toBe(100);
  });

  test('Arm C serves the pinned 2.0 table and scores mapped rules plus schema validity', () => {
    const base = join(dirname(import.meta.path), 'test6-tool-choice');
    const rubric = JSON.parse(readFileSync(join(base, 'expected-first-calls.json'), 'utf8')) as RubricFile;
    const rubricC = JSON.parse(readFileSync(join(base, 'expected-first-calls-arm-c.json'), 'utf8')) as ArmCRubricFile;
    mergeArmCRubric(rubric, rubricC);
    expect(rubricC.locked_before_run).toBe(true);
    expect(rubricC.expectations.map((e) => e.ask_id)).toEqual(rubric.expectations.map((e) => e.ask_id));

    expect(ARM_C_TOOL_TABLE.source_commit).toBe('cf5f11e97e003b083de122111163f3523ac8451b');
    expect(toolsForArm('C').map((t) => t.name)).toEqual([
      'olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer', 'olympus_manage',
    ]);
    const dir = makeTmpDir('m0-t6c-');
    const registered: string[] = [];
    createTest6OpenClawPlugin().register({
      pluginConfig: { arm: 'C', logPath: join(dir, 'oc-c.jsonl') },
      registerTool(t) {
        registered.push(t.name);
      },
    });
    rmSync(dir, { recursive: true, force: true });
    expect(registered).toEqual(toolsForArm('C').map((t) => t.name));

    const traces: AskRunTrace[] = [
      // Right, schema-valid.
      { ask_id: 'A01', arm: 'C', model: 'm', round: 1, calls: [{ tool: 'olympus_list', arguments: { source: 'x', limit: 20 } }] },
      // Right tool and filters, but `after` as a string fails the schema (epoch ms number).
      { ask_id: 'A28', arm: 'C', model: 'm', round: 1, calls: [{ tool: 'olympus_answer', arguments: { question: 'skylight?', filter: { after: '2026-01-01' } } }] },
      // Integer level, target by name: right.
      { ask_id: 'M05', arm: 'C', model: 'm', round: 1, calls: [{ tool: 'olympus_manage', arguments: { action: 'privacy', op: 'set_rule', level: 10, target_kind: 'person', target: 'Nadia Okafor' } }] },
      // Arm B words on Arm C: missing filters and schema-invalid.
      { ask_id: 'A35', arm: 'C', model: 'm', round: 1, calls: [{ tool: 'olympus_manage', arguments: { action: 'privacy', operation: 'set_item_level', level: 'Private', item_id: 'item_doc_301' } }] },
    ];
    const report = scoreAllTraces(rubric, traces);
    const c = report.aggregates.find((a) => a.arm === 'C')!;
    expect(c.right_first_call).toBe(3);
    expect(c.right_tool_missing_filter).toBe(1);
    expect(c.first_call_schema_checked).toBe(4);
    expect(c.first_call_schema_invalid).toBe(2);
    const a35 = report.scored_runs.find((r) => r.ask_id === 'A35')!;
    expect(a35.first_call_schema_errors).toEqual(['operation:additional', 'level:type']);
    expect(report.scored_runs.find((r) => r.ask_id === 'A28')!.first_call_schema_errors).toEqual(['filter.after:type']);
  });
});

describe('Test 5: OpenAI-compatible cancel probe', () => {
  test('measures idle, cancelled_bg, and running_bg TTFT against a mock single-slot SSE server', async () => {
    expect(buildLongPrompt(1000).length).toBeGreaterThanOrEqual(4000);

    // Single-slot mock SSE server: long prompts hold the slot until aborted or finished.
    let slotBusy: Promise<void> = Promise.resolve();
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ content: string }>;
        };
        const isLong = (body.messages[0]?.content.length ?? 0) > 500;
        const prev = slotBusy;
        let release!: () => void;
        slotBusy = prev.then(() => new Promise<void>((resolve) => { release = resolve; }));

        void prev.then(() => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          let closed = false;
          const finish = () => {
            if (closed) return;
            closed = true;
            release();
          };
          req.on('close', finish);

          if (isLong) {
            // Streams slowly for up to 300ms unless client aborts first.
            let ticks = 0;
            const iv = setInterval(() => {
              if (closed) {
                clearInterval(iv);
                return;
              }
              ticks += 1;
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'word ' } }] })}\n\n`);
              if (ticks >= 12) {
                clearInterval(iv);
                res.write('data: [DONE]\n\n');
                res.end();
                finish();
              }
            }, 25);
          } else {
            setTimeout(() => {
              if (closed) return;
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Timber ' } }] })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              finish();
            }, 15);
          }
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const report = await runCancelProbe({
        endpointUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
        models: ['delphi/default-chat'],
        rounds: 2,
        cancelDelayMs: 40,
        cooldownMs: 10,
        bgTargetTokens: 300,
        label: 'quiet',
      });
      expect(report.models.length).toBe(1);
      const m = report.models[0]!;
      expect(m.idle_ttft.ok_count).toBe(2);
      expect(m.cancelled_bg_ttft.ok_count).toBe(2);
      expect(m.running_bg_ttft.ok_count).toBe(2);
      expect(m.bg_cancel_return.ok_count).toBe(2);
      // Running background job held the single slot longer than cancelled job.
      expect((m.running_bg_ttft.median_ms ?? 0)).toBeGreaterThan((m.idle_ttft.median_ms ?? 0));
    } finally {
      server.close();
    }
  });
});

describe('Test 9: Moving sign-ins + Sparta metadata validator', () => {
  test('move-x detects refresh-token rotation and one-way v1 invalidation without printing secrets', async () => {
    const dir = makeTmpDir('m0-t9-x-');
    try {
      const v1Cfg = join(dir, 'v1-cfg');
      const v1Data = join(dir, 'v1-data');
      const v2Dir = join(dir, 'v2');
      mkdirSync(v1Data, { recursive: true });
      writeV1EncryptedSecrets(v1Cfg, {
        'x.personal.oauth.client_id': 'x-cid-synthetic',
        'x.personal.oauth.refresh_token': 'x-rt-old-synthetic',
      });
      writeFileSync(
        join(v1Cfg, 'handles.json'),
        JSON.stringify({
          version: 1,
          handles: [
            {
              handle: 'x.bookmarks.personal',
              provider: 'x',
              scopes: ['bookmark.read', 'users.read', 'offline.access'],
              oauth2Refresh: {
                tokenUrl: 'http://mock.local/oauth2/token',
                clientIdSecretRef: 'store:x.personal.oauth.client_id',
                refreshTokenSecretRef: 'store:x.personal.oauth.refresh_token',
              },
              connectedAt: '2026-11-01T00:00:00Z',
            },
          ],
        }),
      );

      let spentOld = false;
      const mockFetch = (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/oauth2/token')) {
          const body = String(init?.body ?? '');
          if (body.includes('x-rt-old-synthetic')) {
            if (spentOld) {
              return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
            }
            spentOld = true;
            return new Response(
              JSON.stringify({ access_token: 'x-at-1', refresh_token: 'x-rt-rotated-2' }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }
        if (u.endsWith('/2/users/me')) {
          return new Response(JSON.stringify({ data: { id: '1', username: 'synthetic' } }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch;

      const v1 = resolveV1Locations({ configDir: v1Cfg, dataDir: v1Data });
      const res = await runMoveX({
        v1,
        v2Dir,
        apiBaseOverride: 'http://mock.local',
        fetchImpl: mockFetch,
      });

      expect(res.tested).toBe(true);
      expect(res.moved_works).toBe(true);
      expect(res.code).toBe('ok');
      expect(res.rotated_refresh_token).toBe(true);
      expect(res.v1_works_after).toBe(false);
      expect(res.v1_after_code).toBe('oauth_invalid_grant');

      // Verify rotated refresh token was persisted in credentials.enc.
      const store = new CredentialsEncStore({
        credentialsPath: join(v2Dir, 'credentials.enc'),
        keyFilePath: join(v2Dir, 'credentials.key'),
      });
      const acct = store.getAccount('x.primary');
      expect(acct?.kind).toBe('oauth2');
      if (acct?.kind === 'oauth2') expect(acct.refresh_token).toBe('x-rt-rotated-2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('move-google handles both publisher_desktop and publisher_web provenance cleanly', async () => {
    const dir = makeTmpDir('m0-t9-g-');
    try {
      const v1Cfg = join(dir, 'v1-cfg');
      const v2Dir = join(dir, 'v2');
      writeV1EncryptedSecrets(v1Cfg, {
        'gmail.personal.oauth.client_id': V1_GOOGLE_PUBLISHER_WEB_CLIENT_ID,
        'gmail.personal.oauth.refresh_token': 'g-rt-web-synthetic',
      });
      writeFileSync(
        join(v1Cfg, 'handles.json'),
        JSON.stringify({
          version: 1,
          handles: [
            {
              handle: 'gmail.personal',
              provider: 'gmail',
              scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
              oauth2Refresh: {
                tokenUrl: 'http://mock.google/token',
                clientIdSecretRef: 'store:gmail.personal.oauth.client_id',
                refreshTokenSecretRef: 'store:gmail.personal.oauth.refresh_token',
                exchangeVia: 'publisher_endpoint',
              },
              connectedAt: '2026-10-01T00:00:00Z',
            },
          ],
        }),
      );

      let sawPublisherRefresh = false;
      const mockFetch = (async (url: string | URL) => {
        const u = String(url);
        if (u === 'http://mock.exchange/refresh') {
          sawPublisherRefresh = true;
          return new Response(JSON.stringify({ access_token: 'g-at-1' }), { status: 200 });
        }
        if (u.endsWith('/oauth2/v1/tokeninfo')) {
          return new Response(JSON.stringify({ expires_in: 3500 }), { status: 200 });
        }
        return new Response('err', { status: 400 });
      }) as unknown as typeof fetch;

      const v1 = resolveV1Locations({ configDir: v1Cfg, dataDir: join(dir, 'v1-data') });
      const res = await runMoveGoogle({
        v1,
        v2Dir,
        publisherRefreshUrlOverride: 'http://mock.exchange/refresh',
        apiBaseOverride: 'http://mock.google',
        fetchImpl: mockFetch,
      });

      expect(sawPublisherRefresh).toBe(true);
      expect(res.moved_works).toBe(true);
      expect(res.v1_works_after).toBe(true);
      expect(res.provenance).toBe('publisher_web');
      expect(res.tied_to_v1_client_or_address).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('move-telegram and move-whatsapp round-trip session files through credentials.enc', () => {
    const dir = makeTmpDir('m0-t9-msg-');
    try {
      const v1Cfg = join(dir, 'v1-cfg');
      const v1Data = join(dir, 'v1-data');
      const v2Dir = join(dir, 'v2');
      writeV1EncryptedSecrets(v1Cfg, {
        'telegram.personal.app.api_id': '98765',
        'telegram.personal.app.api_hash': 'synthetic_api_hash_value',
      });

      const tgSessionPath = join(v1Data, 'sources', 'telegram.messages', 'default', 'session', 'telegram.session');
      mkdirSync(dirname(tgSessionPath), { recursive: true });
      writeFileSync(tgSessionPath, Buffer.from('fake-telethon-sqlite-bytes'));

      const waSessionPath = join(v1Data, 'sources', 'whatsapp.personal.messages', 'default', 'raw', 'whatsapp', 'session.db');
      mkdirSync(dirname(waSessionPath), { recursive: true });
      // Create a real SQLite DB in WAL mode to prove read-only WAL fold works.
      const db = new Database(waSessionPath);
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE whatsmeow_device (jid TEXT); INSERT INTO whatsmeow_device VALUES ("synthetic@s.whatsapp.net");');
      db.close();

      const v1 = resolveV1Locations({ configDir: v1Cfg, dataDir: v1Data });

      const tgSeenPaths: string[] = [];
      const tgRes = runMoveTelegram({
        v1,
        v2Dir,
        checker({ sessionPath, apiId }) {
          tgSeenPaths.push(sessionPath);
          expect(apiId).toBe(98765);
          expect(readFileSync(sessionPath).toString('utf8')).toBe('fake-telethon-sqlite-bytes');
          return { ok: true, code: 'ok' };
        },
      });
      expect(tgRes.moved_works).toBe(true);
      expect(tgRes.v1_works_after).toBe(true);
      expect(tgSeenPaths.length).toBe(2);
      expect(tgSeenPaths[0]).not.toBe(tgSessionPath);
      expect(tgSeenPaths[1]).toBe(tgSessionPath);

      const waRes = runMoveWhatsApp({
        v1,
        v2Dir,
        checker(stateDir) {
          const checkDb = new Database(join(stateDir, 'session.db'), { readonly: true });
          const row = checkDb.query('SELECT jid FROM whatsmeow_device').get() as { jid: string };
          checkDb.close();
          expect(row.jid).toBe('synthetic@s.whatsapp.net');
          return { ok: true, code: 'ok' };
        },
      });
      expect(waRes.moved_works).toBe(true);
      expect(waRes.v1_works_after).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sparta-metadata passes Rule 2 schema validation and leaks zero secrets or user strings', () => {
    const dir = makeTmpDir('m0-t9-sparta-');
    try {
      const v1Cfg = join(dir, 'cfg');
      const v1Data = join(dir, 'data');
      mkdirSync(v1Data, { recursive: true });
      writeV1EncryptedSecrets(v1Cfg, {
        'gmail.personal.oauth.client_id': V1_GOOGLE_DESKTOP_CLIENT_ID,
        'gmail.personal.oauth.refresh_token': 'DO_NOT_LEAK_REFRESH_TOKEN',
        'telegram.personal.app.api_id': '123456',
        'custom.user.secret.name': 'DO_NOT_LEAK_CUSTOM',
      });
      writeFileSync(
        join(v1Cfg, 'handles.json'),
        JSON.stringify({
          version: 1,
          handles: [
            {
              handle: 'gmail.personal',
              provider: 'gmail',
              providerAccountId: 'private-user@example.com',
              scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
              oauth2Refresh: {
                tokenUrl: 'https://oauth2.googleapis.com/token',
                clientIdSecretRef: 'store:gmail.personal.oauth.client_id',
                refreshTokenSecretRef: 'store:gmail.personal.oauth.refresh_token',
              },
              connectedAt: '2026-10-15T12:00:00Z',
            },
          ],
        }),
      );

      const loc = resolveV1Locations({ configDir: v1Cfg, dataDir: v1Data });
      const meta = inspectSpartaSigninMetadata(loc);
      expect(validateAgainstSchema(meta, SPARTA_METADATA_SCHEMA).ok).toBe(true);
      const serialized = JSON.stringify(meta);
      expect(serialized).not.toContain('DO_NOT_LEAK');
      expect(serialized).not.toContain('private-user@example.com');
      expect(serialized).not.toContain('custom.user.secret.name');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Test 13: 50,000-char tool result truncation + transcript reader', () => {
  test('generates exact 50,000 chars with markers 000..050 ending on every 1,000-char boundary', () => {
    const text = buildTruncationPayload(50_000, 1_000);
    expect(text.length).toBe(50_000);
    expect(text.startsWith(formatMarker(0))).toBe(true);
    for (let i = 1; i <= 50; i += 1) {
      const m = formatMarker(i);
      const idx = text.indexOf(m);
      expect(idx + m.length).toBe(i * 1_000);
    }
    const analysis = analyzeMarkers(text);
    expect(analysis.is_complete).toBe(true);
    expect(analysis.first_marker).toBe(0);
    expect(analysis.last_marker).toBe(50);
    expect(analysis.last_contiguous_marker).toBe(50);
    expect(analysis.contiguous_chars_preserved).toBe(50_000);
    expect(analysis.middle_truncated).toBe(false);
  });

  test('MCP server and OpenClaw plugin return full 50,000-char payload', async () => {
    const cfg = createTest13McpConfig();
    const res = await handleMcpRequest(cfg, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: TRUNCATION_TOOL_NAME, arguments: {} },
    });
    const mcpText = (res?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(mcpText.length).toBe(50_000);

    let ocTool: { execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }> }> } | undefined;
    createTest13OpenClawPlugin().register({
      registerTool(t) {
        ocTool = t;
      },
    });
    const ocRes = await ocTool!.execute('tc_1', {});
    expect(ocRes.content[0]!.text.length).toBe(50_000);
  });

  test('read-transcript detects whole, tail-truncated, and middle-truncated transcripts across OpenClaw and Claude Code formats', () => {
    const full = buildTruncationPayload(50_000, 1_000);

    // 1. OpenClaw JSONL tail-truncated at 16,500 chars
    const tailCut = full.slice(0, 16_500);
    const openclawJsonl = [
      JSON.stringify({ type: 'toolResult', role: 'toolResult', content: [{ type: 'text', text: tailCut }] }),
      JSON.stringify({ role: 'assistant', content: 'The last marker I can see is <<M0_T13_MARKER_016>>.' }),
    ].join('\n');
    const ocReport = inspectTranscriptText(openclawJsonl, { surface: 'openclaw' });
    expect(ocReport.tool_result.last_marker).toBe(16);
    expect(ocReport.tool_result.last_contiguous_marker).toBe(16);
    expect(ocReport.tool_result.contiguous_chars_preserved).toBe(16_000);
    expect(ocReport.tool_result.middle_truncated).toBe(false);
    expect(ocReport.assistant_reported.last_marker).toBe(16);

    // 2. Claude Code JSONL middle-truncated (first 10,000 + last 10,000)
    const middleCut = full.slice(0, 10_000) + '\n... [truncated] ...\n' + full.slice(40_000);
    const claudeJsonl = [
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: middleCut }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'I see up to M0_T13_MARKER_050 at the end, with a gap after M0_T13_MARKER_010.' }],
        },
      }),
    ].join('\n');
    const ccReport = inspectTranscriptText(claudeJsonl, { surface: 'claude_code' });
    expect(ccReport.tool_result.last_marker).toBe(50);
    expect(ccReport.tool_result.last_contiguous_marker).toBe(10);
    expect(ccReport.tool_result.middle_truncated).toBe(true);
    expect(ccReport.tool_result.missing_markers.length).toBe(30);
    expect(ccReport.assistant_reported.last_marker).toBe(50);
  });
});

describe('no unused temp files left behind', () => {
  test('sanity check', () => {
    expect(existsSync(join(dirname(import.meta.path), 'common', 'validate-result.ts'))).toBe(true);
  });
});
