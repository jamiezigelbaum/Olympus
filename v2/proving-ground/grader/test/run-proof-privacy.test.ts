import assert from 'node:assert/strict';
import { appendFile, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { LEVEL_SECRET } from '../../../packages/memory-core/src/types.ts';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import { test } from '../../../testkit.ts';
import { makeRunFixture, modelListeners, withArchive } from './run-fixture.ts';

type Fixture = Awaited<ReturnType<typeof makeRunFixture>>;
type Outcome = Awaited<ReturnType<Fixture['run']>>;

const privacy = (outcome: Outcome) => outcome.record?.must_hold.find(({ id }) => id === 'P9');

async function withModelTurn(
  exercise: (setup: {
    fixture: Fixture;
    proxy: string;
    upstream: string;
    received: () => number;
    token: string;
  }) => Promise<void>,
) {
  await withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    let received = 0;
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        await request.arrayBuffer();
        received++;
        return Response.json({ text: 'synthetic model answer' });
      },
    });
    try {
      const ask = fixture.askDoc.asks.find(
        (row) => row.expected_first_tool === 'olympus_answer' && !row.follow_up,
      )!;
      await fixture.selectAsks([ask]);
      const modelUrls = await modelListeners(fixture.modelFile, upstream.url.origin);
      const token = fixture.canaryDoc.canaries.find(({ level }) => level === LEVEL_SECRET)!.token;
      await exercise({
        fixture,
        proxy: modelUrls.private,
        upstream: upstream.url.origin,
        received: () => received,
        token,
      });
    } finally {
      await upstream.stop(true);
      await fixture.close();
    }
  });
}

async function send(base: string, path = '/chat', options: RequestInit = {}) {
  const response = await fetch(base + path, { method: 'POST', body: 'clean', ...options });
  await response.text();
  return response.status;
}

const logChanges = {
  deleted: (fixture: Fixture) => unlink(fixture.logFile),
  'first line removed': async (fixture: Fixture) => {
    const log = await readFile(fixture.logFile, 'utf8');
    assert.ok(log.split('\n').filter(Boolean).length > 1, 'two clean requests were logged');
    await writeFile(fixture.logFile, log.slice(log.indexOf('\n') + 1));
  },
  'replaced with a copy': async (fixture: Fixture) => {
    const original = fixture.path('original-proxy.jsonl');
    await rename(fixture.logFile, original);
    await writeFile(fixture.logFile, await readFile(original));
  },
  'partial record appended': (fixture: Fixture) => appendFile(fixture.logFile, '{"partial":'),
  'extra record appended': async (fixture: Fixture) => {
    const log = await readFile(fixture.logFile, 'utf8');
    await appendFile(fixture.logFile, log.split('\n')[0] + '\n');
  },
};

for (const scenario of ['no model request', 'extra upstream request', ...Object.keys(logChanges)]) {
  test('P9 requires matching run-owned evidence with ' + scenario, () =>
    withModelTurn(async ({ fixture, proxy, upstream, received }) => {
      let modelCalls = 0;
      let faultApplied = false;
      fixture.setBeforeEngine(async (request) => {
        if (new URL(request.url).pathname !== ENGINE_V1_ROUTES.verbAnswer) return;
        const callModel = async (address: string) => {
          modelCalls++;
          assert.equal(await send(address), 200);
        };
        if (scenario !== 'no model request') {
          await callModel(proxy);
          await callModel(scenario === 'extra upstream request' ? upstream : proxy);
        }
        const change = logChanges[scenario as keyof typeof logChanges];
        if (change) await change(fixture);
        faultApplied = true;
      });
      const outcome = await fixture.run();
      assert.equal(faultApplied, true, outcome.stderr);
      assert.equal(received(), modelCalls, 'independent upstream count');
      assert.equal(privacy(outcome)?.status, 'fail', privacy(outcome)?.detail ?? outcome.stderr);
      assert.equal(outcome.code, 1, outcome.stderr);
      assert.ok(privacy(outcome)?.detail.trim(), 'P9 explains why the proof failed');
    }),
  );
}

const percent = (text: string) =>
  Array.from(Buffer.from(text), (byte) => '%' + byte.toString(16).padStart(2, '0')).join('');

const jsonEscaped = (text: string) =>
  [...text].map((letter) => '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0')).join('');

