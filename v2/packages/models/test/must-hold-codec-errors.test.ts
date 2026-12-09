// Class test door: provider text stays out of errors and metadata — ModelRouter.run,
// loopback HTTP and a Bun embedding helper process.
// Structural check: codecs owns ModelCallError construction.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIMITS,
  MODEL_JOBS,
  ModelCallError,
  type ModelJob,
  type ModelJobInputMap,
} from '@olympus/memory-core';
import {
  createLocalProvider,
  createModelRouter,
  loadModelsRegistry,
  LocalRunnerSupervisor,
  type EndingKey,
} from '@olympus/models';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { judgeVerdict, makeSyntheticPcmWav, type RecordedRequest } from './helpers.ts';
import { makeLocalSpec } from './local-runner-test-spec.ts';
import {
  fixture,
  fixtureModelId,
  http,
  proofLifetime,
  resetAfterHeaders,
} from './must-hold-endings-fixture.ts';

const canary = 'fixture-canary-never-echo';
const safeText = 'Synthetic reply';
const chat = (content: string) => ({ choices: [{ message: { content } }] });
const event = (content: string) => ({ choices: [{ delta: { content } }] });
const sortText = JSON.stringify({ verdicts: [judgeVerdict] });
const usage = { prompt_tokens: 1, completion_tokens: 1 };
const replies = {
  sort: { json: chat(sortText), stream: event(sortText) },
  answer: { json: chat(safeText), stream: event(safeText) },
  rerank: { json: { results: [{ index: 0, relevance_score: 1 }] } },
  transcribe: { json: { text: safeText }, stream: { delta: safeText } },
  see: { json: chat(safeText), stream: event(safeText) },
} satisfies Record<Exclude<ModelJob, 'embed'>, { json: object; stream?: object }>;

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Job = keyof typeof replies;
type Handler = Parameters<Fixture['onSend']>[0];
type Outcome = 'result' | ModelCallError['kind'];

function headers(res: ServerResponse, status: number, contentType = 'application/json') {
  res.sendDate = false;
  res.writeHead(status, canary, {
    'content-type': `${contentType}; fixture=${canary}`,
    'x-provider-request-id': canary,
    'x-provider-diagnostic': canary,
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  headers(res, status);
  res.end(JSON.stringify(body));
}

function stream(res: ServerResponse, body: unknown) {
  headers(res, http.ok, 'text/event-stream');
  res.end(`: ${canary}\nid: ${canary}\ndata: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`);
}

function taintedFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(taintedFields);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([field, item]) => [field, taintedFields(item)]),
    );
  }
  return canary;
}

function extraFields(value: unknown, echo: string): unknown {
  if (Array.isArray(value)) return value.map((item) => extraFields(item, echo));
  if (value !== null && typeof value === 'object') {
    const fields = Object.entries(value).map(([field, item]) => [field, extraFields(item, echo)]);
    return { ...Object.fromEntries(fields), [canary]: echo };
  }
  return value;
}

function proof(res: ServerResponse, privacy: string) {
  sendJson(
    res,
    http.ok,
    extraFields(
      {
        data: [{ id: fixtureModelId, type: 'text', model_spec: { privacy } }],
      },
      canary,
    ),
  );
}

function errorBody(job: Job, request: RecordedRequest) {
  return {
    ...Object(taintedFields(replies[job].json)),
    usage: taintedFields(usage),
    error: { message: canary, code: canary, detail: canary, type: canary, param: canary },
    request_echo: request.body,
  };
}

function partial(res: ServerResponse) {
  headers(res, http.ok);
  res.write(`{"diagnostic":"${canary}","incomplete":`);
}

function redirect(res: ServerResponse) {
  res.setHeader('location', `/redirected/${canary}`);
  sendJson(res, http.redirect, { diagnostic: canary });
}

