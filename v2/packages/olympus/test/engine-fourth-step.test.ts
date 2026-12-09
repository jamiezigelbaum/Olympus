// Class test doors: the exported daemon start and GET /v1/health test install resolution.
// POST /v1/manage tests failed-rename cleanup on a composed loopback process.
import { readdir } from 'node:fs/promises';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { type ApiErrorResponse, ENGINE_V1_ROUTES as routes } from '../src/engine/api-types.ts';
import { startEngineDaemon } from '../src/engine/index.ts';
import type { resolveInstall } from '../src/install-defaults.ts';
import { startSecondStep } from './engine-second-step-fixture.ts';
import { withSettingsDaemon } from './engine-settings-process.ts';
import { allocateTestInstall } from './engine-test-helpers.ts';
import { endpoint, json, turn } from './engine-wall-fixture.ts';

test('must-hold: the daemon takes a resolved install and refuses port zero', async () => {
  await withTempDir('engine-resolved-install-', async (dir) => {
    const install = await allocateTestInstall(dir);
    await withSettingsDaemon({ install, now: 1 }, async ({ url }) => {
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
          install: input as unknown as ReturnType<typeof resolveInstall>,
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
    const install = await allocateTestInstall(dir);
    const holder = 'policy.json';
    const result = await withSettingsDaemon(
      { install, now: 1, fault: { index: 0, mode: 'fail' } },
      async ({ url, cli }, trace) => {
        const before = (await readdir(dir)).sort();
        const response = await endpoint(url, routes.manage, cli, {
          turn,
          operation: { action: 'setup', op: 'set_policy', policy_prompt: 'Fixture policy' },
        });
        expect(response.ok).toBe(false);
        expect((await json<ApiErrorResponse>(response)).error.code).toBe('internal_error');
        return { before, after: (await readdir(dir)).sort(), trace };
      },
    );
    expect(result.trace.writes).toEqual([holder]);
    expect(result.after).toEqual(result.before);
  });
});
