import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { inspect } from 'node:util';
import { DEFAULT_LIMITS, type DirectSendHandoff } from '@olympus/memory-core';
import { expect, test } from '../../../../testkit.ts';
import {
  type ApiErrorCode,
  type ApprovalCheckResponse,
  type ApprovalRecord,
  type DecideApprovalResponse,
  ENGINE_V1_ROUTES,
} from '../../src/engine/api-types.ts';
import openClawPlugin, { createOpenClawPlugin } from '../../src/surfaces/openclaw/index.ts';
import { startFakeEngine } from './fake-engine.ts';
import { createCodexRuntimeHost, OWNER_DM_CTX, OWNER_DM_HOOK } from './openclaw-test-host.ts';

const canary = 'FROZEN_REFUSAL_CANARY';
// The engine wire contract names the codes; these are their HTTP status mappings.
const statusByCode = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  unlock_required: 403,
  fresh_touch_required: 403,
  approval_required: 403,
  spending_cap_reached: 403,
  not_found: 404,
  rate_limited: 429,
  internal_error: 500,
  engine_unavailable: 503,
} satisfies Record<ApiErrorCode, number>;

const refusals = [
  ...Object.entries(statusByCode).map(([code, status]) => ({ name: code, code, status })),
  ...[...new Set(Object.values(statusByCode))].map((status) => ({
    name: `unknown code at HTTP ${status}`,
    code: canary,
    status,
  })),
  { name: 'non-JSON body', code: null, status: 403 },
  { name: 'cut connection', code: null, status: 503 },
];

function sendRefusal(response: ServerResponse, { name, code, status }: (typeof refusals)[number]) {
  response.statusCode = status;
  if (name === 'cut connection') {
    response.setHeader('content-type', 'application/json');
    response.write(`{"error":{"message":"${canary}`, () => response.destroy());
  } else if (code === null) {
    response.end(canary);
  } else {
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        ok: false,
        error: { code, message: canary, detail: { extra: canary } },
        extra: canary,
      }),
    );
  }
}

