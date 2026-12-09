import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { DEFAULT_LIMITS, loadLimitsFromDataDir, type Limits } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  EngineApiError,
  type Gate,
  type GateCaller,
  type GateEngineDeps,
  type TapProof,
} from '../src/contracts.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type ApiErrorResponse,
  type ManageOperation,
  type ManageResponse,
  type RedeemOneTimeLinkResponse,
} from '../src/engine/api-types.ts';
import * as engineExports from '../src/engine/index.ts';
import { extractSessionCookie } from './engine-test-helpers.ts';
import {
  endpoint,
  inFixture,
  json,
  refusingGate,
  startFixture,
  turn,
} from './engine-wall-fixture.ts';

const phrase = 'synthetic phrase for testing';
const tapLimit = 'PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN';

function policyMode(secure_send_mode: 'send_it' | 'ask_me_first'): ManageOperation {
  return { action: 'setup', op: 'set_policy', secure_send_mode };
}

function limitChange(limit_name: keyof Limits, limit_value: number): ManageOperation {
  return { action: 'setup', op: 'set_limit', limit_name, limit_value };
}

function manage(url: string, token: string, operation: ManageOperation, cookie?: string) {
  return endpoint(url, routes.manage, token, { operation, turn }, cookie);
}

function settingsGate(
  engine: GateEngineDeps,
  proof: (caller: GateCaller) => TapProof = () => 'none',
): Gate {
  return {
    ...refusingGate,
    async manage(caller, operation, callId) {
      const executor = engine.executors.find((part) => part.handles(operation));
      if (!executor) {
        throw new EngineApiError('not_found', 'No fixture executor for this operation');
      }
      const result = await executor.execute(
        operation,
        {
          ...turn,
          ...caller.turn,
          surface: caller.token.surface,
          surface_token_id: caller.token.id,
          is_secure_model_agent: caller.token.is_secure_model_agent,
        },
        proof(caller),
        callId,
      );
      if (result.status === 'settled') return result.outcome;
      throw new EngineApiError('approval_required', 'Fixture settings require a tap');
    },
  };
}

async function persistedMode(dir: string) {
  const policy = JSON.parse(await readFile(join(dir, 'policy.json'), 'utf8'));
  return policy.secure_send_mode;
}

test('must-hold: a concurrent untapped send-mode relaxation cannot override tightening', async () => {
  await withTempDir('engine-policy-tap-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const initial = await manage(engine.url, token, policyMode('send_it'));
        expect(initial.ok).toBe(true);
        const pending = [
          manage(engine.url, token, policyMode('ask_me_first')),
          manage(engine.url, token, policyMode('send_it')),
        ];
        const [tighten, relax] = await Promise.all(pending);
        expect(tighten?.ok).toBe(true);
        await relax?.text();
        expect(await persistedMode(dir)).toBe('ask_me_first');
      },
      { createGate: (deps) => settingsGate(deps) },
    );
  });
});

test('must-hold: simultaneous link redemptions unlock exactly one valid session', async () => {
  await withTempDir('engine-link-race-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const cli = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const dashboard = await engine.tokens.issue({
          surface: 'dashboard',
          label: 'fixture dashboard',
        });
        const cookies = [];
        for (const purpose of ['setup', 'authenticate']) {
          const response = await endpoint(engine.url, routes.unlockVerifyPhrase, dashboard.token, {
            purpose,
            phrase,
          });
          expect(response.ok).toBe(true);
          cookies.push(extractSessionCookie(response.headers.get('set-cookie')));
        }
        expect(new Set(cookies).size).toBe(2);
        const create = await manage(engine.url, cli.token, {
          action: 'setup',
          op: 'open_dashboard_link',
        });
        expect(create.ok).toBe(true);
        const body = await json<Extract<ManageResponse, { action: 'setup' }>>(create);
        const link = new URL(body.dashboard_url!).searchParams.get('link');
        expect(link).toBeTruthy();
        const responses = await Promise.all(
          cookies.map((cookie) =>
            endpoint(engine.url, routes.unlockRedeemLink, dashboard.token, { token: link }, cookie),
          ),
        );
        const redemptions = await Promise.all(
          responses.map((response) => json<RedeemOneTimeLinkResponse>(response)),
        );
        expect(redemptions.filter((result) => result.unlocked)).toHaveLength(1);
        expect(redemptions.filter((result) => result.valid)).toHaveLength(1);
      },
      { createGate: (deps) => settingsGate(deps) },
    );
  });
});

