import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS, type SurfaceKind } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  EngineApiError,
  type Gate,
  type GateCaller,
  type IngestHandler,
} from '../src/contracts.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type ApiErrorResponse,
  type HealthResponse,
  type StatusResponse,
  type ApprovalRecord,
} from '../src/engine/api-types.ts';
import { extractSessionCookie } from './engine-test-helpers.ts';
import {
  emptyStatus,
  endpoint,
  inFixture,
  json,
  refusingGate,
  turn,
} from './engine-wall-fixture.ts';

const source = 'synthetic-push';
const envelope = { source, account_id: 'fixture-account', part: 'fixture-part' };
const batch = { items: [] };
const approval = {
  approval_id: 'fixture-approval',
  kind: 'send_secure',
  status: 'pending',
  request_hash: 'fixture-hash',
  caller_label: 'fixture',
  summary: 'Gate marker',
  metadata: {},
  created_at: 0,
  expires_at: DEFAULT_LIMITS.APPROVAL_EXPIRY_MS,
  decided_at: null,
} satisfies ApprovalRecord;

const status = {
  engine_version: 'fixture',
  uptime_ms: 0,
  summary_line: 'Gate status marker',
  sources: [],
  needs_you: [],
  in_progress: {
    extracting: 0,
    judging: 0,
    embedding: 0,
    downloading_models: 0,
    estimated_remaining_ms: null,
  },
  spending: [],
  models: [],
  limits: [],
} satisfies StatusResponse;

const ownerRows = {
  verbList: [
    { input: { kind: 'count' }, turn },
    'list',
    {
      status: 'done',
      kind: 'count',
      total_matching: 1,
      next_cursor: null,
    },
  ],
  verbRead: [
    { input: { item_ids: ['fixture'] }, turn },
    'read',
    {
      status: 'done',
      items: [],
      omitted_secure_count: 1,
    },
  ],
  verbSearch: [
    { input: { query: 'fixture' }, turn },
    'search',
    {
      status: 'running',
      call_id: 'gate-marker',
    },
  ],
  verbAnswer: [
    { input: { question: 'fixture' }, turn },
    'answer',
    {
      status: 'running',
      call_id: 'gate-marker',
    },
  ],
  manage: [
    { operation: { action: 'setup', op: 'open_dashboard_link' }, turn },
    'manage',
    {
      status: 'done',
      action: 'setup',
      summary: 'Gate marker',
    },
  ],
  status: [undefined, 'manage', status],
  approvals: [undefined, 'listApprovals', { approvals: [approval] }],
  approvalById: [undefined, 'getApproval', { approval }],
  approvalDecide: [{ decision: 'deny', channel: 'openclaw' }, 'decideApproval', { approval }],
  deliveryAck: [{ status: 'sent' }, 'acknowledgeDelivery', { acknowledged: true }],
} as const;

const otherRows = {
  ingest: [{ ...envelope, batch }, 'ingest'],
  health: [undefined, 'health'],
  unlockStatus: [undefined, 'dashboard_or_cli'],
  unlockChallenge: [{ purpose: 'register', origin: 'http://localhost' }, 'dashboard'],
  unlockVerifyPasskey: [{ challenge_id: 'fixture', response_json: '{}' }, 'dashboard'],
  unlockVerifyPhrase: [{ purpose: 'setup', phrase: 'synthetic phrase for testing' }, 'dashboard'],
  unlockRedeemLink: [{ token: 'fixture' }, 'dashboard'],
  unlockRevoke: [{}, 'dashboard'],
} as const;

function path(name: keyof typeof routes) {
  return routes[name]
    .replace(':approval_id', approval.approval_id)
    .replace(':delivery_id', 'fixture-delivery');
}

async function errorCode(response: Response) {
  const body = await json<ApiErrorResponse>(response);
  return body.error?.code;
}

