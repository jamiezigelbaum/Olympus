import { spawn } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  type ApiErrorResponse,
  ENGINE_V1_ROUTES as routes,
  type ManageOperation,
  type ManageResponse,
} from '../src/engine/api-types.ts';
import { startEngineDaemon } from '../src/engine/index.ts';
import { ENGINE_DEFAULT_HOST, resolveInstall } from '../src/install-defaults.ts';
import { phrase, startSecondStep } from './engine-second-step-fixture.ts';
import type { ChildConfig, ChildMessage } from './engine-settings-fault-child.ts';
import { extractSessionCookie } from './engine-test-helpers.ts';
import { endpoint, json, turn } from './engine-wall-fixture.ts';

// must-hold: recovery preserves the last acknowledged settings — POST /v1/manage and
// GET /v1/status on a composed loopback daemon, with a real SIGKILL and restart.
// HTTP via a composed daemon process: whole settings changes and failed-rename cleanup.
// Public startEngineDaemon export and loopback health: the resolved install.
const holders = ['policy.json', 'limits.yaml', 'unlock.json'] as const;
type Holder = (typeof holders)[number];
const limit = 'PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN';
const raised = DEFAULT_LIMITS[limit] + 1;
const lowered = DEFAULT_LIMITS[limit] - 1;

function setLimit(limit_name: keyof typeof DEFAULT_LIMITS, limit_value: number): ManageOperation {
  return { action: 'setup', op: 'set_limit', limit_name, limit_value };
}

async function installFor(dataDir: string) {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, ENGINE_DEFAULT_HOST, () => {
      const address = probe.address();
      probe.close((error) => {
        if (error || !address || typeof address === 'string') {
          reject(error ?? new Error('Expected a TCP port'));
          return;
        }
        resolve(address.port);
      });
    });
  });
  return resolveInstall({ dataDir, port }, { platform: 'darwin', home: dataDir, env: {} });
}

interface WriteTrace {
  readonly replaced: string[];
  interrupted?: string;
  signal?: NodeJS.Signals | null;
}

async function withDaemon<T>(
  config: ChildConfig,
  run: (
    ready: Extract<ChildMessage, { event: 'ready' }>,
    failedReplacements: string[],
    trace: WriteTrace,
  ) => Promise<T>,
): Promise<T> {
  const entry = fileURLToPath(new URL('./engine-settings-fault-child.ts', import.meta.url));
  const child = spawn(process.execPath, [entry, JSON.stringify(config)], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const ready = Promise.withResolvers<Extract<ChildMessage, { event: 'ready' }>>();
  const failedReplacements: string[] = [];
  const trace: WriteTrace = { replaced: [] };
  let diagnostics = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (text: string) => {
    diagnostics += text;
  });
  child.on('message', (message: ChildMessage) => {
    if (message.event === 'ready') ready.resolve(message);
    if (message.event === 'replace-failed') failedReplacements.push(message.holder);
    if (message.event === 'replaced') trace.replaced.push(message.holder);
    if (message.event === 'interrupt') {
      trace.interrupted = message.holder;
      child.kill('SIGKILL');
    }
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (_code, signal) => {
      trace.signal = signal;
      resolve();
    });
  });
  try {
    const listening = await Promise.race([
      ready.promise,
      exit.then(() => {
        throw new Error(`Fixture failed to start: ${diagnostics}`);
      }),
    ]);
    return await run(listening, failedReplacements, trace);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}

function manage(url: string, token: string, operation: ManageOperation, cookie?: string) {
  return endpoint(url, routes.manage, token, { operation, turn }, cookie);
}

async function statusBytes(url: string, cli: string) {
  const response = await endpoint(url, routes.status, cli);
  expect(response.ok).toBe(true);
  return response.text();
}

function reportedLimit(bytes: string, name: keyof typeof DEFAULT_LIMITS = limit) {
  const status = JSON.parse(bytes) as ManageResponse;
  if (status.status !== 'done' || status.action !== 'status') throw new Error('Expected status');
  return status.data.limits.find((entry) => entry.name === name)?.value;
}

async function holderBytes(dir: string) {
  return Promise.all(holders.map((holder) => readFile(join(dir, holder))));
}

async function expectFailedReplace(response: Response) {
  expect(response.ok).toBe(false);
  expect((await json<ApiErrorResponse>(response)).error.code).toBe('internal_error');
}