// Includes non-enumerable Error fields, nested causes, symbol keys and cyclic objects.
function whole(value: unknown, seen = new Set<object>()): string {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return String(value);
  }
  if (seen.has(value)) return '[cycle]';
  seen.add(value);
  return Reflect.ownKeys(value)
    .map((key) => `${String(key)}=${whole(Reflect.get(value, key), seen)}`)
    .join('\n');
}

interface Scenario {
  readonly f: Fixture;
  readonly job: ModelJob;
  readonly input: ModelJobInputMap[ModelJob];
  readonly abort: AbortController;
  run: () => Promise<unknown>;
}

interface EndingCase {
  readonly outcome: Outcome;
  readonly setup?: (scenario: Scenario) => void | Promise<void>;
  readonly onlyBilled?: boolean;
  readonly onlyHttp?: boolean;
}

function proofReply(f: Fixture, handler: Handler) {
  f.onProof(handler);
  f.onBackupProof(handler);
}

function contentReply(f: Fixture, handler: Handler) {
  f.onSend(handler);
  f.onBackupSend(handler);
}

function sent(outcome: Outcome, handler: Handler): EndingCase {
  return { outcome, onlyHttp: true, setup: ({ f }) => contentReply(f, handler) };
}

function startFault(cause = new Error(canary)) {
  return new Error('injected fixture fault', { cause });
}

const mute: Handler = () => undefined;

const cases = {
  'check: request refused': [{ outcome: 'provider_error' }],
  'route: no reachable entry': [
    {
      outcome: 'unavailable',
      setup(s) {
        s.run = () => s.f.runJob(s.job, s.input, undefined, 'empty');
      },
    },
  ],
  'admit: cap reached': [
    {
      outcome: 'cap_reached',
      onlyBilled: true,
      setup: ({ f }) => f.refuseAtCap(),
    },
  ],
  'admit: ledger unavailable': [
    {
      outcome: 'provider_error',
      onlyBilled: true,
      setup: ({ f }) =>
        f.onRead(async () => {
          throw startFault();
        }),
    },
  ],
  'prove: no response headers': [
    {
      outcome: 'unavailable',
      onlyHttp: true,
      setup(s) {
        proofReply(s.f, mute);
        if (s.job === 'answer') s.run = () => s.f.runJob(s.job, s.input, undefined, 'primary');
      },
    },
  ],
  'prove: body cut, silent or unreadable': [
    {
      outcome: 'provider_error',
      onlyHttp: true,
      setup: ({ f }) =>
        proofReply(f, (_req, res, raw) => resetAfterHeaders(res, raw.socket, partial)),
    },
    {
      outcome: 'provider_error',
      onlyBilled: true,
      setup: ({ f }) => f.onProof((_req, res) => sendJson(res, http.ok, { data: canary })),
    },
  ],
  'prove: error status or redirect': [
    {
      outcome: 'provider_error',
      onlyBilled: true,
      setup: ({ f }) => f.onProof((_req, res) => sendJson(res, http.badRequest, { error: canary })),
    },
    {
      outcome: 'provider_error',
      onlyHttp: true,
      setup: ({ f }) => proofReply(f, (_req, res) => redirect(res)),
    },
  ],
  'prove: trust mismatch': [
    {
      outcome: 'provider_error',
      onlyBilled: true,
      setup: ({ f }) => f.onProof((_req, res) => proof(res, canary)),
    },
  ],
  'leave: aged proof is refreshed': [
    {
      outcome: 'result',
      onlyBilled: true,
      async setup(s) {
        const first = await s.run();
        if (first instanceof ModelCallError) throw first;
        s.f.onRead(async () => {
          s.f.advance(proofLifetime + 1);
          return 0;
        });
      },
    },
  ],
  'headers: connection reset': [
    sent('provider_error', (_req, _res, raw) => {
      raw.socket.destroy();
    }),
  ],
  'headers: first byte stalls': [sent('stalled', mute)],
  'headers: redirect': [sent('provider_error', (_req, res) => redirect(res))],
  'body: retryable HTTP error': [
    sent('provider_error', (req, res) => {
      headers(res, http.unavailable, 'text/plain');
      res.end(`${canary}\n${req.body}`);
    }),
  ],
  'body: nonretryable HTTP error': [
    {
      outcome: 'provider_error',
      onlyHttp: true,
      setup: ({ job, f }) =>
        contentReply(f, (req, res) => sendJson(res, http.badRequest, errorBody(job as Job, req))),
    },
  ],
  'body: connection reset': [
    sent('provider_error', (_req, res, raw) => resetAfterHeaders(res, raw.socket, partial)),
  ],
  'body: stalls between bytes': [sent('stalled', (_req, res) => partial(res))],
  'body: undecodable success': [
    sent('bad_output', (_req, res) => {
      headers(res, http.ok);
      res.end(canary);
    }),
    sent('bad_output', (_req, res) => {
      headers(res, http.ok, 'text/event-stream');
      res.end(`data: ${canary}\n\n`);
    }),
  ],
  'body: decoded success': [
    { outcome: 'result', onlyHttp: true },
    {
      outcome: 'result',
      onlyBilled: true,
      setup: ({ job, f }) =>
        contentReply(f, (req, res) => {
          const payload = replies[job as Exclude<Job, 'rerank'>].stream;
          stream(res, extraFields({ ...payload, usage }, req.body));
        }),
    },
  ],
  'settle: ledger write stays pending': [
    {
      outcome: 'result',
      onlyBilled: true,
      setup: ({ f }) =>
        f.onWrite(async () => {
          throw startFault();
        }),
    },
  ],
  'any: caller cancels': [
    {
      outcome: 'cancelled',
      setup: ({ abort }) => abort.abort(startFault()),
    },
    {
      outcome: 'cancelled',
      onlyHttp: true,
      setup: ({ abort, f }) =>
        contentReply(f, (_req, res) => {
          abort.abort(startFault());
          sendJson(res, http.ok, { diagnostic: canary });
        }),
    },
  ],
  'any: unexpected fault': [
    {
      outcome: 'provider_error',
      onlyHttp: true,
      setup(s) {
        s.run = () =>
          s.f.runJob(s.job, s.input, {
            onProgress: () => {
              throw startFault();
            },
          });
      },
    },
  ],
} satisfies Record<EndingKey, readonly EndingCase[]>;

