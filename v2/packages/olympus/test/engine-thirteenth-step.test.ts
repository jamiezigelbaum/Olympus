// must-hold: engine logs no error text — composed Bun daemon, loopback HTTP and SIGTERM.
// must-hold: every ordered stop step may fail — stop() on a composed Bun daemon.

import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { ENGINE_STOP_STEPS } from '../src/engine/daemon.ts';
import { ENGINE_LOG_CODES, type EngineLogCode } from '../src/engine/log.ts';
import { logFaults, logNeedles } from './engine-log-faults.ts';

const fixture = fileURLToPath(new URL('./engine-thirteenth-step-child.ts', import.meta.url));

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