const cases: readonly {
  name: string;
  operation: ManageOperation;
  dashboard: boolean;
  replaces: readonly Holder[];
}[] = [
  {
    name: 'CLI limit and approved cap',
    operation: setLimit(limit, lowered),
    dashboard: false,
    replaces: ['policy.json', 'limits.yaml'],
  },
  {
    name: 'dashboard limit, approved cap and session',
    operation: setLimit(limit, lowered),
    dashboard: true,
    replaces: holders,
  },
  {
    name: 'dashboard limit and session',
    operation: setLimit('SURFACE_WAIT_BUDGET_MS', DEFAULT_LIMITS.SURFACE_WAIT_BUDGET_MS - 1),
    dashboard: true,
    replaces: ['limits.yaml', 'unlock.json'],
  },
  {
    name: 'dashboard policy and session',
    operation: { action: 'setup', op: 'set_policy', policy_prompt: 'Keep fixture notes Secure' },
    dashboard: true,
    replaces: ['policy.json', 'unlock.json'],
  },
];

async function acknowledgedBaseline() {
  return withTempDir('engine-settings-baseline-', async (dir) => {
    const install = await installFor(dir);
    return withDaemon({ install, now: 1 }, async ({ url, cli, dashboard }) => {
      const setup = await endpoint(url, routes.unlockVerifyPhrase, dashboard, {
        purpose: 'setup',
        phrase,
      });
      expect(setup.ok).toBe(true);
      const cookie = extractSessionCookie(setup.headers.get('set-cookie'));
      expect(cookie).toBeTruthy();
      const saved = await manage(url, cli, setLimit(limit, raised));
      expect((await json<ManageResponse>(saved)).status).toBe('done');
      return { cookie, holders: await holderBytes(dir) };
    });
  });
}

test('must-hold: a multi-holder change is saved whole or not at all', async () => {
  const baseline = await acknowledgedBaseline();
  const differences: string[] = [];
  for (const scenario of cases) {
    for (const failReplace of scenario.replaces) {
      await withTempDir('engine-settings-rollback-', async (dir) => {
        for (const [index, holder] of holders.entries()) {
          await writeFile(join(dir, holder), baseline.holders[index]!);
        }
        const install = await installFor(dir);
        const before = await withDaemon(
          { install, now: 2, failReplace },
          async ({ url, cli, dashboard }, faults) => {
            const status = await statusBytes(url, cli);
            expect(reportedLimit(status)).toBe(raised);
            const bearer = scenario.dashboard ? dashboard : cli;
            const cookie = scenario.dashboard ? baseline.cookie : undefined;
            await expectFailedReplace(await manage(url, bearer, scenario.operation, cookie));
            return { status, faults };
          },
        );
        expect(before.faults).toEqual([failReplace]);
        await withDaemon({ install, now: 2 }, async ({ url, cli }) => {
          const after = await statusBytes(url, cli);
          const bytes = await holderBytes(dir);
          const changed = holders.filter(
            (_, index) => !bytes[index]?.equals(baseline.holders[index]!),
          );
          const label = `${scenario.name}, failed ${failReplace}`;
          if (changed.length) differences.push(`${label}: changed ${changed.join(', ')}`);
          if (after !== before.status) {
            const valueBefore = reportedLimit(before.status);
            const valueAfter = reportedLimit(after);
            const detail =
              valueBefore === valueAfter
                ? ''
                : ` (raw Secure limit ${valueBefore} -> ${valueAfter})`;
            differences.push(`${label}: status changed${detail}`);
          }
        });
      });
    }
  }
  expect(differences).toEqual([]);
});

