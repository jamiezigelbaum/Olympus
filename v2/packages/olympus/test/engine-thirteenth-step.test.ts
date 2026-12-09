// must-hold: a holder is a regular file with its whole shape — startEngineDaemon and HTTP health.
// must-hold: engine logs no error text — composed Bun daemon, loopback HTTP and SIGTERM.
// must-hold: every ordered stop step may fail — stop() on a composed Bun daemon.

import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES as routes } from '../src/engine/api-types.ts';
import { ENGINE_STOP_STEPS } from '../src/engine/daemon.ts';
import { ENGINE_LOG_CODES, type EngineLogCode } from '../src/engine/log.ts';
import { logFaults, logNeedles } from './engine-log-faults.ts';
import { allocateTestInstall } from './engine-test-helpers.ts';
import { startSecondStep } from './engine-second-step-fixture.ts';
import { endpoint } from './engine-wall-fixture.ts';

const fixture = fileURLToPath(new URL('./engine-thirteenth-step-child.ts', import.meta.url));

const holders = {
  'unlock.json': {
    version: 1,
    passkeys: [
      {
        credential_id: 'sample-credential',
        rp_id: 'localhost',
        public_key: 'sample-public-key',
        counter: 0,
        label: 'Sample passkey',
        created_at: 1,
        last_used_at: null,
      },
    ],
    phrase: { salt_b64u: 'sample-salt', hash_b64u: 'sample-hash', created_at: 1 },
    sessions: [
      {
        id_hash: 'aa',
        method: 'phrase',
        created_at: 1,
        expires_at: 2,
        last_touch_at: 1,
        fresh_touch_expires_at: 2,
      },
    ],
    links: [
      {
        token_hash: 'bb',
        target_path: '/sample',
        requires_fresh_touch: false,
        expires_at: 2,
      },
    ],
  },
  'policy.json': {
    version: 1,
    policy_prompt: '',
    secure_send_mode: 'ask_me_first',
    owner_direct_send_target: null,
    spending_caps_microusd: { sample: 1 },
    approved_limit_raises: {},
    updated_at: 1,
  },
  'limits.yaml': {
    DB_BUSY_TIMEOUT_MS: DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS,
    SURFACE_WAIT_BUDGET_MS: DEFAULT_LIMITS.SURFACE_WAIT_BUDGET_MS,
  },
};

type HolderCase = {
  name: string;
  starts: boolean;
  place: (file: string) => Promise<unknown>;
};

function regularFile(name: string, text: string, starts = false): HolderCase {
  return { name, starts, place: (file) => writeFile(file, text) };
}

function* shapeMutations(
  holder: object,
  path = '',
  keysOptional = false,
): Generator<[string, object, boolean]> {
  for (const [key, value] of Object.entries(holder)) {
    const field = path ? `${path}.${key}` : key;
    if (!Array.isArray(holder)) {
      const remaining = { ...holder } as Record<string, unknown>;
      delete remaining[key];
      yield [`remove ${field}`, remaining, keysOptional];
    }
    const wrongType = typeof value === 'boolean' ? 'false' : false;
    const mutations: Iterable<[string, unknown, boolean]> =
      value !== null && typeof value === 'object'
        ? shapeMutations(value, field, field === 'spending_caps_microusd')
        : [];
    for (const [name, replacement, starts] of [
      [`wrong type at ${field}`, wrongType, false] as const,
      ...mutations,
    ]) {
      const mutated = structuredClone(holder);
      Reflect.set(mutated, key, replacement);
      yield [name, mutated, starts];
    }
  }
}

function holderCases(valid: object, yaml: boolean): HolderCase[] {
  const validText = JSON.stringify(valid);
  const timestamp = new Date(0).toISOString();
  const date = timestamp.slice(0, timestamp.indexOf('T'));
  return [
    { name: 'absent', starts: true, place: async () => {} },
    regularFile('valid mapping', validText, true),
    { name: 'directory', starts: false, place: (file) => mkdir(file) },
    {
      name: 'link to valid file',
      starts: false,
      async place(file) {
        const target = file + '.target';
        await writeFile(target, validText);
        await symlink(target, file);
      },
    },
    {
      name: 'dangling link',
      starts: false,
      place: (file) => symlink(file + '.missing', file),
    },
    regularFile('empty', ''),
    regularFile('whitespace', ' \n'),
    regularFile('null', 'null'),
    regularFile('true', 'true'),
    regularFile('false', 'false'),
    regularFile('number', '1'),
    regularFile('string', '"fixture"'),
    regularFile('date-like scalar', yaml ? date : JSON.stringify(date)),
    regularFile('list', '[]'),
    regularFile('empty mapping', '{}', yaml),
    regularFile('unknown key', JSON.stringify({ ...valid, unexpected: true })),
    regularFile('cut-off', validText.slice(0, -1)),
    ...[...shapeMutations(valid, '', yaml)].map(([name, value, starts]) =>
      regularFile(name, JSON.stringify(value), starts),
    ),
  ];
}

