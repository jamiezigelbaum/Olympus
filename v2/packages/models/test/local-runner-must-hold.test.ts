import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS, type ModelSpec } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { LocalRunnerSupervisor } from '@olympus/models';

const spec: ModelSpec = {
  short_name: 'fixture-embed',
  provider: 'local',
  provider_model_id: 'fixture-embed',
  trust_kind: 'local',
  trust_label: 'on this computer',
  capabilities: {},
  quirks: { runner: 'embed-stdio' },
};

async function writeHelper(dir: string, noisy: boolean): Promise<string> {
  const helper = join(dir, 'embed-helper.mjs');
  await writeFile(
    helper,
    String.raw`
import { createInterface } from 'node:readline';

const noisy = ${noisy};
const line = (message) => process.stdout.write(message + '\n');
// JSON Text Sequence framing: ASCII record separator, JSON, then LF.
const reply = (message) => line('\x1e' + JSON.stringify(message));
if (noisy) {
  line('native library: initialized');
}
// Let both the current and framed readers reach the request/reply exchange.
line(JSON.stringify({ ready: true }));
reply({ ready: true });

const requests = createInterface({ input: process.stdin });
for await (const request of requests) {
  const { id, items } = JSON.parse(request);
  const value = Number(items[0].text);
  const vectors = Buffer.from(Float32Array.of(value).buffer).toString('base64');
  const result = { id, vectors, dimension: 1 };
  if (!noisy) {
    line(JSON.stringify(result));
  } else if (value === 1) {
    // A parseable log that resembles a reply for the outstanding request.
    const wrongVector = Buffer.from(Float32Array.of(0).buffer).toString('base64');
    line(JSON.stringify({ ...result, vectors: wrongVector }));
  } else {
    line(JSON.stringify({ id, error: 'native library: stray diagnostic' }));
  }
  reply(result);
}
`,
  );
  return helper;
}

function helperPids(helper: string): number[] {
  if (process.platform === 'linux') {
    const pids: number[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      try {
        const args = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0');
        if (args.at(-2) === helper) {
          pids.push(Number(entry));
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ESRCH' && code !== 'EACCES') {
          throw error;
        }
      }
    }
    return pids;
  }

  const listing = execFileSync('ps', ['-axww', '-o', 'pid=', '-o', 'command='], {
    encoding: 'utf8',
  });
  return listing
    .split('\n')
    .filter((line) => line.trimEnd().endsWith(` ${helper}`))
    .map((line) => Number(line.trimStart().split(/\s+/, 1)[0]));
}

async function withHelper(
  noisy: boolean,
  run: (supervisor: LocalRunnerSupervisor, helper: string) => Promise<void>,
): Promise<void> {
  await withTempDir('olympus-must-hold-runner-', async (dir) => {
    const helper = await writeHelper(dir, noisy);
    const supervisor = new LocalRunnerSupervisor({
      limits: DEFAULT_LIMITS,
      embedHelperCommand: [process.execPath, helper],
    });
    try {
      await run(supervisor, helper);
    } finally {
      try {
        await supervisor.stopAll();
      } finally {
        // Reap the fixture processes even when the supervisor loses track of them.
        for (const pid of helperPids(helper)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
              throw error;
            }
          }
        }
      }
    }
  });
}

async function embed(supervisor: LocalRunnerSupervisor, value: number) {
  const signal = AbortSignal.timeout(DEFAULT_LIMITS.MODEL_CONNECT_TIMEOUT_MS);
  const id = String(value);
  return supervisor.withRunner(spec, signal, async (handle) => {
    if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
      throw new Error('Expected the stdio embedding runner');
    }
    return handle.embed({ items: [{ id, text: id, task: 'document' }] }, signal);
  });
}

test('must-hold: concurrent first calls share one child and stop reaps it', async () => {
  await withHelper(false, async (supervisor, helper) => {
    // Fifty calls is the requested test workload.
    const calls = Array.from({ length: 50 }, (_, index) => embed(supervisor, index));
    await Promise.all(calls);
    const running = helperPids(helper).length;
    await supervisor.stop(spec);
    const afterStop = helperPids(helper).length;
    expect({ running, afterStop }).toEqual({ running: 1, afterStop: 0 });
  });
});

test('must-hold: unframed stdout cannot answer or fail an embed call', async () => {
  await withHelper(true, async (supervisor) => {
    const first = await embed(supervisor, 1);
    const second = embed(supervisor, 2);
    await expect(second).resolves.toEqual({
      vectors: [{ id: '2', vector: Float32Array.of(2), dim: 1 }],
    });
    expect(first).toEqual({ vectors: [{ id: '1', vector: Float32Array.of(1), dim: 1 }] });
  });
});
