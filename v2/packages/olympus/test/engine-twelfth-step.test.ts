// must-hold: unexpected errors stay private on every route — daemon HTTP, ENGINE_V1_ROUTES.
// must-hold: every engine dependency is required — startEngineDaemon's exported input type.
// must-hold: a failed background start is reported on the first poll — daemon health and doctor HTTP.

import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Gate, SignInDoor } from '../src/contracts.ts';
import {
  type ApiErrorResponse,
  ENGINE_V1_ROUTES as routes,
  type HealthResponse,
  type ManageResponse,
  type UnlockChallengeResponse,
} from '../src/engine/api-types.ts';
import type { EngineDependencies, startEngineDaemon } from '../src/engine/index.ts';
import {
  issue,
  origin,
  phrase,
  pushBody,
  source,
  startSecondStep,
} from './engine-second-step-fixture.ts';
import {
  createMemoryCredentialStore,
  createSoftAuthenticator,
  extractSessionCookie,
} from './engine-test-helpers.ts';
import { endpoint, json, refusingGate, turn } from './engine-wall-fixture.ts';

function captureLogs(logs: string[]) {
  const { debug, info, log, warn, error, trace } = console;
  const record = (...args: unknown[]) => {
    logs.push(inspect(args, { depth: null, maxArrayLength: null, maxStringLength: null }));
  };
  Object.assign(console, {
    debug: record,
    info: record,
    log: record,
    warn: record,
    error: record,
    trace: record,
  });
  return () => Object.assign(console, { debug, info, log, warn, error, trace });
}

test('must-hold: unexpected errors stay private on every route', async () => {
  await withTempDir('engine-route-errors-', async (dir) => {
    const canary = ['MauveThistle', 'AmberStarling'];
    const hits: string[] = [];
    function fail(part: string): never {
      hits.push(part);
      throw new Error(canary.join(' '));
    }

    let fault: string | undefined;
    const credentials = createMemoryCredentialStore();
    const gate = { ...refusingGate };
    for (const method of Object.keys(gate) as Array<keyof Gate>) {
      Reflect.set(gate, method, () => fail(method));
    }
    const signInDoor: SignInDoor = {
      async openSignIn() {
        if (fault) fail('openSignIn');
        return {
          kind: 'redirect',
          location: 'http://localhost/fixture-provider',
          cookie_value: 'fixture-sign-in-cookie',
          expires_at: Date.now() + DEFAULT_LIMITS.APPROVAL_EXPIRY_MS,
        };
      },
      async completeCallback() {
        return fail('completeCallback');
      },
      async storeSecret() {
        fail('storeSecret');
      },
    };
    const engine = await startSecondStep(dir, {
      credentials: {
        ...credentials,
        async listKeys(prefix) {
          if (fault === 'credentials') fail(fault);
          return credentials.listKeys(prefix);
        },
      },
      createGate: () => gate,
      observePush: () => fail('ingest'),
      signInDoor,
      nowMs() {
        if (fault === 'clock') fail(fault);
        return Date.now();
      },
    });
    try {
      const cli = await issue(engine, 'cli');
      const dashboard = await issue(engine, 'dashboard');
      const push = await issue(engine, 'cli', { grant: { kind: 'ingest', source } });
      const unlock = await endpoint(engine.url, routes.unlockVerifyPhrase, dashboard, {
        purpose: 'setup',
        phrase,
      });
      expect(unlock.ok).toBe(true);
      const session = extractSessionCookie(unlock.headers.get('set-cookie'));
      await unlock.text();

      const challengeBody = { purpose: 'register', origin };
      const registration = await endpoint(
        engine.url,
        routes.unlockChallenge,
        dashboard,
        challengeBody,
        session,
      );
      expect(registration.ok).toBe(true);
      const challenge = await json<UnlockChallengeResponse>(registration);
      const authenticator = createSoftAuthenticator(challenge.rp_id, origin);
      const link = await engine.unlock.createOneTimeLink('/fixture-dashboard');

      const openQuery = new URLSearchParams({ token: 'fixture-open' });
      const openSignIn = () =>
        fetch(`${engine.url}${routes.signInOpen}?${openQuery}`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS),
        });
      const open = await openSignIn();
      const signInCookie = open.headers.getSetCookie()[0]?.split(';')[0];
      expect(signInCookie).toBeTruthy();
      await open.text();

      type RequestCase = {
        part: string;
        token?: string;
        body?: unknown;
        cookie?: string;
        query?: URLSearchParams;
      };
      const requests = {
        verbList: { part: 'list', token: cli, body: { input: { kind: 'count' }, turn } },
        verbRead: { part: 'read', token: cli, body: { input: { item_ids: ['fixture'] }, turn } },
        verbSearch: { part: 'search', token: cli, body: { input: { query: 'fixture' }, turn } },
        verbAnswer: { part: 'answer', token: cli, body: { input: { question: 'fixture' }, turn } },
        manage: { part: 'manage', token: cli, body: { operation: { action: 'doctor' }, turn } },
        approvals: { part: 'listApprovals', token: cli },
        approvalCheck: {
          part: 'checkApproval',
          token: cli,
          body: { verb: 'manage', operation: { action: 'status' }, turn },
        },
        approvalById: { part: 'getApproval', token: cli },
        approvalDecide: {
          part: 'decideApproval',
          token: cli,
          body: { decision: 'deny', channel: 'dashboard_touch' },
        },
        deliveryAck: { part: 'acknowledgeDelivery', token: cli, body: { status: 'sent' } },
        ingest: { part: 'ingest', token: push, body: pushBody },
        // The limits handler only reads a startup snapshot. Fault its bearer lookup.
        limits: { part: 'credentials', token: cli },
        status: { part: 'manage', token: dashboard, cookie: session },
        health: { part: 'clock', token: cli },
        unlockStatus: { part: 'clock', token: cli },
        unlockChallenge: { part: 'clock', token: dashboard, body: challengeBody, cookie: session },
        unlockVerifyPasskey: {
          part: 'clock',
          token: dashboard,
          cookie: session,
          body: {
            challenge_id: challenge.challenge_id,
            response_json: authenticator.register(challenge.challenge),
          },
        },
        unlockVerifyPhrase: {
          part: 'clock',
          token: dashboard,
          body: { purpose: 'authenticate', phrase },
        },
        unlockRedeemLink: { part: 'clock', token: dashboard, body: { token: link.token } },
        unlockRevoke: { part: 'clock', token: dashboard, body: {}, cookie: session },
        signInOpen: { part: 'openSignIn', query: openQuery },
        signInCallback: {
          part: 'completeCallback',
          cookie: signInCookie,
          query: new URLSearchParams({ state: 'fixture-state', code: 'fixture-code' }),
        },
        signInSecret: {
          part: 'storeSecret',
          token: cli,
          body: {
            kind: 'oauth_app',
            source,
            client_id: 'fixture-id',
            client_secret: 'fixture-secret',
          },
        },
      } satisfies Record<keyof typeof routes, RequestCase>;

      const differences: string[] = [];
      for (const name of Object.keys(routes) as Array<keyof typeof routes>) {
        const input: RequestCase = requests[name];
        const path = routes[name]
          .replace(':approval_id', 'fixture-approval')
          .replace(':delivery_id', 'fixture-delivery');
        const logs: string[] = [];
        const restoreLogs = captureLogs(logs);
        fault = input.part;
        hits.length = 0;
        try {
          const url = input.query ? `${path}?${input.query}` : path;
          const response =
            name === 'signInOpen'
              ? await openSignIn()
              : await endpoint(engine.url, url, input.token, input.body, input.cookie);
          const body = await response.text();
          await setImmediate();
          const reply = [response.statusText, inspect([...response.headers]), body].join('\n');
          if (hits.join() !== input.part)
            differences.push(`${name}: expected fault in ${input.part}`);
          if (canary.some((part) => reply.includes(part)))
            differences.push(`${name}: leaked in reply`);
          if (canary.some((part) => logs.some((line) => line.includes(part)))) {
            differences.push(`${name}: leaked in logs`);
          }
          if (name === 'signInOpen' || name === 'signInCallback') {
            if (response.ok || !body.includes('Sign-in not completed')) {
              differences.push(`${name}: expected the fixed sign-in refusal`);
            }
          } else {
            const error = JSON.parse(body) as ApiErrorResponse;
            if (response.ok || error.error?.code !== 'internal_error') {
              differences.push(`${name}: expected internal_error, got HTTP ${response.status}`);
            }
          }
        } finally {
          fault = undefined;
          restoreLogs();
        }
      }
      expect(differences).toEqual([]);
    } finally {
      await engine.stop();
    }
  });
});

