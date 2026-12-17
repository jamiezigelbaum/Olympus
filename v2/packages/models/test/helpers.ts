// Shared local fake HTTP server, synthetic PCM WAV generator, and fake stdio embed helper for L3 tests.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

export interface FakeModelServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

export type FakeRouteHandler = (
  req: RecordedRequest,
  res: ServerResponse,
  rawReq: IncomingMessage,
) => void | Promise<void>;

export async function startFakeModelServer(handler?: FakeRouteHandler): Promise<FakeModelServer> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      if (handler) {
        void Promise.resolve(handler(recorded, res, req)).catch((err) => {
          if (!res.headersSent) res.writeHead(500);
          res.end(String(err));
        });
        return;
      }
      defaultOpenAIHandler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind fake server');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

// An ordinary item in the carried judge's Amendment 52 reply format.
export const judgeVerdict = {
  i: 1,
  category: 'work',
  ownRecord: false,
  secureKind: 'none',
  confidence: 1,
  tier: 'private',
};

export function defaultOpenAIHandler(req: RecordedRequest, res: ServerResponse): void {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname === '/v1/models' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        data: [{ id: 'fake-model', type: 'text', model_spec: { privacy: 'private' } }],
      }),
    );
    return;
  }
  if (req.url === '/v1/decisions' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        answers: [
          {
            type: 'choice',
            name: 'level',
            probabilities: [
              { value: 'Internal', probability: 0.85 },
              { value: 'Confidential', probability: 0.15 },
            ],
          },
        ],
      }),
    );
    return;
  }
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    const body = JSON.parse(req.body) as { stream?: boolean; response_format?: { type?: string } };
    const isSort = body.response_format?.type === 'json_object';
    const content = isSort
      ? JSON.stringify({ verdicts: [judgeVerdict] })
      : 'The meeting is on May 3 [cite:i1:0-24].';
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const mid = Math.max(1, Math.floor(content.length / 2));
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, mid) } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(mid) } }], usage: { prompt_tokens: 40, completion_tokens: 20 } })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 40, completion_tokens: 20 },
      }),
    );
    return;
  }
  if (req.url === '/v1/rerank' && req.method === 'POST') {
    const body = JSON.parse(req.body) as { documents?: string[] };
    const docs = body.documents ?? [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        results: docs.map((doc, index) => ({
          index,
          relevance_score: /invoice|target/i.test(doc) ? 0.95 : Math.max(0.05, 0.5 - index * 0.1),
        })),
      }),
    );
    return;
  }
  if (req.url === '/v1/audio/transcriptions' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: 'Synthetic audio transcript.', language: 'en', duration: 2.5 }));
    return;
  }
  if (req.url === '/v1/embeddings' && req.method === 'POST') {
    const body = JSON.parse(req.body) as { input: string[] };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: body.input.map(() => ({ embedding: [0.5, 0.5, 0.5, 0.5] })) }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
}

/** Generates a valid 16-bit mono PCM WAV buffer of the requested duration in seconds. */
export function makeSyntheticPcmWav(durationSec: number, sampleRate = 16000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataLen = Math.round(durationSec * sampleRate) * blockAlign;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < dataLen; i += 2) buf.writeInt16LE((i % 200) - 100, 44 + i);
  return buf;
}

export interface FakeEmbedHelperOptions {
  readonly fileName?: string;
  readonly emitProgress?: boolean;
  readonly supportsCancel?: boolean;
  readonly delayMs?: number;
  readonly recordFile?: string;
}

export async function writeFakeEmbedHelperScript(
  dir: string,
  options: FakeEmbedHelperOptions = {},
): Promise<string> {
  const name =
    options.fileName ??
    (options.emitProgress ? 'fake-embed-progress.mjs' : 'fake-embed-helper.mjs');
  const scriptPath = join(dir, name);
  const recordLine = options.recordFile
    ? `appendFileSync(${JSON.stringify(options.recordFile)}, JSON.stringify(ev) + '\\n');`
    : '';
  const script = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const record = (ev) => { ${recordLine} };
record({ event: 'start', argv: process.argv.slice(2), pid: process.pid });
process.stdout.write('\\x1e' + JSON.stringify({ ready: true, device: 'cpu', vision: true, supports_cancel: ${options.supportsCancel ? 'true' : 'false'} }) + '\\n');
const timers = new Map();
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  record({ event: 'message', req });
  if (typeof req.cancel === 'number') {
    const t = timers.get(req.cancel);
    if (t) { clearTimeout(t); timers.delete(req.cancel); }
    record({ event: 'cancelled', id: req.cancel });
    return;
  }
  const finish = () => {
    timers.delete(req.id);
    ${options.emitProgress ? "process.stdout.write('\\x1e' + JSON.stringify({ id: req.id, progress: true }) + '\\n');" : ''}
    const dim = 4;
    const arr = new Float32Array(req.items.length * dim);
    for (let i = 0; i < req.items.length; i += 1) {
      const base = i * dim;
      arr[base] = 0.5; arr[base + 1] = 0.25; arr[base + 2] = 0.125; arr[base + 3] = 0.75;
    }
    const b64 = Buffer.from(arr.buffer).toString('base64');
    process.stdout.write('\\x1e' + JSON.stringify({ id: req.id, vectors: b64, dimension: dim }) + '\\n');
  };
  const delay = ${options.delayMs ?? 0};
  if (delay > 0) {
    timers.set(req.id, setTimeout(finish, delay));
  } else {
    finish();
  }
});
`;
  await writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}