test('must-hold: every frozen route resolves and unknown routes are not_found', async () => {
  await withTempDir('engine-route-rows-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const known = { ...ownerRows, ...otherRows };
        // Post-Amendment 11 routes are covered in their own suites and the full route grid.
        const postA11 = new Set([
          'approvalCheck',
          'limits',
          'signInOpen',
          'signInCallback',
          'signInSecret',
        ]);
        const amendment11Routes = Object.keys(routes).filter((name) => !postA11.has(name));
        expect(Object.keys(known).sort()).toEqual(amendment11Routes.sort());
        const dashboard = await engine.tokens.issue({
          surface: 'dashboard',
          label: 'fixture dashboard',
          approval_channels: ['openclaw'],
        });
        const push = await engine.tokens.issue({
          surface: 'cli',
          label: 'push',
          grant: { kind: 'ingest', source },
        });
        const missing: string[] = [];
        for (const [name, [body]] of Object.entries(known)) {
          const bearer = name === 'ingest' ? push.token : dashboard.token;
          const response = await endpoint(
            engine.url,
            path(name as keyof typeof routes),
            bearer,
            body,
          );
          if (response.status === 404) missing.push(name);
          await response.text();
        }
        expect(missing).toEqual([]);
        expect(await errorCode(await endpoint(engine.url, '/v1/unknown-fixture'))).toBe(
          'not_found',
        );
      },
      {
        createGate: () => ({
          ...refusingGate,
          async getApproval() {
            return approval;
          },
        }),
        dependencies: (deps) => ({
          ...deps,
          gate: {
            ...deps.gate,
            async getApproval() {
              return approval;
            },
          },
        }),
      },
    );
  });
});

