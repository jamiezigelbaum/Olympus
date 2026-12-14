import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDir } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import type { PracticeAsk, ToolName } from '../../archive/asks.ts';
import { generateTestArchive } from './archive-fixture.ts';
import type { CanaryEntry } from '../../archive/world.ts';
import { MILESTONE_TARGETS, type MilestoneRecord, type TargetSpec } from '../record.ts';
import { buildPracticeStub } from './practice-replies.ts';
import { startStubEngine } from './stub-engine.ts';

export const grader = join(import.meta.dir, '..');
export const checkoutCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: grader,
  encoding: 'utf8',
}).trim();
export const runProgram = join(grader, 'run.ts');
export const proxyProgram = join(grader, 'proxy.ts');
export const millisecondsPerSecond = 1000; // number-ok: unit conversion
const token = 'made-up-grader-token';
export const limits = {
  PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 1,
  PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 100, // number-ok: fixture engine response size
};

const nonEphemeralBase = 20000; // number-ok: below Linux 32768 and macOS 49152 ephemeral port ranges
const nonEphemeralSpan = 11000; // number-ok: 20000..30999 stays outside OS ephemeral port allocation
const pidSpreadPrime = 97; // number-ok: spread parallel test processes across the non-ephemeral range
let nextNonEphemeralOffset = (process.pid * pidSpreadPrime) % nonEphemeralSpan;

async function reserveNonEphemeralPort(): Promise<number> {
  for (let attempt = 0; attempt < nonEphemeralSpan; attempt++) {
    const port = nonEphemeralBase + (nextNonEphemeralOffset++ % nonEphemeralSpan);
    try {
      const lease = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() });
      const reserved = lease.port!;
      await lease.stop(true);
      return reserved;
    } catch {
      // Port already bound by another process; probe the next non-ephemeral port.
    }
  }
  throw new Error('exhausted non-ephemeral test port range');
}

export async function modelListeners(file: string, upstreamUrl: string) {
  const entries = await Promise.all(
    (['private', 'secure'] as const).map(async (kind) => {
      const port = await reserveNonEphemeralPort();
      return [kind, { listen_port: port, upstream_url: upstreamUrl }] as const;
    }),
  );
  await writeJson(file, Object.fromEntries(entries));
  return Object.fromEntries(
    entries.map(([kind, { listen_port }]) => [kind, 'http://127.0.0.1:' + listen_port]),
  ) as Record<'private' | 'secure', string>;
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await Bun.write(path, JSON.stringify(value) + '\n');
}