function inputsFor(audio_path: string): ModelJobInputMap {
  return {
    sort: {
      policy_prompt: 'Classify the item.',
      items: [{ item_id: 'fixture-item', window_index: 0, text: canary }],
    },
    answer: { question: canary, system_prompt: 'Read evidence.', evidence: [] },
    embed: { items: [{ id: 'fixture-item', text: canary, task: 'document' }] },
    rerank: { query: canary, documents: [{ id: 'fixture-item', text: canary }] },
    transcribe: { audio_path, mime_type: 'audio/wav' },
    see: { image_bytes: Buffer.from(canary), mime_type: 'image/png', prompt: canary },
  };
}

async function localEmbedReply(dir: string, input: ModelJobInputMap['embed']) {
  const helper = join(dir, 'echo-embed-error.ts');
  await writeFile(
    helper,
    String.raw`
import { createInterface } from 'node:readline';
const frame = (value) => process.stdout.write('\x1e' + JSON.stringify(value) + '\n');
frame({ ready: true, device: 'cpu' });
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  frame({ id: request.id, error: 'Could not embed: ' + request.items[0].text });
}
`,
  );
  const limits = DEFAULT_LIMITS;
  const supervisor = new LocalRunnerSupervisor({
    limits,
    embedHelperCommand: [process.execPath, helper],
  });
  try {
    const registry = await loadModelsRegistry({ dataDir: dir });
    const spec = makeLocalSpec({ provider_model_id: fixtureModelId, min_ram_gb: 0 });
    const router = createModelRouter({
      registry: { ...registry, jobs: { ...registry.jobs, embed: [spec] } },
      limits,
      providers: [createLocalProvider({ limits, supervisor })],
    });
    return await router.run('embed', input).catch((error: unknown) => error);
  } finally {
    await supervisor.stopAll();
  }
}