test('must-hold: bearer token rules cover every route and surface', async () => {
  let gateCalls = 0;
  function reachedGate(): never {
    gateCalls += 1;
    throw new EngineApiError('rate_limited', 'Fixture reached gate');
  }
  const gate = {
    ...refusingGate,
    list: reachedGate,
    read: reachedGate,
    search: reachedGate,
    answer: reachedGate,
    manage: reachedGate,
    listApprovals: reachedGate,
    getApproval: reachedGate,
    decideApproval: reachedGate,
    acknowledgeDelivery: reachedGate,
  } satisfies Gate;
  await withTempDir('engine-token-grid-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const push = await engine.tokens.issue({
          surface: 'cli',
          label: 'push',
          grant: { kind: 'ingest', source },
        });
        const revoked = await engine.tokens.issue({ surface: 'cli', label: 'revoked' });
        await engine.tokens.revoke(revoked.record.id);
        const surfaces: SurfaceKind[] = ['cli', 'mcp', 'relay', 'openclaw', 'dashboard'];
        const tokens = await Promise.all(
          surfaces.map(async (surface) => ({
            kind: surface,
            token: (await engine.tokens.issue({ surface, label: surface })).token,
          })),
        );
        const secure = await engine.tokens.issue({
          surface: 'openclaw',
          label: 'secure agent',
          is_secure_model_agent: true,
        });
        const bearers = [
          { kind: 'absent', token: undefined },
          { kind: 'wrong', token: 'wrong-fixture' },
          { kind: 'revoked', token: revoked.token },
          { kind: 'push', token: push.token },
          { kind: 'secure-agent', token: secure.token },
          ...tokens,
        ];
        const routesToTry = {
          ...Object.fromEntries(
            Object.entries(ownerRows).map(([row, [body]]) => [
              row,
              [body, row === 'status' ? 'dashboard_status' : 'surface'],
            ]),
          ),
          ...otherRows,
        } as Record<keyof typeof routes, readonly [unknown, string]>;
        const mismatches: string[] = [];
        for (const [name, [body, rule]] of Object.entries(routesToTry)) {
          for (const { kind, token } of bearers) {
            const invalid = ['absent', 'wrong', 'revoked'].includes(kind);
            const allowed =
              rule === 'health' ||
              (!invalid &&
                ((rule === 'ingest' && kind === 'push') ||
                  (rule === 'dashboard' && kind === 'dashboard') ||
                  (rule === 'dashboard_or_cli' && ['dashboard', 'cli'].includes(kind)) ||
                  (rule === 'surface' && kind !== 'push')));
            const previousCalls = gateCalls;
            const input =
              name === 'unlockChallenge'
                ? { purpose: 'register', origin: `http://localhost:${engine.port}` }
                : body;
            const response = await endpoint(
              engine.url,
              path(name as keyof typeof routes),
              token,
              input,
            );
            const data = await json<HealthResponse & Partial<ApiErrorResponse>>(response);
            const expectedGateCalls = rule === 'surface' && allowed ? 1 : 0;
            if (gateCalls - previousCalls !== expectedGateCalls) {
              mismatches.push(`${name}/${kind}: wrong number of gate calls`);
            }
            if (rule === 'health') {
              if (
                !response.ok ||
                (invalid || kind === 'push'
                  ? Object.keys(data).join() !== 'status'
                  : !data.ready_for_reads)
              ) {
                mismatches.push(`${name}/${kind}: wrong health projection`);
              }
            } else if (invalid) {
              if (response.status !== 401 || data.error?.code !== 'unauthorized') {
                mismatches.push(
                  `${name}/${kind}: expected unauthorized, got HTTP ${response.status}`,
                );
              }
            } else if (rule === 'dashboard_status' && kind === 'dashboard') {
              if (data.error?.code !== 'unlock_required') {
                mismatches.push(`${name}/${kind}: expected dashboard unlock`);
              }
            } else if (!allowed) {
              if (data.error?.code !== 'forbidden') {
                mismatches.push(`${name}/${kind}: expected forbidden, got HTTP ${response.status}`);
              }
            } else if (rule === 'surface') {
              if (data.error?.code !== 'rate_limited') {
                mismatches.push(`${name}/${kind}: expected gate's typed refusal`);
              }
            } else if (name === 'unlockVerifyPasskey') {
              if (data.error?.code !== 'unauthorized') {
                mismatches.push(`${name}/${kind}: expected challenge rejection`);
              }
            } else if (!response.ok) {
              mismatches.push(`${name}/${kind}: expected success, got HTTP ${response.status}`);
            }
          }
        }
        const wrongSource = await endpoint(engine.url, routes.ingest, push.token, {
          ...envelope,
          source: 'other-fixture',
          batch,
        });
        expect(await errorCode(wrongSource)).toBe('forbidden');
        expect(mismatches).toEqual([]);
      },
      {
        createGate: () => gate,
        dependencies: (deps) => ({ ...deps, gate: { ...deps.gate, ...gate } }),
      },
    );
  });
});