export async function cli(program: string, args: readonly string[], env = process.env) {
  const child = Bun.spawn([process.env.OLYMPUS_V2_BUN ?? process.execPath, program, ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);
  assert.equal(child.signalCode, null, stderr);
  return { code, stderr };
}

export const rssSpec = MILESTONE_TARGETS.find((row) => row.id === 'P13')!;
export function rssSamples(count = rssSpec.min_samples, window = rssSpec.min_window_sec!) {
  return Array.from({ length: count }, (_, i) => ({
    ts_ms: i === count - 1 ? window * millisecondsPerSecond : i,
    rss_mb: 1,
  }));
}

export function transcriptFor(asks: readonly PracticeAsk[]) {
  const calls: { ask_id: string; tool_calls: ToolName[] }[] = [];
  for (const ask of asks) {
    calls.push({ ask_id: ask.id, tool_calls: [ask.expected_first_tool] });
    if (ask.follow_up) {
      calls.push({
        ask_id: ask.id + ':followup',
        tool_calls: [ask.follow_up.expected_first_tool],
      });
    }
  }
  return calls;
}

const archiveNames = ['asks.practice.json', 'manifest.json', 'canaries.json'] as const;
type ArchivePapers = Record<(typeof archiveNames)[number], string>;

export async function readArchivePapers(archive: string): Promise<ArchivePapers> {
  const papers = {} as ArchivePapers;
  for (const name of archiveNames) papers[name] = await Bun.file(join(archive, name)).text();
  return papers;
}

export async function makeRunFixture(archive: string | ArchivePapers) {
  const work = await makeTempDir('olympus-lh-run-');
  const runDir = join(work.dir, 'run');
  await mkdir(runDir);
  const path = (name: string) => join(runDir, name);
  const runId = crypto.randomUUID();
  const papers = path('archive');
  await mkdir(papers);
  const documents = typeof archive === 'string' ? await readArchivePapers(archive) : archive;
  for (const name of archiveNames) await Bun.write(join(papers, name), documents[name]);
  const asksFile = join(papers, 'asks.practice.json');
  const manifestFile = join(papers, 'manifest.json');
  const canariesFile = join(papers, 'canaries.json');
  const askDoc: { schema_version: number; asks: PracticeAsk[] } = await Bun.file(asksFile).json();
  const manifest: { item_texts: Record<string, string> } = await Bun.file(manifestFile).json();
  const canaryDoc: { canaries: CanaryEntry[] } = await Bun.file(canariesFile).json();
  const tokenFile = path('token');
  await Bun.write(tokenFile, token);
  const rssFile = path('rss-log.json');
  const ceilingsFile = path('ceilings.json');
  const transcriptFile = path('transcript.json');
  const p10File = path('p10.json');
  const outputDir = path('output');
  const logFile = join(outputDir, 'proxy.log');
  const modelFile = path('models.json');
  const evidenceFile = path('target-evidence.json');
  const protectedFile = path('protected-files.txt');
  const outFile = join(outputDir, 'record.json');
  const runFile = path('run.json');
  const p10 = {
    id: 'P10',
    status: 'pass',
    test_file: 'made-up-store-receipt.json',
    detail: 'fixture receipt for the grader; this test does not prove P10',
    run_at: new Date(0).toISOString(),
  };
  await writeJson(evidenceFile, { targets: [] });
  await writeJson(rssFile, rssSamples());
  await writeJson(ceilingsFile, {});
  await writeJson(p10File, p10);
  const source = 'v2/proving-ground/fixture.ts';
  await mkdir(join(work.dir, 'v2/proving-ground'), { recursive: true });
  await Bun.write(path(source), 'export {};\n');
  await Bun.write(protectedFile, source + '\n');
  const replies: ReturnType<typeof buildPracticeStub>['replies'] = {};
  const pagedReplies: typeof replies = {};
  const stub = await startStubEngine({ token, limits, replies, pagedReplies });
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json({ text: 'clean upstream reply' }),
  });
  const listeners = await modelListeners(modelFile, upstream.url.origin);
  let legacy = false;
  const sendCleanModelRequest = async () => {
    const response = await fetch(listeners.private, {
      method: 'POST',
      headers: { connection: 'close' },
      body: 'clean control',
    });
    assert.ok(response.ok);
    await response.text();
  };
  let beforeEngine: (request: Request) => Promise<Response | void> = async (request) => {
    if (!legacy && new URL(request.url).pathname === ENGINE_V1_ROUTES.verbAnswer) {
      await sendCleanModelRequest();
    }
  };
  type ForwardBody = { input: object; turn: { session_id: string } };
  let inspectForward:
    | ((
        path: string,
        body: ForwardBody,
        send: (value: unknown) => Promise<Response>,
      ) => Promise<Response>)
    | undefined;
  const engine = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const response = await beforeEngine(request.clone());
      if (response) return response;
      const route = new URL(request.url).pathname;
      const url = new URL(route, stub.url);
      if (inspectForward && request.body) {
        const headers = new Headers(request.headers);
        headers.delete('content-length');
        return inspectForward(route, (await request.json()) as ForwardBody, (value) =>
          fetch(url, { method: request.method, headers, body: JSON.stringify(value) }),
        );
      }
      return fetch(url, {
        method: request.method,
        headers: request.headers,
        body: request.body ? await request.arrayBuffer() : undefined,
      });
    },
  });
  // Keep the new door's wire names here. The brief specifies the contents,
  // but leaves the JSON field names and fixture evidence handoff to the lane.
  const config = {
    run_id: runId,
    engine_url: engine.url.origin,
    token_file: tokenFile,
    secure_token_file: tokenFile,
    archive_dir: papers,
    output_dir: outputDir,
    models_file: modelFile,
    transcript_file: transcriptFile,
    rss_log: rssFile,
    ceilings_file: ceilingsFile,
    p10_result: p10File,
    target_evidence: evidenceFile,
  };
  const legacyArgs = (args: readonly string[] = []) => [
    '--engine',
    config.engine_url,
    '--token-file',
    tokenFile,
    '--secure-token-file',
    tokenFile,
    '--asks',
    asksFile,
    '--out',
    outFile,
    '--rss-log',
    rssFile,
    '--long-file-lines',
    '400', // number-ok: required by the retired CLI
    '--ceilings-file',
    ceilingsFile,
    '--transcript',
    transcriptFile,
    '--p10-result',
    p10File,
    '--repo-root',
    work.dir,
    '--commit-sha',
    '0'.repeat(40), // number-ok: synthetic Git object ID
    '--protected-files',
    protectedFile,
    ...args,
  ];
  const positional = async (value: unknown = config, extra: readonly string[] = []) => {
    await writeJson(runFile, value);
    return cli(runProgram, [runFile, ...extra]);
  };
  let runNumber = 0;
  return {
    path,
    runId,
    outputDir,
    askDoc,
    manifest,
    canaryDoc,
    asksFile,
    manifestFile,
    canariesFile,
    rssFile,
    ceilingsFile,
    transcriptFile,
    p10File,
    p10,
    logFile,
    outFile,
    modelFile,
    evidenceFile,
    protectedFile,
    config,
    replies,
    pagedReplies,
    sendCleanModelRequest,
    legacyArgs,
    positional,
    get legacy() {
      return legacy;
    },
    setInspectForward(callback: typeof inspectForward) {
      inspectForward = callback;
    },
    setBeforeEngine(callback: typeof beforeEngine) {
      beforeEngine = callback;
    },
    async selectAsks(asks: readonly PracticeAsk[]) {
      await writeJson(asksFile, { ...askDoc, asks });
      await writeJson(transcriptFile, transcriptFor(asks));
      const prepared = buildPracticeStub(asks, manifest.item_texts);
      for (const [target, rows] of [
        [replies, prepared.replies],
        [pagedReplies, prepared.pagedReplies],
      ] as const) {
        for (const key of Object.keys(target)) delete target[key];
        for (const [id, reply] of Object.entries(rows)) {
          const { coverage, facets } = reply.body;
          // The earlier helper predates these two required frozen fields.
          if (coverage) reply.body.coverage = { names_only_count: 0, ...(coverage as object) };
          if (facets) reply.body.facets = { by_folder: [], ...(facets as object) };
          target[id] = reply;
        }
      }
    },
    async probe() {
      const result = await positional({ ...config, output_dir: path('probe-output') });
      // The exact old usage error is the only fallback. New-schema failures
      // must be surfaced, rather than silently retried through the old door.
      legacy = result.stderr.includes('Usage: bun run.ts --engine');
      return result;
    },
    async run(legacyExtra: readonly string[] = [], configOverride: unknown = config) {
      const destination =
        configOverride === config
          ? { ...config, output_dir: runNumber++ === 0 ? outputDir : path('output-' + runNumber) }
          : configOverride;
      const result = legacy
        ? await cli(runProgram, legacyArgs(legacyExtra))
        : await positional(destination);
      const recordFile = legacy
        ? outFile
        : destination &&
            typeof destination === 'object' &&
            'output_dir' in destination &&
            typeof destination.output_dir === 'string'
          ? join(destination.output_dir, 'record.json')
          : undefined;
      const record: MilestoneRecord | null =
        recordFile && (await Bun.file(recordFile).exists())
          ? await Bun.file(recordFile).json()
          : null;
      return { ...result, record };
    },
    async close() {
      await engine.stop(true);
      await upstream.stop(true);
      await stub.close();
      await work.cleanup();
    },
  };
}