test(
  'must-hold: provider text stays out of errors and metadata',
  async () => {
    await withTempDir('models-codec-canary-', async (dir) => {
      const audio_path = join(dir, 'fixture.wav');
      const wav = makeSyntheticPcmWav(1);
      wav.set(Buffer.from(canary), wav.length - canary.length);
      await writeFile(audio_path, wav);
      const inputs = inputsFor(audio_path);
      const leaks: string[] = [];
      const wrongOutcomes: string[] = [];
      const embed = await localEmbedReply(dir, inputs.embed);
      if (!(embed instanceof ModelCallError) || embed.kind !== 'provider_error') {
        wrongOutcomes.push('embed / framed helper error: expected provider_error');
      }
      if (whole(embed).includes(canary)) leaks.push('embed / framed helper error');
      for (const job of MODEL_JOBS) {
        for (const [ending, variants] of Object.entries<readonly EndingCase[]>(cases)) {
          for (const [index, cell] of variants.entries()) {
            // Embed uses a Bun child. The HTTP reranker uses the unbilled owner server.
            if (cell.onlyHttp && job === 'embed') continue;
            if (cell.onlyBilled && (job === 'embed' || job === 'rerank')) continue;
            const check = ending === 'check: request refused';
            const f = await fixture(check ? { maxInputChars: 1 } : {});
            proofReply(f, (_req, res) => proof(res, 'private'));
            if (job !== 'embed') {
              // Keep legitimate output text intact and poison the provider's extra fields.
              contentReply(f, (req, res) =>
                sendJson(res, http.ok, extraFields({ ...replies[job].json, usage }, req.body)),
              );
            }
            const input =
              check && job === 'transcribe'
                ? { ...inputs.transcribe, audio_path: join(dir, canary) }
                : inputs[job];
            const abort = new AbortController();
            const s: Scenario = {
              f,
              job,
              input,
              abort,
              run: () => f.runJob(job, input, { signal: abort.signal }),
            };
            const label = `${job} / ${ending} / case ${index + 1}`;
            await cell.setup?.(s);
            const outcome = await s.run().catch((error: unknown) => error);
            const actual = outcome instanceof ModelCallError ? outcome.kind : 'result';
            if (whole(outcome).includes(canary)) leaks.push(label);
            if (
              actual !== cell.outcome ||
              !outcome ||
              (actual === 'result' && !('output' in Object(outcome)))
            ) {
              wrongOutcomes.push(`${label}: expected ${cell.outcome}, got ${actual}`);
            }
          }
        }
      }
      const issues = [...wrongOutcomes, ...leaks.map((label) => `Canary escaped: ${label}`)];
      if (issues.length > 0) fail(issues.join('\n'));
    });
    // This generated loopback matrix includes real preflight and body stalls.
  },
  DEFAULT_LIMITS.MODEL_STREAM_STALL_MS,
);

test('must-hold: codecs owns ModelCallError construction', async () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = await readdir(src, { recursive: true });
  const constructors = [];
  for (const file of files.filter((name) => name.endsWith('.ts')).sort()) {
    const source = await readFile(join(src, file), 'utf8');
    for (const match of source.matchAll(/\bnew\s+(?:\w+\.)?ModelCallError\b/g)) {
      const line = source.slice(0, match.index).split('\n').length;
      constructors.push({ file, line });
    }
  }
  expect(constructors.filter(({ file }) => file !== 'codecs.ts')).toEqual([]);
  if (constructors.length !== 1) fail(`Expected one constructor: ${JSON.stringify(constructors)}`);
});
