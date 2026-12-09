// must-hold: every frozen route enforces its bearer rule — daemon HTTP, all frozen routes.
// must-hold: gate refusal touches only bearer and dashboard session checks — daemon HTTP, owner routes.
// must-hold: no route reply carries a bearer key — daemon HTTP, frozen routes and management ops.

import { readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { EngineApiError, type Gate, type GateCaller } from '../src/contracts.ts';
import {
  type ApiErrorResponse,
  ENGINE_V1_ROUTES as routes,
  type HealthResponse,
  type ManageOperation,
} from '../src/engine/api-types.ts';
import {
  bearerForm,
  issue,
  origin,
  otherSource,
  phrase,
  pushBody,
  recordMethods,
  source,
  startSecondStep,
  storeDamagedBearer,
} from './engine-second-step-fixture.ts';
import { createMemoryCredentialStore, extractSessionCookie } from './engine-test-helpers.ts';
import { endpoint, json, refusingGate, turn } from './engine-wall-fixture.ts';

type RouteName = keyof typeof routes;
type Rule =
  | 'owner'
  | 'health'
  | 'limits'
  | 'dashboard-status'
  | 'push'
  | 'dashboard'
  | 'dashboard-or-cli'
  | 'sign-in-page'
  | 'sign-in-secret';
type Row = { rule: Rule; body?: unknown; result?: string; gate?: keyof Gate };

const rows: Record<RouteName, Row> = {
  verbList: { rule: 'owner', body: { input: { kind: 'count' }, turn }, gate: 'list' },
  verbRead: { rule: 'owner', body: { input: { item_ids: ['fixture'] }, turn }, gate: 'read' },
  verbSearch: { rule: 'owner', body: { input: { query: 'fixture' }, turn }, gate: 'search' },
  verbAnswer: { rule: 'owner', body: { input: { question: 'fixture' }, turn }, gate: 'answer' },
  manage: { rule: 'owner', body: { operation: { action: 'doctor' }, turn }, gate: 'manage' },
  approvals: { rule: 'owner', gate: 'listApprovals' },
  approvalCheck: {
    rule: 'owner',
    body: { verb: 'manage', operation: { action: 'status' }, turn },
    gate: 'checkApproval',
  },
  approvalById: { rule: 'owner', gate: 'getApproval' },
  approvalDecide: {
    rule: 'owner',
    body: { decision: 'deny', channel: 'dashboard_touch' },
    gate: 'decideApproval',
  },
  deliveryAck: { rule: 'owner', body: { status: 'sent' }, gate: 'acknowledgeDelivery' },
  ingest: { rule: 'push', body: pushBody },
  limits: { rule: 'limits' },
  status: { rule: 'dashboard-status', gate: 'manage' },
  health: { rule: 'health' },
  unlockStatus: { rule: 'dashboard-or-cli' },
  unlockChallenge: { rule: 'dashboard', body: { purpose: 'register', origin } },
  unlockVerifyPasskey: {
    rule: 'dashboard',
    body: { challenge_id: 'missing-challenge', response_json: '{}' },
    result: 'unauthorized',
  },
  unlockVerifyPhrase: { rule: 'dashboard', body: { purpose: 'setup', phrase } },
  unlockRedeemLink: { rule: 'dashboard', body: { token: 'missing-link' } },
  unlockRevoke: { rule: 'dashboard', body: {} },
  signInOpen: { rule: 'sign-in-page' },
  signInCallback: { rule: 'sign-in-page' },
  signInSecret: {
    rule: 'sign-in-secret',
    body: {
      kind: 'oauth_app',
      source,
      client_id: 'fixture-client-id',
      client_secret: 'fixture-client-secret',
    },
  },
};

const routeNames = Object.keys(routes) as RouteName[];

function path(name: RouteName) {
  return routes[name]
    .replace(':approval_id', 'fixture-approval')
    .replace(':delivery_id', 'fixture-delivery');
}

async function reply(response: Response) {
  const body = await json<ApiErrorResponse>(response);
  if (response.ok) return 'ok';
  return body.error?.code ?? `HTTP ${response.status}`;
}

function recordGate(calls: Array<{ method: string; caller: GateCaller }>) {
  const gate = { ...refusingGate };
  for (const method of Object.keys(gate)) {
    Reflect.set(gate, method, (caller: GateCaller) => {
      calls.push({ method, caller });
      throw new EngineApiError('rate_limited', 'Fixture gate refused');
    });
  }
  return gate;
}

async function bearers(engine: Awaited<ReturnType<typeof startSecondStep>>) {
  return [
    { name: 'absent', token: undefined, kind: 'invalid' },
    { name: 'wrong', token: 'wrong-fixture', kind: 'invalid' },
    { name: 'revoked', token: await issue(engine, 'cli', { revoked: true }), kind: 'invalid' },
    {
      name: 'push',
      token: await issue(engine, 'cli', { grant: { kind: 'ingest', source } }),
      kind: 'push',
    },
    {
      name: 'secure agent',
      token: await issue(engine, 'openclaw', { secure: true }),
      kind: 'surface',
    },
    { name: 'openclaw', token: await issue(engine, 'openclaw'), kind: 'surface' },
    { name: 'mcp', token: await issue(engine, 'mcp'), kind: 'surface' },
    { name: 'relay', token: await issue(engine, 'relay'), kind: 'surface' },
    { name: 'cli', token: await issue(engine, 'cli'), kind: 'surface' },
    { name: 'dashboard', token: await issue(engine, 'dashboard'), kind: 'surface' },
  ];
}

async function gridBearers(
  engine: Awaited<ReturnType<typeof startSecondStep>>,
  credentials: ReturnType<typeof createMemoryCredentialStore>,
) {
  const tokens = await bearers(engine);
  for (const [name, grant] of [
    ['missing grant', undefined],
    ['missing source', { kind: 'ingest' }],
    ['empty source', { kind: 'ingest', source: '' }],
  ] as const) {
    tokens.push({
      name,
      kind: 'invalid',
      token: await storeDamagedBearer(credentials, name, grant),
    });
  }
  return tokens;
}

test('must-hold: every frozen route enforces its bearer rule', async () => {
  await withTempDir('engine-second-grid-', async (dir) => {
    const credentials = createMemoryCredentialStore();
    const gateCalls: Array<{ method: string; caller: GateCaller }> = [];
    const pushes: string[] = [];
    const engine = await startSecondStep(dir, {
      credentials,
      createGate: () => recordGate(gateCalls),
      observePush: (seen) => pushes.push(seen),
    });
    try {
      const tokens = await gridBearers(engine, credentials);
      const differences: string[] = [];
      for (const name of routeNames) {
        const row: Row = rows[name];
        expect(row).toBeDefined();
        for (const { name: label, kind, token } of tokens) {
          gateCalls.length = 0;
          pushes.length = 0;
          const response = await endpoint(engine.url, path(name), token, row.body);
          const prefix = `${name}/${label}`;
          if (row.rule === 'health') {
            const health = await json<HealthResponse>(response);
            const projection =
              kind === 'surface'
                ? health.ready_for_reads === true
                : Object.keys(health).join() === 'status';
            if (!response.ok || health.status !== 'ok' || !projection)
              differences.push(`${prefix}: wrong health projection`);
            if (gateCalls.length || pushes.length)
              differences.push(`${prefix}: reached a handler dependency`);
            continue;
          }
          if (row.rule === 'sign-in-page') {
            const html = await response.text();
            const isHtml = (response.headers.get('content-type') ?? '').includes('text/html');
            if (response.status !== 400 || !isHtml || !html.includes('Sign-in not completed')) {
              differences.push(`${prefix}: expected fixed refused sign-in page`);
            }
            if (gateCalls.length || pushes.length) {
              differences.push(`${prefix}: reached a handler dependency`);
            }
            continue;
          }
          let expected = 'forbidden';
          if (kind === 'invalid') expected = 'unauthorized';
          if (row.rule === 'owner' && kind === 'surface') expected = 'rate_limited';
          if (row.rule === 'limits' && kind === 'surface') expected = 'ok';
          if (row.rule === 'dashboard-status' && label === 'dashboard')
            expected = 'unlock_required';
          if (row.rule === 'push' && kind === 'push') expected = 'ok';
          if (row.rule === 'dashboard' && label === 'dashboard') expected = row.result ?? 'ok';
          if (row.rule === 'dashboard-or-cli' && ['dashboard', 'cli'].includes(label))
            expected = 'ok';
          if (row.rule === 'sign-in-secret') {
            if (label === 'cli') expected = 'ok';
            else if (label === 'dashboard') expected = 'unlock_required';
          }
          const actual = await reply(response);
          if (actual !== expected)
            differences.push(`${prefix}: expected ${expected}, got ${actual}`);
          const methods = gateCalls.map(({ method }) => method);
          const expectedMethods = expected === 'rate_limited' ? [row.gate] : [];
          if (String(methods) !== String(expectedMethods))
            differences.push(`${prefix}: unexpected gate calls ${methods}`);
          const expectedPush = row.rule === 'push' && expected === 'ok' ? source : '';
          if (pushes.join() !== expectedPush)
            differences.push(`${prefix}: unexpected ingest sources ${pushes}`);
        }
      }
      const push = tokens.find(({ kind }) => kind === 'push');
      pushes.length = 0;
      const mismatch = await endpoint(engine.url, routes.ingest, push?.token, {
        ...pushBody,
        source: otherSource,
      });
      expect(await reply(mismatch)).toBe('forbidden');
      expect(pushes).toEqual([]);
      expect(await reply(await endpoint(engine.url, '/v1/unknown-fixture'))).toBe('not_found');
      expect(differences).toEqual([]);
    } finally {
      await engine.stop();
    }
  });
});

test('must-hold: gate refusal touches only bearer and dashboard session checks', async () => {
  await withTempDir('engine-second-refusal-', async (dir) => {
    const calls: string[] = [];
    const gateCalls: Array<{ method: string; caller: GateCaller }> = [];
    let now = Date.now();
    const limitsPath = join(dir, 'limits.yaml');
    await writeFile(limitsPath, '# fixture limits\n');
    // Observe real file reads without substituting a limits loader.
    await utimes(limitsPath, 1, 2);
    const unread = (await stat(limitsPath)).atimeMs;
    await readFile(limitsPath);
    expect((await stat(limitsPath)).atimeMs).not.toBe(unread);
    const engine = await startSecondStep(dir, {
      calls,
      createGate: () => recordGate(gateCalls),
      nowMs: () => now,
    });
    try {
      recordMethods(engine.tokens, 'tokens', calls);
      recordMethods(engine.unlock, 'unlock', calls);
      recordMethods(engine.policy, 'policy', calls);
      recordMethods(engine.queue, 'queue', calls);
      recordMethods(engine.models, 'models', calls);
      recordMethods(engine.verbs, 'verbs', calls);
      const dashboard = await issue(engine, 'dashboard');
      const cli = await issue(engine, 'cli');
      const setup = await endpoint(engine.url, routes.unlockVerifyPhrase, dashboard, {
        purpose: 'setup',
        phrase,
      });
      expect(setup.ok).toBe(true);
      const cookie = extractSessionCookie(setup.headers.get('set-cookie'));
      await setup.text();
      const differences: string[] = [];
      for (const name of routeNames) {
        const row: Row = rows[name];
        if (row.rule !== 'owner' && row.rule !== 'dashboard-status') continue;
        const tokens = row.rule === 'dashboard-status' ? [dashboard] : [cli, dashboard];
        for (const token of tokens) {
          const session = token === dashboard ? cookie : undefined;
          const unlockPath = join(dir, 'unlock.json');
          const before = await readFile(unlockPath, 'utf8');
          await utimes(limitsPath, 1, 2);
          const limitsBefore = await stat(limitsPath);
          now += 1;
          calls.length = 0;
          gateCalls.length = 0;
          const response = await endpoint(engine.url, path(name), token, row.body, session);
          const actual = await reply(response);
          const label = `${name}/${session ? 'dashboard' : 'cli'}`;
          if (actual !== 'rate_limited')
            differences.push(`${label}: expected the gate refusal, got ${actual}`);
          if (gateCalls.length !== 1 || gateCalls[0]?.method !== row.gate)
            differences.push(`${label}: expected one gate call`);
          if (gateCalls[0]?.caller.unlock.unlocked !== Boolean(session))
            differences.push(`${label}: wrong unlock facts`);
          const allowed = session
            ? ['tokens.authenticate', 'unlock.checkSession']
            : ['tokens.authenticate'];
          if (calls.join() !== allowed.join()) differences.push(`${label}: holder calls ${calls}`);
          const limitsAfter = await stat(limitsPath);
          if (
            limitsAfter.atimeMs !== limitsBefore.atimeMs ||
            limitsAfter.ino !== limitsBefore.ino
          ) {
            differences.push(`${label}: refusal opened or replaced limits.yaml`);
          }
          if ((await readFile(unlockPath, 'utf8')) !== before)
            differences.push(`${label}: refusal saved a session renewal`);
        }
      }
      expect(differences).toEqual([]);
    } finally {
      await engine.stop();
    }
  });
});

test('must-hold: no route reply carries a bearer key', async () => {
  await withTempDir('engine-second-replies-', async (dir) => {
    const credentials = createMemoryCredentialStore();
    const engine = await startSecondStep(dir, { credentials });
    try {
      const tokens = await gridBearers(engine, credentials);
      const supplied = tokens.flatMap(({ token }) =>
        token && bearerForm.test(token) ? [token] : [],
      );
      const leaks: string[] = [];
      const unexpected: string[] = [];
      async function inspect(label: string, response: Response) {
        const wire = [await response.text(), ...Array.from(response.headers).flat()].join('\n');
        if (bearerForm.test(wire) || supplied.some((token) => wire.includes(token)))
          leaks.push(label);
      }
      for (const name of routeNames) {
        for (const { name: label, token } of tokens) {
          await inspect(
            `${name}/${label}`,
            await endpoint(engine.url, path(name), token, rows[name].body),
          );
        }
      }
      const push = tokens.find(({ kind }) => kind === 'push');
      await inspect(
        'ingest/other source',
        await endpoint(engine.url, routes.ingest, push?.token, {
          ...pushBody,
          source: otherSource,
        }),
      );
      const cli = tokens.find(({ name }) => name === 'cli');
      const operations: ManageOperation[] = [
        { action: 'status' },
        { action: 'doctor' },
        { action: 'setup', op: 'open_dashboard_link' },
        { action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first' },
        {
          action: 'setup',
          op: 'set_limit',
          limit_name: 'SURFACE_WAIT_BUDGET_MS',
          limit_value: DEFAULT_LIMITS.SURFACE_WAIT_BUDGET_MS - 1,
        },
      ];
      for (const operation of operations) {
        const label = 'op' in operation ? operation.op : operation.action;
        const response = await endpoint(engine.url, routes.manage, cli?.token, { operation, turn });
        if (!response.ok) {
          unexpected.push(label);
        }
        await inspect(label, response);
      }
      expect(leaks).toEqual([]);
      expect(unexpected).toEqual([]);
    } finally {
      await engine.stop();
    }
  });
});