test('must-hold: engine refusals map to a closed list of kinds', async () => {
  const part = 'Synthetic delivery text.';
  const handoff: DirectSendHandoff = {
    delivery_id: 'fixture-delivery',
    owner_target: 'chatapp:fixture-owner',
    mode: 'inline_parts',
    parts: [{ index: 1, total: 1, text: part }],
  };
  const ackPath = ENGINE_V1_ROUTES.deliveryAck.replace(':delivery_id', handoff.delivery_id);
  const input = { item_ids: ['fixture-item'] };
  const leaks: Record<string, string[]> = {};
  const rejected: string[] = [];
  const logLevels = ['trace', 'debug', 'log', 'info', 'warn', 'error'] as const;
  const savedConsole = logLevels.map((level) => [level, console[level]] as const);

  for (const refusal of refusals) {
    const { name } = refusal;
    const logs: unknown[][] = [];
    const capture = (...args: unknown[]) => {
      logs.push(args);
    };
    const refusalPaths: string[] = [];
    const engine = await startFakeEngine({
      directSendHandoff: handoff,
      reply(request, response) {
        const { path, body } = request;
        const read = body as { input?: { send_to_owner?: boolean } } | undefined;
        if (
          path !== ENGINE_V1_ROUTES.approvalCheck &&
          path !== ackPath &&
          !(path === ENGINE_V1_ROUTES.verbRead && !read?.input?.send_to_owner)
        ) {
          return false;
        }
        refusalPaths.push(path);
        sendRefusal(response, refusal);
        return true;
      },
    });
    try {
      for (const level of logLevels) {
        console[level] = capture;
      }
      const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
      const logger = Object.fromEntries(logLevels.map((level) => [level, capture]));
      const api = { ...host.api, logger };
      createOpenClawPlugin({
        async sendDurableMessageBatch() {
          return {
            status: 'sent',
            receipt: { platformMessageIds: [], parts: [], sentAt: Date.now() },
            results: [],
            payloadOutcomes: [{ index: 0, status: 'sent', results: [] }],
          };
        },
      }).register(api);
      await host.startServices();
      const [hook, read, delivery] = await Promise.allSettled([
        host.runBeforeToolCall('olympus_read', input, OWNER_DM_HOOK, 'refusal-hook'),
        host.executeTool('olympus_read', input, OWNER_DM_CTX, 'refusal-read'),
        host.executeTool(
          'olympus_read',
          { ...input, send_to_owner: true },
          OWNER_DM_CTX,
          'refusal-ack',
        ),
      ]);
      expect(refusalPaths.sort()).toEqual(
        [ENGINE_V1_ROUTES.approvalCheck, ENGINE_V1_ROUTES.verbRead, ackPath].sort(),
      );
      const acknowledgement = engine.requests.find((row) => row.path === ackPath)?.body;
      expect(acknowledgement).toBeDefined();
      if (hook.status === 'fulfilled') {
        expect(hook.value?.requireApproval).toBeUndefined();
      }
      for (const [where, outcome] of Object.entries({ hook, read, delivery })) {
        if (outcome.status === 'rejected') {
          rejected.push(`${name} via ${where}`);
        }
      }
      if (read.status === 'fulfilled') {
        expect(read.value.isError).toBe(true);
        expect(read.value.content.some(({ text }) => text.trim().length > 0)).toBe(true);
      }
      if (delivery.status === 'fulfilled') {
        expect(delivery.value.content.some(({ text }) => text.trim().length > 0)).toBe(true);
        expect(JSON.stringify(delivery.value)).not.toContain(part);
      }
      for (const [where, value] of Object.entries({
        hook,
        read,
        delivery,
        acknowledgement,
        logs,
      })) {
        if (
          inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null }).includes(
            canary,
          )
        ) {
          (leaks[name] ??= []).push(where);
        }
      }
    } finally {
      for (const [level, method] of savedConsole) {
        console[level] = method;
      }
      await engine.close();
    }
  }

  expect({ leaks, rejected }).toEqual({ leaks: {}, rejected: [] });
});

