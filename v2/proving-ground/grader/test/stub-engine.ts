/**
 * Canned `/v1` stub engine for grader self-tests: serves right/wrong replies,
 * paged search cursor replies, async `call_id`, and records request bodies.
 */
import { createServer, type Server } from 'node:http';
import type { EngineStatusResponse, EngineVerbResponse } from '../engine-client.ts';

export async function startStubEngine(opts: {
  token: string; replies: Record<string, EngineVerbResponse>; pagedReplies?: Record<string, EngineVerbResponse>;
  asyncIds?: ReadonlySet<string>; limits: Record<string, number>;
}): Promise<{ server: Server; url: string; requests: Array<Record<string, unknown>>; close: () => Promise<void> }> {
  const seenCalls = new Set<string>(); const requests: Array<Record<string, unknown>> = [];
  const json = (res: import('node:http').ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${opts.token}`) return json(res, 401, { error: 'unauthorized' });
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/v1/health') return json(res, 200, { ok: true });
    if (req.method === 'GET' && url === '/v1/status') return json(res, 200, { ok: true, pid: process.pid, limits: opts.limits, metrics: { P13: { value: 120, unit: 'mb', sample_count: 1 } } } satisfies EngineStatusResponse);
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    requests.push({ path: url, ...body });
    const askId = String(body.ask_id ?? ''); const cursor = String(body.cursor ?? '');
    if (opts.asyncIds?.has(askId) && !body.call_id && !seenCalls.has(askId)) { seenCalls.add(askId); return json(res, 200, { status: 'running', call_id: `call-${askId}` }); }
    return json(res, 200, opts.pagedReplies?.[`${askId}:${cursor}`] ?? opts.replies[askId] ?? { status: 'ok', item_ids: [], text: '' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address(); const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}