test('must-hold: owner routes return one gate decision with the original caller facts', async () => {
  const calls: Array<{ method: keyof Gate; caller: GateCaller; args: unknown[] }> = [];
  const gate: Gate = { ...refusingGate };
  for (const [, method, marker] of Object.values(ownerRows)) {
    const record = async (caller: GateCaller, ...args: unknown[]) => {
      calls.push({ method, caller, args });
      if ('approvals' in marker) return marker.approvals;
      if ('approval' in marker) return marker.approval;
      return marker;
    };
    Object.assign(gate, { [method]: record });
  }
  gate.manage = async (caller, operation, callId) => {
    calls.push({ method: 'manage', caller, args: [operation, callId] });
    return operation.action === 'status'
      ? { status: 'done', action: 'status', summary: 'Gate marker', data: status }
      : ownerRows.manage[2];
  };
  await withTempDir('engine-gate-caller-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const locked = await engine.tokens.issue({
          surface: 'dashboard',
          label: 'fixture dashboard',
          may_vouch_owner_turn: false,
        });
        const setup = await endpoint(engine.url, routes.unlockVerifyPhrase, locked.token, {
          purpose: 'setup',
          phrase: 'synthetic phrase for testing',
        });
        expect(setup.ok).toBe(true);
        const cookie = extractSessionCookie(setup.headers.get('set-cookie'));
        const cli = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const relay = await engine.tokens.issue({ surface: 'relay', label: 'fixture relay' });
        const mismatches: string[] = [];
        for (const [name, [body, method, marker]] of Object.entries(ownerRows)) {
          for (const [issued, session] of [
            [locked, cookie],
            [locked, undefined],
            [cli, undefined],
            [relay, undefined],
          ] as const) {
            if (name === 'status' && !session) continue;
            const before = calls.length;
            const response = await endpoint(
              engine.url,
              path(name as keyof typeof routes),
              issued.token,
              body,
              session,
            );
            const result = await response.json();
            const call = calls[before];
            const label = `${name}/${issued.record.surface}/${session ? 'unlocked' : 'locked'}`;
            try {
              expect(calls.length - before).toBe(1);
              expect(call?.method).toBe(method);
              expect(call?.caller.token).toEqual(issued.record);
              expect(call?.caller.unlock).toEqual({ unlocked: !!session, fresh_touch: !!session });
              if (body && 'turn' in body) {
                expect(call?.caller.turn).toEqual(turn);
              } else if (issued.record.surface === 'dashboard' && session) {
                expect(call?.caller.turn?.session_kind).toBe('dashboard');
                expect(call?.caller.turn?.sender_is_owner).toBe(true);
              } else if (issued.record.surface === 'cli') {
                expect(call?.caller.turn?.session_kind).toBe('cli');
              } else {
                expect(call?.caller.turn).toBeNull();
              }
              if (name === 'status') expect(call?.args[0]).toEqual({ action: 'status' });
              expect(result).toEqual(marker);
            } catch (error) {
              mismatches.push(`${label}: ${String(error)}`);
            }
          }
        }
        expect(mismatches).toEqual([]);
      },
      { createGate: () => gate },
    );
  });
});

test('must-hold: a refusing gate prevents owner status reads', async () => {
  const reads: string[] = [];
  const statusParts = {
    ...emptyStatus,
    async sources() {
      reads.push('sources');
      return [];
    },
  };
  await withTempDir('engine-gate-refusal-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const response = await endpoint(engine.url, routes.manage, token, {
          operation: { action: 'status' },
          turn,
        });
        expect(reads).toEqual([]);
        expect(await errorCode(response)).toBe('forbidden');
      },
      {
        createGate: () => refusingGate,
        statusParts,
        dependencies: (deps) => ({ ...deps, statusCollector: { getSources: statusParts.sources } }),
      },
    );
  });
});

test('must-hold: verb input follows the public tool schema', async () => {
  await withTempDir('engine-tool-schema-', async (dir) => {
    await inFixture(dir, async (engine) => {
      const { token } = await engine.tokens.issue({ surface: 'openclaw', label: 'fixture' });
      const response = await endpoint(engine.url, routes.verbList, token, {
        input: { kind: 'items', made_up_field: true },
        turn,
      });
      expect(await errorCode(response)).toBe('bad_request');
    });
  });
});

test('must-hold: management rejects missing ops and fields outside their op', async () => {
  await withTempDir('engine-manage-fields-', async (dir) => {
    await inFixture(dir, async (engine) => {
      const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
      const cases = [
        { operation: { action: 'setup' }, named: 'set_policy' },
        {
          operation: { action: 'setup', op: 'set_policy', limit_name: 'TOTAL_MATCHING_CAP' },
          named: 'limit_name',
        },
        { operation: { action: 'setup', op: 'connect_source' }, named: 'source' },
      ];
      const errors = [];
      for (const { operation, named } of cases) {
        const response = await endpoint(engine.url, routes.manage, token, { operation, turn });
        const body = await json<ApiErrorResponse>(response);
        const explanation = JSON.stringify(body.error ?? {});
        errors.push({ code: body.error?.code, namesFieldOrOp: explanation.includes(named) });
      }
      expect(errors).toEqual(cases.map(() => ({ code: 'bad_request', namesFieldOrOp: true })));
    });
  });
});

