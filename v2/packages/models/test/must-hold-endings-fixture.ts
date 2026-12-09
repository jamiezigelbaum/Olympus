import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_LIMITS,
  ModelCallError,
  type ModelCallOptions,
  type ModelJob,
  type ModelJobInputMap,
  type ModelSpendLedger,
} from '@olympus/memory-core';
import { afterEach } from '../../../testkit.ts';
import {
  createModelRouter,
  createServerProvider,
  createVeniceProvider,
  parseModelsYaml,
} from '../src/index.ts';
import { startFakeModelServer, type FakeModelServer, type FakeRouteHandler } from './helpers.ts';

const centisecondsPerSecond = 100;
const millisecondsPerSecond = 1_000;
const limits = {
  ...DEFAULT_LIMITS,
  MODEL_CONNECT_TIMEOUT_MS: DEFAULT_LIMITS.MODEL_CONNECT_TIMEOUT_MS / centisecondsPerSecond,
  MODEL_FIRST_BYTE_STALL_MS: DEFAULT_LIMITS.MODEL_FIRST_BYTE_STALL_MS / millisecondsPerSecond / 2,
  MODEL_STREAM_STALL_MS: (DEFAULT_LIMITS.MODEL_STREAM_STALL_MS / millisecondsPerSecond) * 2,
};
export const proofLifetime = limits.MODEL_TRUST_RECHECK_MS;
export const bucket = 'fixture-bucket';
export const accountingDay = '2026-01-01';
const responseText = 'Synthetic answer with no citations';
const tokensPerMillion = 1_000_000;
const answer = {
  question: 'What does the fixture say?',
  system_prompt: 'Use the supplied evidence',
  evidence: [],
  max_output_tokens: 2,
};
const outputTokenPrice = 2;
export const reservation = answer.max_output_tokens * outputTokenPrice;
export const usageCost = outputTokenPrice;
export const fixtureModelId = 'fixture-chat';
const context = limits.ANSWER_CONTEXT_RESERVE_TOKENS * 2;

export const http = {
  ok: 200,
  redirect: 307,
  badRequest: 400,
  requestTimeout: 408,
  tooManyRequests: 429,
  unavailable: 503,
} as const;

export type SpendRow = Parameters<ModelSpendLedger['recordSpend']>[0];
const servers: FakeModelServer[] = [];
const sockets = new Set<Socket>();

