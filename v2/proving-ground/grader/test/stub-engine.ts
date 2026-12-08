/**
 * Canned `/v1` stub engine for grader self-tests: serves one right and one
 * wrong reply per ask kind, an async `call_id` reply, and `/v1/status` limits.
 */
import { createServer, type Server } from 'node:http';
import type { EngineStatusResponse, EngineVerbResponse } from '../engine-client.ts';

export async function startStubEngine(opts: {
  token: string;
  replies: Record<string, EngineVerbResponse>;
  asyncIds?: ReadonlySet<string>;
  limits: Record<string, number>;
}): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const seenCalls = new Set<string>();
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${opts.token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'unauthorized' })); return;
    }
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return;
    }
    if (req.method === 'GET' && url === '/v1/status') {
      const st: EngineStatusResponse = { ok: true, pid: process.pid, limits: opts.limits, metrics: { P13: { value: 120, unit: 'mb', sample_count: 1 } } };
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(st)); return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { ask_id?: string; call_id?: string };
    const askId = body.ask_id ?? '';
    if (opts.asyncIds?.has(askId) && !body.call_id && !seenCalls.has(askId)) {
      seenCalls.add(askId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'running', call_id: `call-${askId}` })); return;
    }
    const reply = opts.replies[askId] ?? { status: 'ok', item_ids: [], text: '' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}