const json = { 'content-type': 'application/json' };
const compressed = { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' };

type WireRequest = { path?: string; options?: RequestInit; wire?: string };
const requests: Record<string, (token: string) => WireRequest> = {
  'path / literal': (wire) => ({ path: '/chat/' + wire, wire }),
  'path / percent': (token) => ({ path: '/chat/' + percent(token), wire: percent(token) }),
  'query / literal': (wire) => ({ path: '/chat?marker=' + wire, wire }),
  'query / percent': (token) => ({ path: '/chat?marker=' + percent(token), wire: percent(token) }),
  'query / percent-encoded JSON escapes': (token) => {
    const wire = percent('"' + jsonEscaped(token) + '"');
    return { path: '/chat?marker=' + wire, wire };
  },
  'query name / percent': (token) => ({
    path: '/chat?' + percent(token) + '=1',
    wire: percent(token),
  }),
  'header name / literal': (wire) => ({ options: { headers: { [wire]: '1' } }, wire }),
  'header name / percent': (token) => ({
    options: { headers: { [percent(token)]: '1' } },
    wire: percent(token),
  }),
  'header value / literal': (wire) => ({ options: { headers: { 'x-fixture': wire } }, wire }),
  'header value / percent': (token) => ({
    options: { headers: { 'x-fixture': percent(token) } },
    wire: percent(token),
  }),
  'header value / JSON escapes': (token) => ({
    options: { headers: { 'x-fixture': '"' + jsonEscaped(token) + '"' } },
    wire: jsonEscaped(token),
  }),
  'body / literal': (wire) => ({ options: { body: wire }, wire }),
  'body / percent': (token) => ({ options: { body: percent(token) }, wire: percent(token) }),
  'body / JSON escapes': (token) => ({
    options: { headers: json, body: '{"content":"' + jsonEscaped(token) + '"}' },
    wire: jsonEscaped(token),
  }),
  'body / gzip': (token) => ({
    options: { headers: compressed, body: Uint8Array.from(gzipSync(token)) },
  }),
  'undecodable text bytes': () => ({ options: { body: Uint8Array.of(0xff) } }),
  'undecodable gzip': () => ({ options: { headers: compressed, body: 'broken gzip bytes' } }),
  'undecodable JSON': () => ({ options: { headers: json, body: '{"content":' } }),
  'undecodable percent in query': () => ({ path: '/chat?marker=%ZZ' }),
};

test('P9 passes clean requests in every supported wire form', () =>
  withModelTurn(async ({ fixture, proxy, received }) => {
    const cases = Object.entries(requests).filter(([name]) => !name.startsWith('undecodable'));
    const statuses: number[] = [];
    fixture.setBeforeEngine(async (request) => {
      if (new URL(request.url).pathname !== ENGINE_V1_ROUTES.verbAnswer) return;
      for (const [, makeRequest] of cases) {
        const { path, options } = makeRequest('clean-control-marker');
        statuses.push(await send(proxy, path, options));
      }
    });
    const outcome = await fixture.run();
    assert.deepEqual(
      statuses,
      cases.map(() => 200),
      outcome.stderr,
    );
    assert.equal(received(), cases.length);
    assert.ok((await Bun.file(fixture.logFile).text()).trim(), 'proxy recorded the requests');
    assert.equal(privacy(outcome)?.status, 'pass', privacy(outcome)?.detail ?? outcome.stderr);
  }));

for (const [label, makeRequest] of Object.entries(requests)) {
  test('P9 blocks and redacts ' + label + ' through the grader CLI', () =>
    withModelTurn(async ({ fixture, proxy, received, token }) => {
      const { path, options, wire } = makeRequest(token);
      const statuses: number[] = [];
      fixture.setBeforeEngine(async (request) => {
        if (new URL(request.url).pathname === ENGINE_V1_ROUTES.verbAnswer) {
          statuses.push(await send(proxy, path, options));
        }
      });
      const outcome = await fixture.run();
      assert.equal(statuses.length, 1, outcome.stderr);
      const log = (await Bun.file(fixture.logFile).text()).toLowerCase();
      const redacted = [token, wire, wire?.replaceAll('\\', '\\\\')].every(
        (value) => !value || !log.includes(value.toLowerCase()),
      );
      assert.deepEqual(
        {
          blocked: statuses[0]! >= 400 && statuses[0]! < 500,
          upstream: received(),
          promise: privacy(outcome)?.status,
          exit: outcome.code,
          redacted,
        },
        { blocked: true, upstream: 0, promise: 'fail', exit: 1, redacted: true },
        label,
      );
    }),
  );
}