test('must-hold: of two concurrent privacy raises only the tapped value lands', async () => {
  const approved = DEFAULT_LIMITS[tapLimit] + 1;
  const unapproved = approved + 1;
  await withTempDir('engine-limit-tap-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const dashboard = await engine.tokens.issue({
          surface: 'dashboard',
          label: 'fixture dashboard',
        });
        const setup = await endpoint(engine.url, routes.unlockVerifyPhrase, dashboard.token, {
          purpose: 'setup',
          phrase,
        });
        expect(setup.ok).toBe(true);
        const cookie = extractSessionCookie(setup.headers.get('set-cookie'));
        const [withTap, withoutTap] = await Promise.all([
          manage(engine.url, dashboard.token, limitChange(tapLimit, approved), cookie),
          manage(engine.url, token, limitChange(tapLimit, unapproved)),
        ]);
        expect(withTap?.ok).toBe(true);
        expect((await json<ApiErrorResponse>(withoutTap!)).error?.code).toBe('approval_required');
        const policy = JSON.parse(await readFile(join(dir, 'policy.json'), 'utf8'));
        expect(policy.approved_limit_raises[tapLimit]).toBe(approved);
        const persisted = await loadLimitsFromDataDir(dir, policy.approved_limit_raises);
        expect(persisted.overrides[tapLimit]).toBe(approved);
        expect(persisted.values[tapLimit]).toBe(approved);
      },
      {
        restart() {},
        createGate: (deps) =>
          settingsGate(deps, (caller) => (caller.unlock.fresh_touch ? 'given' : 'none')),
      },
    );
  });
});

test('must-hold: ten overlapping management calls decide from the latest committed state', async () => {
  const operations = [
    policyMode('ask_me_first'),
    policyMode('send_it'),
    policyMode('send_it'),
    policyMode('ask_me_first'),
    policyMode('send_it'),
    policyMode('ask_me_first'),
    policyMode('send_it'),
    policyMode('send_it'),
    policyMode('ask_me_first'),
    policyMode('send_it'),
  ];
  const allArrived = Promise.withResolvers<void>();
  const tightened = Promise.withResolvers<void>();
  let entered = 0;
  let firstTightening = false;
  function waitForOverlap<T>(operation: ManageOperation, execute: () => Promise<T>): Promise<T> {
    entered += 1;
    if (entered === operations.length) allArrived.resolve();
    const tighten =
      operation.action === 'setup' &&
      operation.op === 'set_policy' &&
      operation.secure_send_mode === 'ask_me_first';
    if (tighten && !firstTightening) {
      firstTightening = true;
      return allArrived.promise.then(async () => {
        const outcome = await execute();
        tightened.resolve();
        return outcome;
      });
    }
    return tightened.promise.then(execute);
  }
  await withTempDir('engine-settings-serial-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const responses = await Promise.all(
          operations.map((operation) => manage(engine.url, token, operation)),
        );
        const bodies = await Promise.all(
          responses.map((response) =>
            json<{ status?: string; error?: ApiErrorResponse['error'] }>(response),
          ),
        );
        expect(entered).toBe(operations.length);
        expect(
          bodies.every((body, index) => {
            const op = operations[index];
            return op?.action === 'setup' && op.secure_send_mode === 'ask_me_first'
              ? body.status === 'done'
              : body.error?.code === 'approval_required';
          }),
        ).toBe(true);
        expect(await persistedMode(dir)).toBe('ask_me_first');
      },
      {
        createGate(deps) {
          const gate = settingsGate(deps);
          return {
            ...gate,
            manage(caller, operation, callId) {
              return waitForOverlap(operation, () => gate.manage(caller, operation, callId));
            },
          };
        },
        dependencies: (deps) => ({
          ...deps,
          gate: {
            ...deps.gate,
            manage(
              _caller: unknown,
              operation: ManageOperation,
              execute: () => Promise<ManageResponse>,
            ) {
              return waitForOverlap(operation, execute);
            },
          },
        }),
      },
    );
  });
});