test('must-hold: silent only when the engine confirms the approval decision', async () => {
  const tool = 'olympus_read';
  const input = { item_ids: ['fixture-item'] };
  const noticeMismatches: string[] = [];
  const cardDescriptions = new Set<string>();

  for (const decision of ['deny', 'allow-once'] as const) {
    const confirmedStatus = decision === 'deny' ? 'denied' : 'approved';
    const oppositeStatus = decision === 'deny' ? 'approved' : 'denied';
    const outcomes = [
      { name: 'confirmed', confirmed: true },
      { name: 'pending', fields: { status: 'pending' } },
      { name: 'expired', fields: { status: 'expired' } },
      { name: 'opposite state', fields: { status: oppositeStatus } },
      { name: 'unknown status', fields: { status: canary } },
      { name: 'no status', fields: { status: undefined } },
      { name: 'another approval', fields: { approval_id: canary, status: confirmedStatus } },
      { name: 'body is not a record', body: canary },
      { name: 'approval is not a record', body: { approval: canary } },
      ...refusals.map((refusal) => ({ name: refusal.name, refusal })),
    ];

    for (const outcome of outcomes) {
      const confirmed = 'confirmed' in outcome && outcome.confirmed === true;
      let pending: ApprovalRecord;
      let decidePath: string | undefined;
      const engine = await startFakeEngine({
        askMeFirst: true,
        reply({ path }, response) {
          if (path !== decidePath || confirmed) {
            return false;
          }
          if ('refusal' in outcome) {
            sendRefusal(response, outcome.refusal);
            return true;
          }
          const body =
            'body' in outcome
              ? outcome.body
              : { approval: { ...pending, summary: canary, ...outcome.fields } };
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(body));
          return true;
        },
      });
      try {
        const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
        openClawPlugin.register(host.api);
        await host.startServices();
        const hook = await host.runBeforeToolCall(tool, input, OWNER_DM_HOOK, 'card-call');
        const card = hook?.requireApproval;
        if (!card?.onResolution) {
          throw new Error('Expected an engine-backed approval card');
        }
        cardDescriptions.add(card.description);
        expect(engine.approvals.size).toBe(1);
        pending = [...engine.approvals.values()][0]!;
        expect(pending.status).toBe('pending');
        decidePath = ENGINE_V1_ROUTES.approvalDecide.replace(':approval_id', pending.approval_id);
        if (confirmed) {
          engine.seedApproval({ ...pending, summary: canary });
        }

        await card.onResolution(decision);
        const nextRead = await host.executeTool(tool, input, OWNER_DM_CTX, 'next-call');

        expect(
          engine.requests.filter(({ path }) => path === decidePath).map(({ body }) => body),
        ).toEqual([{ decision: decision === 'deny' ? 'deny' : 'approve', channel: 'openclaw' }]);
        expect(
          engine.requests.filter(({ path }) => path === ENGINE_V1_ROUTES.verbRead),
        ).toHaveLength(1);
        if (confirmed) {
          expect(engine.approvals.get(pending.approval_id)?.status).toBe(confirmedStatus);
        } else {
          expect(engine.approvals.get(pending.approval_id)).toEqual(pending);
        }
        expect(JSON.stringify(nextRead)).not.toContain(canary);
        const message = nextRead.content.map(({ text }) => text).join(' ');
        const decisionFailed =
          /(?:could not|couldn't|unable to) record|(?:was|has) not been recorded|was not recorded/i;
        const stillWaiting = /still (?:waiting|pending)|remains pending|still under Needs you/i;
        if (confirmed && decisionFailed.test(message)) {
          noticeMismatches.push(`${decision}: unexpected notice for ${outcome.name}`);
        }
        if (!confirmed && (!decisionFailed.test(message) || !stillWaiting.test(message))) {
          noticeMismatches.push(`${decision}: missing notice for ${outcome.name}`);
        }
      } finally {
        await engine.close();
      }
    }
  }

  for (const description of cardDescriptions) {
    expect(description).not.toMatch(/deny to record a denial at once/i);
  }
  expect(noticeMismatches).toEqual([]);
});

