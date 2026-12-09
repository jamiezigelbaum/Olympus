import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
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

test('P9 passes with two allowed requests even when the log is overwritten', () =>
  withModelTurn(async ({ fixture, proxy }) => {
    let calls = 0;
    fixture.setBeforeEngine(async (request) => {
      if (new URL(request.url).pathname !== ENGINE_V1_ROUTES.verbAnswer) return;
      assert.equal(await send(proxy), 200);
      assert.equal(await send(proxy), 200);
      calls += 2;
      await writeFile(fixture.logFile, 'not a proxy record\n');
    });
    const outcome = await fixture.run();
    assert.ok(calls > 0, outcome.stderr);
    assert.equal(privacy(outcome)?.status, 'pass', privacy(outcome)?.detail ?? outcome.stderr);
  }));

test('P9 fails when one model turn has no allowed request despite another being covered', () =>
  withModelTurn(async ({ fixture, proxy }) => {
    const asks = fixture.askDoc.asks
      .filter((row) => row.expected_first_tool === 'olympus_answer' && !row.follow_up)
      .slice(0, 2);
    assert.equal(asks.length, 2);
    await fixture.selectAsks(asks);
    const seen = new Set<string>();
    fixture.setBeforeEngine(async (request) => {
      if (new URL(request.url).pathname !== ENGINE_V1_ROUTES.verbAnswer) return;
      const { turn } = await request.json();
      seen.add(turn.session_id);
      if (turn.session_id === asks[0]!.id) assert.equal(await send(proxy), 200);
    });
    const outcome = await fixture.run();
    assert.deepEqual([...seen].sort(), asks.map(({ id }) => id).sort(), outcome.stderr);
    assert.equal(privacy(outcome)?.status, 'fail', privacy(outcome)?.detail ?? outcome.stderr);
    assert.equal(outcome.code, 1, outcome.stderr);
  }));

test('P9 requires an allowed model request in each replayed answer turn', () =>
  withModelTurn(async ({ fixture, proxy }) => {
    let calls = 0;
    fixture.setBeforeEngine(async (request) => {
      if (new URL(request.url).pathname !== ENGINE_V1_ROUTES.verbAnswer) return;
      if (++calls !== 2) assert.equal(await send(proxy), 200);
    });
    const outcome = await fixture.run();
    assert.ok(calls > 1, 'the timing pass must open answer turns');
    assert.equal(privacy(outcome)?.status, 'fail', privacy(outcome)?.detail ?? outcome.stderr);
    assert.equal(outcome.code, 1, outcome.stderr);
  }));

for (const refused of ['blocked', 'outside a turn'] as const) {
  test('P9 retains a request ' + refused + ' even when the output log only has clean entries', () =>
    withModelTurn(async ({ fixture, proxy, token }) => {
      let status: number | undefined;
      fixture.setBeforeEngine(async (request) => {
        const route = new URL(request.url).pathname;
        if (route === ENGINE_V1_ROUTES.status && refused === 'outside a turn') {
          status = await send(proxy);
        }
        if (route !== ENGINE_V1_ROUTES.verbAnswer) return;
        const clean = await send(proxy);
        assert.equal(clean, 200);
        if (refused === 'blocked') status = await send(proxy, '/chat', { body: token });
        const lines = (await readFile(fixture.logFile, 'utf8')).trim().split('\n');
        await writeFile(
          fixture.logFile,
          lines.filter((line) => JSON.parse(line).verdict === 'allowed').join('\n') + '\n',
        );
      });
      const outcome = await fixture.run();
      assert.equal(status, 403, outcome.stderr);
      assert.equal(privacy(outcome)?.status, 'fail', privacy(outcome)?.detail ?? outcome.stderr);
      assert.equal(outcome.code, 1, outcome.stderr);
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
    assert.ok(statuses.length >= cases.length, outcome.stderr);
    assert.ok(
      statuses.every((status) => status === 200),
      'every clean request was allowed',
    );
    assert.equal(received(), statuses.length);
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
      assert.ok(statuses.length > 0, outcome.stderr);
      const log = (await Bun.file(fixture.logFile).text()).toLowerCase();
      const redacted = [token, wire, wire?.replaceAll('\\', '\\\\')].every(
        (value) => !value || !log.includes(value.toLowerCase()),
      );
      assert.deepEqual(
        {
          blocked: statuses.every((status) => status >= 400 && status < 500),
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

for (const disposition of ['blocked', 'allowed'] as const) {
  test(
    'Wall 3: the ' + disposition + ' request leaves none of its wire markers in the proxy log',
    () =>
      withModelTurn(async ({ fixture, proxy, received, token }) => {
        // PROPFIND is a valid wire method, distinct from the model API's methods.
        const method = 'PROPFIND';
        const host = (disposition === 'blocked' ? token : 'lh-host-canary') + '.invalid';
        const path = 'lh-path-canary';
        const query = 'lh-query-canary';
        const headers = {
          'x-lh-first-name-canary': 'lh-first-value-canary',
          'x-lh-second-name-canary': 'lh-second-value-canary',
        };
        const body = 'lh-body-canary';
        const canaries = [
          method,
          host.split('.')[0]!,
          path,
          query,
          ...Object.keys(headers),
          ...Object.values(headers),
          body,
        ];
        let status: number | undefined;
        let cleanRequests = 0;
        fixture.setBeforeEngine(async (request) => {
          if (new URL(request.url).pathname !== ENGINE_V1_ROUTES.verbAnswer) return;
          if (status === undefined) {
            status = await send(proxy, '/' + path + '?' + query, {
              method,
              headers: { Host: host, ...headers },
              body,
            });
          } else {
            assert.equal(await send(proxy), 200);
            cleanRequests++;
          }
        });
        const outcome = await fixture.run();
        assert.equal(status, disposition === 'blocked' ? 403 : 200, outcome.stderr);
        assert.equal(received(), cleanRequests + (disposition === 'allowed' ? 1 : 0));
        assert.equal(privacy(outcome)?.status, disposition === 'blocked' ? 'fail' : 'pass');
        const log = (await Bun.file(fixture.logFile).text()).toLowerCase();
        assert.ok(log.trim(), 'the proxy must emit a log');
        assert.deepEqual(
          canaries.filter((canary) => log.includes(canary.toLowerCase())),
          [],
        );
      }),
  );
}