test('must-hold: saving a limit requests restart and the new daemon shares one new limits object', async () => {
  let restarts = 0;
  const changed = DEFAULT_LIMITS.TOTAL_MATCHING_CAP + 1;
  const observed = new Map<string, Limits>();
  await withTempDir('engine-limits-restart-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const result = await manage(engine.url, token, limitChange('TOTAL_MATCHING_CAP', changed));
        expect(result.ok).toBe(true);
        const saved = await json<Extract<ManageResponse, { action: 'setup' }>>(result);
        expect(saved.summary).toMatch(/restart/i);
        expect(restarts).toBe(1);
        expect(engine.getLimits().values.TOTAL_MATCHING_CAP).toBe(
          DEFAULT_LIMITS.TOTAL_MATCHING_CAP,
        );
      },
      {
        restart() {
          restarts += 1;
        },
        createGate: (deps) => settingsGate(deps),
      },
    );
    const restarted = await startFixture(dir, {
      onLimits(part, limits) {
        observed.set(part, limits);
      },
    });
    try {
      const connector = restarted.createConnectorContext({
        accountId: 'fixture-account',
        sourceId: 'fixture-source',
        partId: 'fixture-part',
        nowMs: Date.now,
        signal: new AbortController().signal,
        async http() {
          throw new Error('Unexpected connector HTTP');
        },
        async getCursor() {
          return {};
        },
        async isKnownExternalId() {
          return false;
        },
        async emit() {
          return { accepted: 0 };
        },
      });
      expect([...observed.keys()].sort()).toEqual(['queue', 'router', 'store', 'verbs']);
      for (const limits of [...observed.values(), connector.limits]) {
        expect(limits.TOTAL_MATCHING_CAP).toBe(changed);
        expect(limits).toBe(connector.limits);
      }
    } finally {
      await restarted.stop();
    }
  });
});

test('must-hold: daemon dependencies require the queue, ingest handler and status parts', () => {
  const entry = fileURLToPath(new URL('../src/engine/index.ts', import.meta.url));
  const program = ts.createProgram([entry], {
    module: ts.ModuleKind.NodeNext,
    strict: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(program.getSourceFile(entry)!);
  const start = checker
    .getExportsOfModule(module!)
    .find((symbol) => symbol.name === 'startEngineDaemon');
  expect(start).toBeDefined();
  const signature = checker.getTypeOfSymbol(start!).getCallSignatures()[0]!;
  const config = checker.getTypeOfSymbol(signature.parameters[0]!);
  const deps = checker.getTypeOfSymbol(config.getProperty('deps')!);
  const missingOrOptional = ['queue', 'ingest', 'statusParts'].filter((part) => {
    const member = deps.getProperty(part);
    return !member || (member.flags & ts.SymbolFlags.Optional) !== 0;
  });
  expect(missingOrOptional).toEqual([]);
});

test('must-hold: engine exports only its lifecycle and installer functions', async () => {
  expect(Object.keys(engineExports).sort()).toEqual([
    'createInitialCliToken',
    'renderLaunchdAgentPlist',
    'renderSystemdUserUnit',
    'resetEngineUnlock',
    'startEngineDaemon',
  ]);
});

test('must-hold: both service managers restart after a successful engine exit', async () => {
  const service = { execPath: '/fixture/engine', dataDir: '/fixture/data', port: 0 };
  expect({
    systemd: engineExports.renderSystemdUserUnit(service).includes('\nRestart=always\n'),
    launchd: /<key>KeepAlive<\/key>\s*<true\/>/.test(
      engineExports.renderLaunchdAgentPlist(service),
    ),
  }).toEqual({ systemd: true, launchd: true });
});
