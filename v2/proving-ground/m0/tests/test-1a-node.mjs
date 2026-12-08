/**
 * Node child-process driver for Test 1a Arm 2 (`node_bun_helper`).
 *
 * Receives JSON on stdin:
 *   { bunBin, helperScript, settings, items: [{ text, image? }] }
 * Spawns Bun running `lib/litert-stdio-helper.ts` as a child process over stdio,
 * embeds each item individually so per-item latency is measured, and prints a
 * JSON result object to stdout.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function peakRssMb() {
  const ruMb = process.resourceUsage().maxRSS / 1024;
  const curMb = process.memoryUsage().rss / (1024 * 1024);
  return Math.round(Math.max(ruMb, curMb) * 100) / 100;
}

async function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const tStart = nowMs();
  const child = spawn(input.bunBin, [input.helperScript, JSON.stringify(input.settings)], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  // The native library logs to stdout too ("INFO: Loaded OpenCL library" on GPU): read only protocol lines.
  const lines = (async function* () { for await (const l of rl) if (l.startsWith('{')) yield l; })();

  const readyLine = await lines.next();
  if (readyLine.done) {
    process.stdout.write(JSON.stringify({ ok: false, errorCode: 'helper_spawn_failed' }));
    process.exit(1);
  }
  const ready = JSON.parse(readyLine.value);
  if (!ready.ready) {
    process.stdout.write(JSON.stringify({ ok: false, errorCode: 'helper_spawn_failed' }));
    child.kill('SIGKILL');
    process.exit(1);
  }
  const loadMs = nowMs() - tStart;

  const outputs = [];
  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    const t0 = nowMs();
    child.stdin.write(`${JSON.stringify({ id: i + 1, items: [item] })}\n`);
    const respLine = await lines.next();
    const dt = nowMs() - t0;
    if (respLine.done) {
      outputs.push({ ok: false, embedMs: dt, errorCode: 'helper_protocol_error' });
      break;
    }
    const resp = JSON.parse(respLine.value);
    if (resp.error || !resp.vectors) {
      outputs.push({ ok: false, embedMs: dt, errorCode: 'helper_protocol_error' });
    } else {
      outputs.push({ ok: true, embedMs: dt, dimension: resp.dimension, vectorsB64: resp.vectors });
    }
  }

  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));

  process.stdout.write(
    JSON.stringify({
      ok: true,
      device: ready.device || 'cpu',
      vision: Boolean(ready.vision),
      loadMs: Math.round(loadMs * 100) / 100,
      peakRssMb: peakRssMb(),
      outputs,
    }),
  );
}

main().catch(() => {
  process.stdout.write(JSON.stringify({ ok: false, errorCode: 'unexpected_error' }));
  process.exit(1);
});