test('must-hold: only a complete approval decision record confirms the decision', async () => {
  const tool = 'olympus_read';
  const input = { item_ids: ['fixture-item'] };
  const time = Date.now();
  const approvalId = 'fixture-approval';
  const decidePath = ENGINE_V1_ROUTES.approvalDecide.replace(':approval_id', approvalId);
  const approvalCheck = {
    approval_required: {
      approval_id: approvalId,
      approval_url: 'http://127.0.0.1/approve/fixture-approval',
      expires_at: time + DEFAULT_LIMITS.APPROVAL_EXPIRY_MS,
      summary: 'Synthetic approval requested',
    },
  } satisfies ApprovalCheckResponse;

  let decisionReply: unknown;
  const engine = await startFakeEngine({
    reply({ path }, response) {
      // Supply the card at the wire so this check does not depend on host-fact mapping.
      if (path !== ENGINE_V1_ROUTES.approvalCheck && path !== decidePath) {
        return false;
      }
      response.setHeader('content-type', 'application/json');
      const body = path === decidePath ? decisionReply : approvalCheck;
      response.end(JSON.stringify(body));
      return true;
    },
  });
  const mismatches: string[] = [];
  try {
    const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
    openClawPlugin.register(host.api);
    await host.startServices();
    for (const decision of ['allow-once', 'deny'] as const) {
      const confirmed = {
        approval: {
          approval_id: approvalId,
          kind: 'send_secure',
          status: decision === 'allow-once' ? 'approved' : 'denied',
          request_hash: 'fixture-request-hash',
          caller_label: 'fixture-caller',
          summary: canary,
          metadata: { arbitrary: canary },
          created_at: time,
          expires_at: time + DEFAULT_LIMITS.APPROVAL_EXPIRY_MS,
          decided_at: time,
          decided_by: 'openclaw',
        },
      } satisfies DecideApprovalResponse;
      const wrongTypes = {
        approval_id: 1,
        kind: 1,
        status: 1,
        request_hash: 1,
        caller_label: 1,
        summary: 1,
        metadata: [],
        created_at: canary,
        expires_at: canary,
        decided_at: canary,
      } satisfies Record<keyof Required<Omit<ApprovalRecord, 'decided_by'>>, unknown>;
      const { decided_by: _optional, ...withoutChannel } = confirmed.approval;
      const cases = [
        { name: 'full record', body: confirmed, notice: false },
        { name: 'optional channel omitted', body: { approval: withoutChannel }, notice: false },
        ...Object.entries(wrongTypes).flatMap(([field, wrong]) => [
          {
            name: `missing ${field}`,
            body: { approval: { ...confirmed.approval, [field]: undefined } },
            notice: true,
          },
          {
            name: `wrong type for ${field}`,
            body: { approval: { ...confirmed.approval, [field]: wrong } },
            notice: true,
          },
        ]),
        ...(['kind', 'status', 'decided_by'] as const).map((field) => ({
          name: `unknown ${field}`,
          body: { approval: { ...confirmed.approval, [field]: canary } },
          notice: true,
        })),
        {
          name: 'wrong type for decided_by',
          body: { approval: { ...confirmed.approval, decided_by: 1 } },
          notice: true,
        },
        {
          name: 'null metadata',
          body: { approval: { ...confirmed.approval, metadata: null } },
          notice: true,
        },
        {
          name: 'null decision time',
          body: { approval: { ...confirmed.approval, decided_at: null } },
          notice: true,
        },
      ];
      for (const { name, body, notice } of cases) {
        decisionReply = body;
        const id = `${decision}: ${name}`;
        const hook = await host.runBeforeToolCall(tool, input, OWNER_DM_HOOK, id);
        const resolve = hook?.requireApproval?.onResolution;
        if (!resolve) {
          throw new Error('Expected the card returned by the fake engine');
        }
        await resolve(decision);
        expect(engine.requests.at(-1)?.path).toBe(decidePath);
        const read = await host.executeTool(tool, input, OWNER_DM_CTX, 'next-read');
        expect(engine.requests.at(-1)?.path).toBe(ENGINE_V1_ROUTES.verbRead);
        expect(JSON.stringify(read)).not.toContain(canary);
        const message = read.content.map(({ text }) => text).join(' ');
        const failed = /(?:could not|couldn't|unable to) record|not (?:been )?recorded/i.test(
          message,
        );
        const waiting = /still (?:waiting|pending)|remains pending|still under Needs you/i.test(
          message,
        );
        if (failed !== notice || waiting !== notice) {
          mismatches.push(id);
        }
      }
    }
  } finally {
    await engine.close();
  }
  expect(mismatches).toEqual([]);
});

test('must-hold: register refuses port 28090', async () => {
  const reservedPort = 28090;
  const engine = await startFakeEngine({ port: reservedPort });
  try {
    const host = createCodexRuntimeHost({
      pluginConfig: { port: reservedPort, bearerToken: 'synthetic-engine-token' },
    });
    expect(() => openClawPlugin.register(host.api)).toThrow(/\bport\b/i);
    await host.startServices();
    expect(engine.requests).toEqual([]);
  } finally {
    await engine.close();
  }
});

test('must-hold: OpenClaw SDK is an optional peer', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  expect({
    declared:
      typeof manifest.peerDependencies?.openclaw === 'string' &&
      manifest.peerDependencies.openclaw.trim().length > 0,
    optional: manifest.peerDependenciesMeta?.openclaw?.optional,
  }).toEqual({ declared: true, optional: true });
});
