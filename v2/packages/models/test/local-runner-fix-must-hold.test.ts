import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_LIMITS, type ModelSpec } from '@olympus/memory-core';
import { LocalRunnerSupervisor } from '@olympus/models';
import { expect, test, withTempDir } from '../../../testkit.ts';

const shippedHelperUrl = new URL('../src/local-runner/embed-helper.ts', import.meta.url);
const shippedHelper = fileURLToPath(shippedHelperUrl);
const runProcess = promisify(execFile);

const llamaSpec: ModelSpec = {
  short_name: 'fixture-llama',
  provider: 'local',
  provider_model_id: 'fixture-llama',
  trust_kind: 'local',
  trust_label: 'on this computer',
  capabilities: {},
  quirks: { runner: 'llama-server' },
};

test('must-hold: startup health checks use the configured poll interval', async () => {
  await withTempDir('olympus-runner-poll-', async (dir) => {
    const script = join(dir, 'server.mjs');
    const launcher = join(dir, 'launcher');
    const modelPath = join(dir, 'weights.gguf');
    await writeFile(modelPath, 'fixture weights');
    await writeFile(
      script,
      `
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
let checks = 0;
Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch(request) {
    if (new URL(request.url).pathname !== '/health') {
      return new Response(null, { status: 404 });
    }
    checks += 1;
    return new Response(null, { status: checks === 1 ? 503 : 200 });
  },
});
`,
    );
    await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    await chmod(launcher, 0o700);

    // A server that needs two probes must start even when the connect budget
    // is only one default polling interval.
    const supervisor = new LocalRunnerSupervisor({
      limits: {
        ...DEFAULT_LIMITS,
        MODEL_CONNECT_TIMEOUT_MS: DEFAULT_LIMITS.LOCAL_MODEL_START_POLL_MS,
        LOCAL_MODEL_START_POLL_MS: 1,
      },
      llamaServerBin: launcher,
      modelPathResolver: () => modelPath,
    });

    try {
      const startup = supervisor.withRunner(llamaSpec, undefined, async (handle) => handle.kind);
      await expect(startup).resolves.toBe('llama-server');
    } finally {
      await supervisor.stopAll();
    }
  });
});

async function probeShippedHelper(dir: string, useDefaultCommand: boolean) {
  const modelPath = join(dir, 'fixture.litertlm');
  const preload = join(dir, 'observe.ts');
  const receipt = join(dir, 'started.json');
  const driver = join(dir, 'driver.ts');
  await writeFile(modelPath, 'fixture weights with no native library beside them');

  // Observe the actual Bun entrypoint without replacing the helper.
  await writeFile(
    preload,
    `
import { writeFileSync } from 'node:fs';

if (process.argv[1] === ${JSON.stringify(shippedHelper)}) {
  writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ pid: process.pid }));
}
`,
  );

  await writeFile(
    driver,
    `
import { existsSync, readFileSync } from 'node:fs';
import { DEFAULT_LIMITS, isModelCallError } from ${JSON.stringify(
      import.meta.resolve('@olympus/memory-core'),
    )};
import { loadModelsRegistry, LocalRunnerSupervisor } from ${JSON.stringify(
      import.meta.resolve('@olympus/models'),
    )};

const registry = await loadModelsRegistry();
const [spec] = registry.jobs.embed;
const supervisor = new LocalRunnerSupervisor({
  limits: DEFAULT_LIMITS,
  getFreeRamBytes: () => Number.MAX_SAFE_INTEGER,
  modelPathResolver: () => ${JSON.stringify(modelPath)},
  ...(${useDefaultCommand} ? {} : {
    embedHelperCommand: [process.execPath, ${JSON.stringify(shippedHelper)}],
  }),
});
try {
  const result = await supervisor.withRunner(spec, undefined, async (handle) => handle.kind);
  console.log(JSON.stringify({ kind: result }));
} catch (error) {
  if (!isModelCallError(error)) {
    throw error;
  }
  let childAlive;
  if (existsSync(${JSON.stringify(receipt)})) {
    const { pid } = JSON.parse(readFileSync(${JSON.stringify(receipt)}, 'utf8'));
    try {
      process.kill(pid, 0);
      childAlive = true;
    } catch (error) {
      if (error.code !== 'ESRCH') {
        throw error;
      }
      childAlive = false;
    }
  }
  console.log(JSON.stringify({ kind: error.kind, reason: error.message, childAlive }));
} finally {
  await supervisor.stopAll();
}
`,
  );

  const { stdout } = await runProcess(process.execPath, [driver], {
    cwd: dir,
    env: { BUN_OPTIONS: `--preload=${preload}` },
    timeout: DEFAULT_LIMITS.MODEL_CONNECT_TIMEOUT_MS,
  });
  const result = JSON.parse(stdout) as { kind: string; reason?: string; childAlive?: boolean };
  return { result, receipt };
}

test('must-hold: default embed entry starts the shipped Bun helper', async () => {
  await withTempDir('olympus-default-embed-', async (dir) => {
    const { result, receipt } = await probeShippedHelper(dir, true);
    expect(existsSync(receipt)).toBe(true);
    expect(['embed-stdio', 'unavailable']).toContain(result.kind);
  });
});

test('must-hold: missing library reports a framed fatal and reaps the child', async () => {
  await withTempDir('olympus-missing-embed-library-', async (dir) => {
    const { result } = await probeShippedHelper(dir, false);
    expect(result.kind).toBe('unavailable');
    expect(result.reason).toMatch(/fatal: .*librar/i);

    expect(result.childAlive).toBe(false);
  });
});