export async function listen(handler: FakeRouteHandler) {
  const server = await startFakeModelServer((req, res, raw) => {
    sockets.add(raw.socket);
    return handler(req, res, raw);
  });
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

export function json(res: ServerResponse, body: unknown, status: number = http.ok) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function redirect(res: ServerResponse, location: string) {
  res.writeHead(http.redirect, { location });
  res.end();
}

export function list(res: ServerResponse, privacy = 'private') {
  json(res, { data: [{ id: fixtureModelId, type: 'text', model_spec: { privacy } }] });
}

export function answerWithUsage(res: ServerResponse) {
  json(res, {
    choices: [{ message: { content: responseText } }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
}

export function partialJson(res: ServerResponse, status: number = http.ok) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.write('{"fixture":');
}

export async function resetAfterHeaders(res: ServerResponse, socket: Socket, write = partialJson) {
  write(res);
  // Let Bun receive the partial body before closing the connection.
  await delay(Math.min(limits.MODEL_CONNECT_TIMEOUT_MS, limits.MODEL_STREAM_STALL_MS) / 2);
  socket.destroy();
}

export function finishStream(res: ServerResponse) {
  res.end('data: [DONE]\n\n');
}

export function streamUsage(res: ServerResponse) {
  res.writeHead(http.ok, { 'content-type': 'text/event-stream' });
  const event = {
    choices: [{ delta: { content: responseText } }],
    usage: { completion_tokens: 1 },
  };
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

export function typedError(error: unknown): ModelCallError {
  if (error instanceof ModelCallError) return error;
  throw error;
}

export async function fixture(
  options: {
    fetchImpl?: typeof fetch;
    inputTokenPrice?: number;
    audioPrice?: number;
    imagePrice?: number;
    maxInputChars?: number;
  } = {},
) {
  const rows: SpendRow[] = [];
  const traffic: string[] = [];
  let prove: FakeRouteHandler = (_req, res) => list(res);
  let send: FakeRouteHandler = (_req, res) => answerWithUsage(res);
  let sendBackup: FakeRouteHandler = (_req, res) => answerWithUsage(res);
  let proveBackup: FakeRouteHandler = (_req, res) => list(res);
  let readSpend = async () => 0;
  let writeSpend = async (_row: SpendRow) => {};
  let now = Date.parse(`${accountingDay}T00:00:00Z`);

  const primary = await listen((req, res, raw) => {
    const isProof = req.method === 'GET';
    traffic.push(isProof ? 'prove' : 'send');
    return (isProof ? prove : send)(req, res, raw);
  });
  const backup = await listen((req, res, raw) =>
    (req.method === 'POST' ? sendBackup : proveBackup)(req, res, raw),
  );

  const spending: ModelSpendLedger = {
    async checkDailyCap(bucket, dayUtc) {
      const spent =
        (await readSpend()) +
        rows
          .filter((row) => row.bucket === bucket && row.day_utc === dayUtc)
          .reduce((sum, row) => sum + row.cost_microusd, 0);
      const cap = limits.PROVIDER_DAILY_CAP_MICROUSD;
      return { allowed: spent < cap, bucket, spent_microusd: spent, cap_microusd: cap };
    },
    async recordSpend(row) {
      await writeSpend(row);
      rows.push(row);
    },
  };
  const registry = parseModelsYaml(`
models:
  primary:
    provider: venice
    provider_model_id: ${fixtureModelId}
    trust_kind: provider_promise
    context_window: ${context}
    capabilities:
      structured_output: true
      vision: true
    quirks:
      ${options.maxInputChars === undefined ? '' : `max_input_chars: ${options.maxInputChars}`}
      pricing_microusd_per_1m_in: ${tokensPerMillion * (options.inputTokenPrice ?? 0)}
      pricing_microusd_per_1m_out: ${tokensPerMillion * outputTokenPrice}
      pricing_microusd_per_audio_second: ${options.audioPrice ?? 0}
      pricing_microusd_per_image: ${options.imagePrice ?? 0}
  backup:
    provider: server
    provider_model_id: ${fixtureModelId}
    trust_kind: provider_promise
    context_window: ${context}
    ${options.maxInputChars === undefined ? '' : `quirks: { max_input_chars: ${options.maxInputChars} }`}
jobs:
  sort: [primary]
  answer: [primary, backup]
  rerank: [backup]
  transcribe: [primary]
  see: [primary]
`);
  function router(withBackup: boolean, probeUnsupportedHttpJob = false, noEntries = false) {
    return createModelRouter({
      // Exercise run's refusal directly using an externally assembled registry.
      registry: {
        ...registry,
        jobs: noEntries
          ? { sort: [], answer: [], embed: [], rerank: [], transcribe: [], see: [] }
          : probeUnsupportedHttpJob
            ? { ...registry.jobs, embed: registry.jobs.answer }
            : registry.jobs,
      },
      providers: [
        createVeniceProvider({
          baseUrl: primary.baseUrl,
          apiKey: 'fixture-key',
          limits,
          fetchImpl: options.fetchImpl,
        }),
        ...(withBackup ? [createServerProvider({ baseUrl: backup.baseUrl, limits })] : []),
      ],
      spending,
      spendBucket: bucket,
      now: () => now,
      limits,
    });
  }
  const routed = router(true);
  const unsupported = router(true, true);
  function run(signal?: AbortSignal, target = routed, onProgress?: () => void) {
    return target.run('answer', answer, { signal, onProgress }).catch(typedError);
  }
  return {
    primary,
    backup,
    rows,
    traffic,
    run,
    runJob<J extends ModelJob>(
      job: J,
      input: ModelJobInputMap[J],
      options?: ModelCallOptions,
      route: 'normal' | 'primary' | 'empty' = 'normal',
    ) {
      const target =
        route === 'empty'
          ? router(true, false, true)
          : route === 'primary'
            ? router(false)
            : job === 'embed'
              ? unsupported
              : routed;
      return target.run(job, input, options).catch(typedError);
    },
    runWithoutEntry() {
      return routed.run('embed', { items: [] }).catch(typedError);
    },
    runOnlyPrimary() {
      return run(undefined, router(false));
    },
    transcribe(audio_path: string, onProgress?: () => void) {
      return routed
        .run('transcribe', { audio_path, mime_type: 'audio/wav' }, { onProgress })
        .catch(typedError);
    },
    onProof(handler: FakeRouteHandler) {
      prove = handler;
    },
    onSend(handler: FakeRouteHandler) {
      send = handler;
    },
    onBackupProof(handler: FakeRouteHandler) {
      proveBackup = handler;
    },
    onBackupSend(handler: FakeRouteHandler) {
      sendBackup = handler;
    },
    onRead(hook: typeof readSpend) {
      readSpend = hook;
    },
    onWrite(hook: typeof writeSpend) {
      writeSpend = hook;
    },
    advance(ms: number) {
      now += ms;
    },
    refuseAtCap() {
      readSpend = async () => limits.PROVIDER_DAILY_CAP_MICROUSD;
    },
    restore() {
      prove = (_req, res) => list(res);
      send = (_req, res) => answerWithUsage(res);
      proveBackup = (_req, res) => list(res);
      sendBackup = (_req, res) => answerWithUsage(res);
      readSpend = async () => 0;
      writeSpend = async () => {};
    },
  };
}
