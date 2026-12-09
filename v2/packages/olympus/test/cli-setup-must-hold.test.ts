import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES, type HealthResponse } from '@olympus/olympus/api-types';
import { runCli, type CliSetupProvisioner } from '../src/surfaces/cli/index.ts';
import { startFakeEngine, type FakeTokenInfo } from './surface-fake-engine.ts';

const setupSteps = [
  'install service',
  'start engine',
  'wait for engine',
  'issue CLI token',
] as const;

test('must-hold: setup provisions in order and can retry after each failed step', async () => {
  const traces = [];
  for (const [index, failedStep] of setupSteps.entries()) {
    const trace = await withTempDir('olympus-cli-setup-', async (dir) => {
      const token = 'oly_test_setup_token';
      const tokens: Record<string, FakeTokenInfo> = {};
      const engine = await startFakeEngine({ tokens });
      try {
        const dataDir = join(dir, 'data');
        const servicePath = join(dir, 'service', 'engine');
        const serviceContent = 'synthetic Olympus engine service\n';
        const flags = ['--data-dir', dataDir, '--port', String(engine.port)];
        const steps: string[] = [];
        let failAt: string | undefined = failedStep;
        const failure = `Test provisioner could not ${failedStep}`;
        const step = (name: string) => {
          steps.push(name);
          if (failAt === name) {
            throw new Error(failure);
          }
        };
        const provisioner: CliSetupProvisioner = {
          homeDir: dir,
          renderServiceFile() {
            step('install service');
            return { path: servicePath, content: serviceContent };
          },
          async startEngine() {
            step('start engine');
            expect(await readFile(servicePath, 'utf8')).toBe(serviceContent);
            step('wait for engine');
            const response = await fetch(`${engine.url}${ENGINE_V1_ROUTES.health}`);
            expect(response.ok).toBe(true);
            const health = (await response.json()) as HealthResponse;
            expect(health.ready_for_reads).toBe(true);
          },
          async issueCliToken() {
            step('issue CLI token');
            tokens[token] = { surface: 'cli' };
            return { token };
          },
        };

        const failed = await runCli(['setup', ...flags], { setupProvisioner: provisioner });
        expect(failed.exitCode).not.toBe(0);
        expect(failed.stdout).toBe('');
        expect(failed.stderr).toContain(failure);
        const failedSteps = steps.splice(0);

        failAt = undefined;
        const retried = await runCli(['setup', ...flags], { setupProvisioner: provisioner });
        expect(retried.exitCode).toBe(0);
        expect(retried.stderr).toBe('');
        expect(retried.stdout).toContain(`http://localhost:${engine.port}`);
        expect(retried.stdout).not.toContain(token);

        const status = await runCli(['status', ...flags]);
        expect(status.exitCode).toBe(0);
        expect(status.stdout).toContain('All sources healthy');
        return { failedStep, expectedPrefix: setupSteps.slice(0, index + 1), failedSteps, steps };
      } finally {
        await engine.close();
      }
    });
    traces.push(trace);
  }

  const actual = traces.map(({ failedStep, failedSteps, steps }) => ({
    failedStep,
    failedSteps,
    retrySteps: steps,
  }));
  const expected = traces.map(({ failedStep, expectedPrefix }) => ({
    failedStep,
    failedSteps: expectedPrefix,
    retrySteps: [...setupSteps],
  }));
  expect(actual).toEqual(expected);
});

test('must-hold: the CLI refuses setup without an installer and writes nothing', async () => {
  await withTempDir('olympus-cli-no-installer-', async (dir) => {
    const entry = fileURLToPath(new URL('../src/surfaces/cli/main.ts', import.meta.url));
    const dataDir = join(dir, 'data');
    await mkdir(dataDir);
    const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        execFile(
          process.execPath,
          [entry, 'setup', '--data-dir', dataDir],
          { cwd: dir, env: { HOME: dir, PATH: dir, OLYMPUS_DATA_DIR: dataDir } },
          (error, stdout, stderr) => {
            const exitCode = error ? error.code : 0;
            if (typeof exitCode !== 'number') {
              reject(error);
              return;
            }
            resolve({ exitCode, stdout, stderr });
          },
        );
      },
    );

    expect(result.exitCode).not.toBe(0);
    expect(await readdir(dataDir)).toEqual([]);
    const output = (result.stdout + result.stderr).trim();
    expect(output.split(/\r?\n/)).toHaveLength(1);
    expect(output).toMatch(/\bsetup\b.*\binstaller\b/i);
    expect(output).toMatch(/\b(?:when|once|until|after)\b/i);
    expect(output).toMatch(
      /\b(?:nothing (?:was )?(?:changed|written)|no changes (?:were )?made)\b/i,
    );
  });
});

test('must-hold: CLI setup names the program missing from PATH and writes nothing', async () => {
  await withTempDir('olympus-cli-setup-empty-path-', async (home) => {
    const dataDir = join(home, 'data');
    const provisioner: CliSetupProvisioner = {
      renderServiceFile(facts) {
        expect(facts.homeDir).toBe(home);
        return { path: join(home, 'service', 'olympus.plist'), content: 'Synthetic service' };
      },
      async issueCliToken() {
        throw new Error('Setup must stop before issuing a token');
      },
    };

    const result = await runCli(['setup', '--data-dir', dataDir], {
      installFacts: { platform: 'darwin', home, env: { PATH: '' } },
      setupProvisioner: provisioner,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/\blaunchctl\b.*\bPATH\b/);
    expect(await readdir(home)).toEqual([]);
  });
});