test('must-hold: ingest delegates batch validation to the connector spine', async () => {
  const calls: Parameters<IngestHandler['ingest']>[] = [];
  const handler: IngestHandler = {
    async ingest(...args) {
      calls.push(args);
      throw new EngineApiError('bad_request', 'Spine rejected the fixture batch');
    },
  };
  await withTempDir('engine-ingest-spine-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const issued = await engine.tokens.issue({
          surface: 'cli',
          label: 'push',
          grant: { kind: 'ingest', source },
        });
        const malformedBatch = { items: [{ external_id: 'missing-other-fields' }] };
        const response = await endpoint(engine.url, routes.ingest, issued.token, {
          ...envelope,
          batch: malformedBatch,
        });
        expect(calls).toEqual([[envelope, malformedBatch, issued.record]]);
        expect(await errorCode(response)).toBe('bad_request');
      },
      { dependencies: (deps) => ({ ...deps, ingest: () => handler }) },
    );
  });
});

test('must-hold: oversized bodies receive bad_request before the connection closes', async () => {
  await withTempDir('engine-body-cap-', async (dir) => {
    const example = {
      operation: { action: 'setup', op: 'set_policy', policy_prompt: '' },
      turn,
    };
    const apiCap = Buffer.byteLength(JSON.stringify(example));
    const ingestCap = apiCap * 2;
    await writeFile(
      join(dir, 'limits.yaml'),
      `API_REQUEST_MAX_BYTES: ${apiCap}\nEXTRACT_MAX_FILE_BYTES: ${ingestCap}\n`,
    );
    await inFixture(dir, async (engine) => {
      const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
      const push = await engine.tokens.issue({
        surface: 'cli',
        label: 'push',
        grant: { kind: 'ingest', source },
      });
      const cases = [
        {
          path: routes.manage,
          token,
          body: {
            operation: { action: 'setup', op: 'set_policy', policy_prompt: 'z'.repeat(apiCap / 2) },
            turn,
          },
        },
        {
          path: routes.ingest,
          token: push.token,
          body: {
            ...envelope,
            batch: { items: [], padding: 'z'.repeat(ingestCap) },
          },
        },
      ];
      const results = [];
      for (const item of cases) {
        try {
          const response = await endpoint(engine.url, item.path, item.token, item.body);
          results.push({
            code: await errorCode(response),
            connection: response.headers.get('connection'),
          });
        } catch {
          results.push({ code: 'connection ended without a response', connection: null });
        }
      }
      expect(results).toEqual(cases.map(() => ({ code: 'bad_request', connection: 'close' })));
    });
  });
});

test('must-hold: typed refusals map by code and unexpected errors use a fixed message', async () => {
  const unexpected = ['fixture-private-detail-one', 'fixture-private-detail-two'];
  const list = async () => {
    const message = unexpected.shift();
    if (message) throw new Error(message);
    throw new EngineApiError('rate_limited', 'Fixture refusal');
  };
  await withTempDir('engine-error-mapping-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const responses = [];
        for (const sample of ['one', 'two', 'typed']) {
          const response = await endpoint(engine.url, routes.verbList, token, { input: {}, turn });
          const body = await json<ApiErrorResponse>(response);
          responses.push({ sample, status: response.status, error: body.error });
        }
        const [one, two, typed] = responses;
        expect([one?.error?.code, two?.error?.code]).toEqual(['internal_error', 'internal_error']);
        expect(one?.error?.message).toBe(two?.error?.message);
        expect(one?.error?.message).not.toContain('fixture-private-detail');
        expect([typed?.status, typed?.error?.code]).toEqual([429, 'rate_limited']);
      },
      {
        createGate: () => ({ ...refusingGate, list }),
        dependencies: (deps) => ({ ...deps, gate: { ...deps.gate, list } }),
      },
    );
  });
});