test('must-hold: every engine dependency is required', () => {
  type StartupDependencies = Parameters<typeof startEngineDaemon>[0]['deps'];
  type OptionalKeys<T> = {
    [Key in keyof T]-?: {} extends Pick<T, Key> ? Key : never;
  }[keyof T];
  const optionalDependencies: Record<
    OptionalKeys<EngineDependencies> | OptionalKeys<StartupDependencies>,
    never
  > = {};
  expect(optionalDependencies).toEqual({});
});

test('must-hold: a failed background start is reported on the first poll', async () => {
  await withTempDir('engine-background-failure-', async (dir) => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    const failure = new Error('Fixture queue startup failed');
    let attempts = 0;
    const engine = await startSecondStep(dir, {
      async onQueueStart() {
        attempts += 1;
        started.resolve();
        await pending.promise;
      },
    });
    const logs: string[] = [];
    const restoreLogs = captureLogs(logs);
    try {
      const cli = await issue(engine, 'cli');
      await started.promise;
      const before = await json<HealthResponse>(await endpoint(engine.url, routes.health, cli));
      expect(before.status).toBe('ok');

      pending.reject(failure);
      // Let the rejection propagate, then take one snapshot before any shutdown step.
      await setImmediate();
      const immediateLogs = [...logs];
      const health = await json<HealthResponse>(await endpoint(engine.url, routes.health, cli));
      const bare = await json<Pick<HealthResponse, 'status'>>(
        await endpoint(engine.url, routes.health),
      );
      const doctor = await json<ManageResponse>(
        await endpoint(engine.url, routes.manage, cli, { operation: { action: 'doctor' }, turn }),
      );

      expect({
        attempts,
        unhealthy: health.status !== 'ok' && bare.status === health.status,
        healthNamesQueue: /queue/i.test(JSON.stringify(health)),
        doctorNamesFailedQueue:
          doctor.status === 'done' &&
          doctor.action === 'doctor' &&
          doctor.checks.some(
            (check) => check.status !== 'ok' && /queue/i.test(`${check.name} ${check.message}`),
          ),
        queueFailureLogs: immediateLogs.filter((line) => /queue/i.test(line) && /fail/i.test(line))
          .length,
      }).toEqual({
        attempts: 1,
        unhealthy: true,
        healthNamesQueue: true,
        doctorNamesFailedQueue: true,
        queueFailureLogs: 1,
      });
    } finally {
      restoreLogs();
      pending.resolve();
      await engine.stop().catch((error: unknown) => {
        if (error !== failure) throw error;
      });
    }
  });
});