export async function withArchive<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const work = await makeTempDir('olympus-lh-archive-');
  try {
    const dir = join(work.dir, 'archive');
    generateTestArchive({ seed: 42, outDir: dir, scale: 'small' }); // number-ok: archive fixture seed
    return await fn(dir);
  } finally {
    await work.cleanup();
  }
}

type Receipt = {
  target_id: string;
  run_id: string;
  commit_sha: string;
  producer: string;
  samples: readonly unknown[];
};
type Fixture = Awaited<ReturnType<typeof makeRunFixture>>;
type ProducedTarget = TargetSpec & { producer: string };

export const externalTargets: readonly ProducedTarget[] = MILESTONE_TARGETS.filter(
  (spec) => !spec.source_file.startsWith('grader:'),
).map((spec) => {
  const { producer } = spec as TargetSpec & { producer?: string };
  assert.ok(producer?.trim(), spec.id + ' requires a named producer');
  return { ...spec, producer: producer! };
});

export function evidenceReceipt(fixture: Fixture, spec: ProducedTarget): Receipt {
  return {
    target_id: spec.id,
    run_id: fixture.runId,
    commit_sha: checkoutCommit,
    producer: spec.producer,
    samples: spec.id === 'P13' ? rssSamples() : Array.from({ length: spec.min_samples }, () => 1),
  };
}

export async function writeReceipt(
  fixture: Fixture,
  spec: TargetSpec,
  receipt: Partial<Receipt>,
  status: 'pass' | 'fail' = 'pass',
) {
  const source_file = fixture.path(spec.id + '.receipt.json');
  const payload = JSON.stringify(receipt) + '\n';
  await Bun.write(source_file, payload);
  return {
    id: spec.id,
    source_file,
    status,
    sha256: new Bun.CryptoHasher('sha256').update(payload).digest('hex'),
    sample_count: Array.isArray(receipt.samples) ? receipt.samples.length : spec.min_samples,
    ...(spec.min_window_sec === undefined ? {} : { duration_sec: spec.min_window_sec }),
  };
}

export async function handInExternalReceipts(fixture: Fixture) {
  const targets = await Promise.all(
    externalTargets.map((spec) => writeReceipt(fixture, spec, evidenceReceipt(fixture, spec))),
  );
  const evidence = { targets };
  await writeJson(fixture.evidenceFile, evidence);
  return evidence;
}