test('must-hold: the daemon takes a resolved install and refuses port zero', async () => {
  await withTempDir('engine-resolved-install-', async (dir) => {
    const install = await installFor(dir);
    await withDaemon({ install, now: 1 }, async ({ url }) => {
      expect(url).toBe(`http://${install.host}:${install.port}`);
      const health = await endpoint(url, routes.health);
      expect(await health.json()).toEqual({ status: 'ok' });
    });

    const failures: string[] = [];
    const { host: _host, ...withoutHost } = install;
    const { port: _port, ...withoutPort } = install;
    const cases = [
      { input: { ...install, port: 0 }, field: 'port', name: 'zero port' },
      { input: withoutPort, field: 'port', name: 'missing port' },
      { input: withoutHost, field: 'host', name: 'missing host' },
    ];
    for (const { input, field, name } of cases) {
      try {
        const engine = await startSecondStep(dir, {
          install: input as ReturnType<typeof resolveInstall>,
        });
        await engine.stop();
        failures.push(`${startEngineDaemon.name} accepted ${name}`);
      } catch (error) {
        const message = String(error);
        if (!message.toLowerCase().includes(field) || message.includes('EADDRINUSE')) {
          failures.push(`${name}: ${message}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

test('must-hold: a failed replacement removes its temporary file', async () => {
  await withTempDir('engine-settings-temp-', async (dir) => {
    const install = await installFor(dir);
    const holder = 'policy.json';
    const result = await withDaemon(
      { install, now: 1, failReplace: holder },
      async ({ url, cli }, faults) => {
        const before = (await readdir(dir)).sort();
        const response = await manage(url, cli, {
          action: 'setup',
          op: 'set_policy',
          policy_prompt: 'Fixture policy',
        });
        await expectFailedReplace(response);
        return { before, after: (await readdir(dir)).sort(), faults };
      },
    );
    expect(result.faults).toEqual([holder]);
    expect(result.after).toEqual(result.before);
  });
});

async function withAcknowledgedHolders<T>(
  baseline: Buffer[],
  run: (install: ChildConfig['install']) => Promise<T>,
): Promise<T> {
  return withTempDir('engine-settings-recovery-', async (dir) => {
    for (const [index, holder] of holders.entries()) {
      await writeFile(join(dir, holder), baseline[index]!);
    }
    return run(await installFor(dir));
  });
}

function readRestartedSettings(install: ChildConfig['install']) {
  return withDaemon({ install, now: 2 }, async ({ url, cli }) => ({
    status: await statusBytes(url, cli),
    holders: await holderBytes(install.dataDir),
  }));
}

test('must-hold: recovery preserves the last acknowledged settings', async () => {
  const baseline = await acknowledgedBaseline();
  const differences: string[] = [];
  for (const scenario of cases) {
    const request = ({ url, cli, dashboard }: Extract<ChildMessage, { event: 'ready' }>) =>
      manage(
        url,
        scenario.dashboard ? dashboard : cli,
        scenario.operation,
        scenario.dashboard ? baseline.cookie : undefined,
      );
    const compareHolders = (label: string, expected: Buffer[], actual: Buffer[]) => {
      for (const [index, holder] of holders.entries()) {
        if (!actual[index]?.equals(expected[index]!)) {
          differences.push(`${scenario.name}, ${label}: ${holder} changed`);
        }
      }
    };
    const { status, writeOrder } = await withAcknowledgedHolders(
      baseline.holders,
      async (install) => {
        const saved = await withDaemon(
          { install, now: 2, watchHolders: scenario.replaces },
          async (ready, _faults, trace) => {
            const status = await statusBytes(ready.url, ready.cli);
            expect(reportedLimit(status)).toBe(raised);
            const response = await request(ready);
            expect(response.ok).toBe(true);
            expect((await json<ManageResponse>(response)).status).toBe('done');
            return { status, holders: await holderBytes(install.dataDir), trace };
          },
        );
        expect(saved.trace.signal).toBe('SIGKILL');
        expect([...new Set(saved.trace.replaced)].sort()).toEqual([...scenario.replaces].sort());
        expect(saved.holders).not.toEqual(baseline.holders);
        const afterSuccess = await readRestartedSettings(install);
        compareHolders('after acknowledged success', saved.holders, afterSuccess.holders);
        const op = scenario.operation;
        if (op.action === 'setup' && op.op === 'set_limit') {
          expect(
            reportedLimit(afterSuccess.status, op.limit_name as keyof typeof DEFAULT_LIMITS),
          ).toBe(op.limit_value);
        }
        return { status: saved.status, writeOrder: saved.trace.replaced };
      },
    );

    const checkRecovery = async (label: string, install: ChildConfig['install']) => {
      const recovered = await readRestartedSettings(install);
      compareHolders(label, baseline.holders, recovered.holders);
      if (recovered.status !== status) {
        const value = reportedLimit(recovered.status);
        const detail = value === raised ? '' : ` (raw Secure limit ${raised} -> ${value})`;
        differences.push(`${scenario.name}, ${label}: status changed${detail}`);
      }
    };

    for (const failReplace of scenario.replaces) {
      for (const failRestore of scenario.replaces) {
        await withAcknowledgedHolders(baseline.holders, async (install) => {
          const faults = await withDaemon(
            { install, now: 2, failReplace, failRestore },
            async (ready, failed) => {
              await expectFailedReplace(await request(ready));
              return failed;
            },
          );
          // Recovery may leave all restores to the next start. If attempted here,
          // the selected restore remains unavailable for the life of this process.
          expect(faults[0]).toBe(failReplace);
          expect(faults.slice(1).every((holder) => holder === failRestore)).toBe(true);
          await checkRecovery(`replace ${failReplace}, restore ${failRestore}`, install);
        });
      }
    }

    for (const [index, holder] of writeOrder.slice(1).entries()) {
      const killAfterWrites = index + 1;
      await withAcknowledgedHolders(baseline.holders, async (install) => {
        const trace = await withDaemon(
          { install, now: 2, watchHolders: scenario.replaces, killAfterWrites },
          async (ready, _faults, writes) => {
            await expect(request(ready)).rejects.toThrow();
            return writes;
          },
        );
        expect(trace.replaced).toEqual(writeOrder.slice(0, killAfterWrites));
        expect(trace.interrupted).toBe(holder);
        expect(trace.signal).toBe('SIGKILL');
        await checkRecovery(`SIGKILL before ${holder}`, install);
      });
    }
  }
  expect(differences).toEqual([]);
});