test('must-hold: a holder is a regular file with its whole shape', async () => {
  const findings: string[] = [];
  await Promise.all(
    Object.entries(holders).map(async ([file, valid]) => {
      const holder = file.split('.')[0];
      for (const { name, starts, place } of holderCases(valid, file === 'limits.yaml')) {
        await withTempDir('engine-holder-shape-', async (dir) => {
          await place(join(dir, file));
          const install = await allocateTestInstall(dir);
          const result = await startSecondStep(dir, { install }).then(
            (engine) => ({ engine }),
            (error: unknown) => ({ error }),
          );
          const label = `${file} / ${name}`;
          if ('engine' in result) {
            try {
              const health = await endpoint(result.engine.url, routes.health);
              await health.text();
              if (!starts)
                findings.push(`${label}: daemon started and returned HTTP ${health.status}`);
              else if (!health.ok) findings.push(`${label}: daemon did not serve health`);
            } finally {
              await result.engine.stop();
            }
          } else if (starts) {
            findings.push(`${label}: daemon refused valid startup: ${String(result.error)}`);
          } else {
            const code = (result.error as { code?: unknown } | null)?.code;
            if (code !== `damaged_${holder}_holder`) {
              findings.push(`${label}: expected damaged_${holder}_holder, got ${String(code)}`);
            }
            const health = await endpoint(
              `http://${install.host}:${install.port}`,
              routes.health,
            ).catch(() => undefined);
            if (health) {
              await health.text();
              findings.push(`${label}: refused startup still served HTTP ${health.status}`);
            }
          }
        });
      }
    }),
  );
  expect(findings).toEqual([]);
});

async function runFixture(mode: string, ...args: string[]) {
  return withTempDir('engine-thirteenth-step-', async (dir) => {
    return promisify(execFile)(process.execPath, [fixture, dir, mode, ...args], {
      timeout: DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
  });
}

const modesByCode = {
  engine_startup_failed: 'startup',
  background_start_failed: 'background start',
  route_unexpected_error: 'route',
  session_renewal_failed: 'session renewal',
  http_send_failed: 'HTTP send',
  http_fallback_send_failed: 'HTTP fallback',
  policy_approval_reconcile_failed: 'approval reconcile',
  restart_request_failed: 'restart request',
  restart_shutdown_failed: 'restart shutdown',
  signal_shutdown_failed: 'signal shutdown',
} satisfies Record<EngineLogCode, string>;

const directFaultClasses: Partial<Record<keyof typeof logFaults, string>> = {
  error: 'Error',
  invalidClass: 'Error',
  subclass: 'NamedFault',
};

async function checkLogFault(code: EngineLogCode, fault: keyof typeof logFaults) {
  const mode = modesByCode[code];
  const label = `${code} / ${fault}`;
  const findings: string[] = [];
  let stdout: string;
  let stderr: string;
  try {
    ({ stdout, stderr } = await runFixture(mode, fault));
  } catch (error) {
    const childError = error as { code?: unknown; stdout?: string; stderr?: string };
    findings.push(`${label}: daemon fixture exited with ${String(childError.code)}`);
    stdout = childError.stdout ?? '';
    stderr = childError.stderr ?? '';
  }
  expect(stdout.split('\n')).toContain(`fixture fault reached: ${mode}`);
  const output = stdout + '\n' + stderr;
  if (!new RegExp(`\\b${code}\\b`).test(output)) {
    findings.push(`${label}: expected log code was absent`);
  }
  const expectedClass = directFaultClasses[fault];
  if (code === 'route_unexpected_error' && expectedClass) {
    const header = output.split('\n').find((line) => line.includes(code));
    if (!header || !new RegExp(`\\b${expectedClass}\\b`).test(header)) {
      findings.push(`${label}: expected constructor class ${expectedClass}`);
    }
  }
  for (const canary of logNeedles) {
    if (output.includes(canary)) findings.push(`${label}: leaked ${canary}`);
  }
  return findings;
}

async function hasRealEngineFrame(output: string): Promise<boolean> {
  const engineDir = new URL('../src/engine/', import.meta.url);
  const shipped = (await readdir(engineDir)).map((file) => fileURLToPath(new URL(file, engineDir)));
  for (const line of output.split('\n')) {
    const frame = /^(?:at )?((?:[\w.-]+\/)*[\w.-]+\.ts):(\d+):(\d+)$/.exec(line.trim());
    if (!frame) continue;
    const [, file, row, column] = frame;
    if (!file || !row || !column) continue;
    const shippedPath = shipped.find((path) => path.endsWith('/' + file));
    if (!shippedPath) continue;
    const source = await readFile(shippedPath, 'utf8');
    const sourceLine = source.split('\n')[Number(row) - 1];
    if (sourceLine?.trim() && Number(column) > 0) return true;
  }
  return false;
}

test('must-hold: engine logs no error text', async () => {
  expect([...ENGINE_LOG_CODES].sort()).toEqual(Object.keys(modesByCode).sort());
  const findingsByCode = await Promise.all(
    ENGINE_LOG_CODES.map(async (code) => {
      const findings: string[] = [];
      for (const fault of Object.keys(logFaults) as (keyof typeof logFaults)[]) {
        findings.push(...(await checkLogFault(code, fault)));
      }
      return findings;
    }),
  );
  const findings = findingsByCode.flat();
  const actual = await runFixture('real engine throw');
  const output = actual.stdout + '\n' + actual.stderr;
  expect(output).toContain('engine_startup_failed');
  if (!(await hasRealEngineFrame(output))) {
    findings.push('real startup throw: no relative engine source path with line and column');
  }
  expect(findings).toEqual([]);
});

test('must-hold: every ordered stop step may fail', async () => {
  const order = ENGINE_STOP_STEPS.map(({ id }) => id);
  expect(order.length).toBeGreaterThan(0);
  expect(new Set(order).size).toBe(order.length);
  const cases = [[], ...order.map((step) => [step]), order];
  for (const faults of cases) {
    const { stdout } = await runFixture('stop', ...faults);
    const result = JSON.parse(stdout) as { observed: string[]; faults: string[] };
    expect(result.observed).toEqual(order);
    expect(result.faults).toEqual(faults);
  }
});
