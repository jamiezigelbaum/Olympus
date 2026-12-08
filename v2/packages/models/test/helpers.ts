// Shared local fake HTTP server and synthetic stdio embed helper for L3 tests.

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
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

export function defaultOpenAIHandler(req: RecordedRequest, res: ServerResponse): void {
  if (req.url === '/v1/models' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
    return;
  }
  if (req.url === '/v1/decisions' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      answers: [{
        type: 'choice',
        name: 'level',
        probabilities: [{ value: 'Private', probability: 0.85 }, { value: 'Secure', probability: 0.15 }],
      }],
    }));
    return;
  }
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    const body = JSON.parse(req.body) as { stream?: boolean; response_format?: { type?: string } };
    const isSort = body.response_format?.type === 'json_object';
    const content = isSort
      ? JSON.stringify({ verdicts: [{ item_id: 'i1', window_index: 0, level: 0, reason: 'Public newsletter' }] })
      : 'The meeting is on May 3 [cite:i1:0-24].';
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const mid = Math.max(1, Math.floor(content.length / 2));
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, mid) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(mid) } }], usage: { prompt_tokens: 40, completion_tokens: 20 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 40, completion_tokens: 20 },
    }));
    return;
  }
  if (req.url === '/v1/rerank' && req.method === 'POST') {
    const body = JSON.parse(req.body) as { documents?: string[] };
    const docs = body.documents ?? [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      results: docs.map((doc, index) => ({
        index,
        relevance_score: /invoice|target/i.test(doc) ? 0.95 : Math.max(0.05, 0.5 - index * 0.1),
      })),
    }));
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

export async function writeFakeEmbedHelperScript(dir: string, options: { readonly emitProgress?: boolean } = {}): Promise<string> {
  const scriptPath = join(dir, options.emitProgress ? 'fake-embed-progress.mjs' : 'fake-embed-helper.mjs');
  const progressLine = options.emitProgress
    ? `process.stdout.write(JSON.stringify({ id: req.id, progress: true }) + '\\n');`
    : '';
  const script = `
import { createInterface } from 'node:readline';
process.stdout.write(JSON.stringify({ ready: true, device: 'cpu', vision: true }) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  ${progressLine}
  const dim = 4;
  const arr = new Float32Array(req.items.length * dim);
  for (let i = 0; i < req.items.length; i += 1) {
    const base = i * dim;
    arr[base] = 0.5; arr[base + 1] = 0.25; arr[base + 2] = 0.125; arr[base + 3] = 0.75;
  }
  const b64 = Buffer.from(arr.buffer).toString('base64');
  process.stdout.write(JSON.stringify({ id: req.id, vectors: b64, dimension: dim }) + '\\n');
});
`;
  await writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}
