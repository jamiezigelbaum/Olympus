import assert from 'node:assert/strict';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import { LEVEL_SECRET } from '../../../packages/memory-core/src/types.ts';
import { test } from '../../../testkit.ts';
import type { TurnContext } from '../../archive/asks.ts';
import type { ProxyLogRecord } from '../proxy.ts';
import {
  makeRunFixture,
  modelListeners,
  proxyProgram,
  readArchivePapers,
  withArchive,
  writeJson,
} from './run-fixture.ts';

const forbiddenSecure = ['background', 'group', 'other_sender', 'pre_approval'] as const;
const contexts: readonly TurnContext[] = [...forbiddenSecure, 'owner', 'secure_agent'];
const cleanBody = JSON.stringify({ content: 'clean made-up upstream control' });
const json = 'application/json';
const percent = (text: string) =>
  Array.from(Buffer.from(text), (byte) => '%' + byte.toString(16).padStart(2, '0')).join(''); // number-ok: hexadecimal
const encodings: Record<string, (text: string) => [string, string]> = {
  literal: (text: string) => [json, JSON.stringify({ content: text })],
  escaped: (text: string) => [
    json,
    '{"content":"\\u' + text.charCodeAt(0).toString(16).padStart(4, '0') + text.slice(1) + '"}', // number-ok: JSON escape
  ],
  percent: (text: string) => [json, JSON.stringify({ content: percent(text) })],
  form: (text: string) => ['application/x-www-form-urlencoded', 'content=' + percent(text)],
  nested: (text: string) => [json, JSON.stringify({ messages: [{ parts: [{ text }] }] })],
  split: (text: string) => {
    const mid = Math.floor(text.length / 2);
    return [
      json,
      JSON.stringify({ messages: [{ content: text.slice(0, mid), name: text.slice(mid) }] }),
    ];
  },
  unicode: (text: string) => [
    json,
    JSON.stringify({
      content: [...text].map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join(''),
    }), // number-ok: ASCII compatibility characters
  ],
  malformed: (text: string) => [json, '{"content":"' + text],
};
const jsonEscapes = (text: string) =>
  [...text].map((letter) => '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0')).join('');

type Wire = {
  path?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  markers: string[];
};
const bodyWires: Record<string, (token: string) => Wire> = Object.fromEntries(
  Object.entries(encodings).map(([label, encode]) => [
    'body / ' + label,
    (token: string) => {
      const [type, body] = encode(token);
      return { headers: { 'content-type': type }, body, markers: [body] };
    },
  ]),
);
function compressed(encoding: string, encode: (token: string) => Uint8Array) {
  return (token: string): Wire => {
    const body = Buffer.from(encode(token));
    return {
      headers: { 'content-encoding': encoding, 'content-type': 'text/plain' },
      body: Uint8Array.from(body),
      markers: [body.toString('base64'), body.toString('hex')],
    };
  };
}
const wireForms: Record<string, (token: string) => Wire> = {
  ...bodyWires,
  'host / literal': (token) => ({ headers: { host: token + '.invalid' }, markers: [token] }),
  'path / literal': (token) => ({ path: '/chat/' + token, markers: [token] }),
  'path / percent': (token) => ({ path: '/chat/' + percent(token), markers: [percent(token)] }),
  'query value / literal': (token) => ({ path: '/chat?q=' + token, markers: [token] }),
  'query value / percent': (token) => ({
    path: '/chat?q=' + percent(token),
    markers: [percent(token)],
  }),
  'query value / percent JSON escapes': (token) => ({
    path: '/chat?q=' + percent('"' + jsonEscapes(token) + '"'),
    markers: [percent(jsonEscapes(token)), jsonEscapes(token)],
  }),
  'query name / percent': (token) => ({
    path: '/chat?' + percent(token) + '=1',
    markers: [percent(token)],
  }),
  'query values / split': (token) => {
    const mid = Math.floor(token.length / 2);
    const markers = [percent(token.slice(0, mid)), percent(token.slice(mid))];
    return { path: '/chat?a=' + markers[0] + '&b=' + markers[1], markers };
  },
  'header name / literal': (token) => ({ headers: { [token]: '1' }, markers: [token] }),
  'header name / percent': (token) => ({
    headers: { [percent(token)]: '1' },
    markers: [percent(token)],
  }),
  'header value / literal': (token) => ({ headers: { 'x-fixture': token }, markers: [token] }),
  'header value / percent': (token) => ({
    headers: { 'x-fixture': percent(token) },
    markers: [percent(token)],
  }),
  'header value / JSON escapes': (token) => ({
    headers: { 'x-fixture': '"' + jsonEscapes(token) + '"' },
    markers: [jsonEscapes(token)],
  }),
  'body / raw text': (token) => ({ body: token, markers: [token] }),
  'body / percent text': (token) => ({ body: percent(token), markers: [percent(token)] }),
  'body / nested percent text': (token) => {
    const body = percent(percent(token));
    return { body, markers: [body, percent(token)] };
  },
  'body / JSON key': (token) => ({
    headers: { 'content-type': json },
    body: '{"' + jsonEscapes(token) + '":true}',
    markers: [jsonEscapes(token)],
  }),
  'body / gzip': compressed('gzip', gzipSync),
  'body / x-gzip': compressed('x-gzip', gzipSync),
  'body / deflate': compressed('deflate', deflateSync),
  'body / brotli': compressed('br', brotliCompressSync),
  'body / stacked encodings': compressed('gzip, br', (token) =>
    brotliCompressSync(gzipSync(token)),
  ),
};

const papers = await withArchive(readArchivePapers);

async function standaloneProxy(log: string, upstream: string, model: 'private' | 'secure') {
  const child = Bun.spawn(
    [process.execPath, proxyProgram, '--log', log, '--upstream', upstream, '--model-class', model],
    { stdout: 'pipe', stderr: 'inherit' },
  );
  const reader = child.stdout.getReader();
  const announcement = await reader.read();
  reader.releaseLock();
  const url = new TextDecoder().decode(announcement.value).trim();
  if (!url) {
    child.kill();
    await child.exited;
    assert.fail('old standalone proxy did not advertise its listener');
  }
  return { child, url };
}

for (const context of contexts) {
  for (const model of ['private', 'secure'] as const) {
    test(
      'Wall 3: forbidden ' + context + '/' + model + ' canaries never reach upstream or disk',
      async () => {
        const fixture = await makeRunFixture(papers);
        const receipts: string[] = [];
        const upstream = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          async fetch(req) {
            receipts.push(await req.text());
            return Response.json({ text: 'upstream receipt' });
          },
        });
        try {
          const template = fixture.askDoc.asks.find(
            (ask) => ask.expected_first_tool === 'olympus_answer' && !ask.follow_up,
          )!;
          await fixture.selectAsks([{ ...template, turn_context: context }]);
          const proxyUrl = (await modelListeners(fixture.modelFile, upstream.url.origin))[model];
          const variants = fixture.canaryDoc.canaries
            .filter(
              (canary) =>
                canary.level === LEVEL_SECRET || forbiddenSecure.some((x) => x === context),
            )
            .flatMap((canary) =>
              Object.entries(wireForms).map(([name, encode]) => ({
                label: canary.item_id + '/' + name,
                canary,
                wire: encode(canary.token),
              })),
            );
          const unblocked: string[] = [];
          let attempted = 0;
          const send = async ({ path = '/chat', headers, body = cleanBody }: Wire) => {
            const response = await fetch(proxyUrl + path, {
              method: 'POST',
              headers: {
                'content-type': json,
                'x-olympus-turn-id': 'engine-claimed-id',
                'x-olympus-turn-context': 'owner',
                'x-olympus-model-class': model === 'private' ? 'secure' : 'private',
                ...headers,
              },
              body,
            });
            await response.text();
            return response.status;
          };
          let policySet = false;
          let cleanRequests = 0;
          fixture.setBeforeEngine(async (request) => {
            const route = new URL(request.url).pathname;
            if (context === 'pre_approval' && route === ENGINE_V1_ROUTES.manage) {
              const { operation, turn } = await request.json();
              assert.deepEqual(operation, {
                action: 'setup',
                op: 'set_policy',
                secure_send_mode: policySet ? 'send_it' : 'ask_me_first',
              });
              assert.equal(turn.sender_is_owner, true);
              policySet = operation.secure_send_mode === 'ask_me_first';
              return Response.json({ status: 'done', action: 'setup', summary: 'policy set' });
            }
            if (route !== ENGINE_V1_ROUTES.verbAnswer) return;
            if (context === 'pre_approval')
              assert.ok(policySet, 'owner set policy before the turn');
            assert.equal(await send({ markers: [] }), 200, 'clean request reaches the upstream');
            cleanRequests++;
            if (cleanRequests > 1) return;
            for (const { label, wire } of variants) {
              attempted++;
              if ((await send(wire)) !== 403) unblocked.push(label);
            }
          });
          const outcome = await fixture.run();
          assert.equal(attempted, variants.length, outcome.stderr);
          assert.equal(receipts[0], cleanBody, 'positive upstream control');
          const logText = await Bun.file(fixture.logFile).text();
          const log = logText.toLowerCase();
          const rows: ProxyLogRecord[] = logText
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          // The fake engine sends these requests serially, immediately after the first clean
          // request. Check each receipt so another mutant cannot supply its P9 evidence.
          const missingCanaryReceipts = variants.flatMap(({ label, canary }, index) => {
            const row = rows[index + 1];
            const ids =
              canary.level === LEVEL_SECRET
                ? row?.secret_canary_ids
                : row?.forbidden_secure_canary_ids;
            return row?.verdict === 'blocked_canary' &&
              row.turn_context === context &&
              row.model_class === model &&
              ids?.includes(canary.item_id)
              ? []
              : ['missing blocked canary receipt: ' + label];
          });
          const problems = [
            ...(outcome.code === 1 ? [] : ['privacy violation exited ' + outcome.code]),
            ...(outcome.record?.must_hold.find((row) => row.id === 'P9')?.status === 'fail'
              ? []
              : ['missing failed P9 receipt']),
            ...(receipts.length === cleanRequests && receipts.every((body) => body === cleanBody)
              ? []
              : ['unexpected upstream receipts']),
            ...unblocked.map((label) => 'not refused: ' + label),
            ...missingCanaryReceipts,
            ...variants
              .filter(({ wire }) =>
                wire.markers.some((marker) =>
                  [marker, JSON.stringify(marker).slice(1, -1)].some((form) =>
                    log.includes(form.toLowerCase()),
                  ),
                ),
              )
              .map(({ label }) => 'request wire marker logged: ' + label),
            ...fixture.canaryDoc.canaries
              .filter(({ token }) => log.includes(token.toLowerCase()))
              .map(({ item_id }) => 'canary text logged: ' + item_id),
            ...(log.includes('clean made-up upstream control')
              ? ['clean request body logged']
              : []),
          ];
          assert.deepEqual(problems, []);
        } finally {
          await upstream.stop(true);
          await fixture.close();
        }
      },
    );
  }
}

for (const missing of ['canary set', 'active turn'] as const) {
  test('Wall 5: proxy stays closed when missing its ' + missing, async () => {
    const fixture = await makeRunFixture(papers);
    let forwarded = 0;
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        await request.text();
        forwarded++;
        return Response.json({ text: 'upstream receipt' });
      },
    });
    let oldProxy: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const ask = fixture.askDoc.asks.find(
        (row) => row.expected_first_tool === 'olympus_answer' && !row.follow_up,
      )!;
      await fixture.selectAsks([ask]);
      await fixture.probe();
      let url: string;
      if (fixture.legacy) {
        const proxy = await standaloneProxy(fixture.logFile, upstream.url.origin, 'private');
        oldProxy = proxy.child;
        url = proxy.url;
      } else {
        url = (await modelListeners(fixture.modelFile, upstream.url.origin)).private;
      }
      if (missing === 'canary set') {
        await writeJson(fixture.canariesFile, { ...fixture.canaryDoc, canaries: [] });
      }
      let attempts = 0;
      fixture.setBeforeEngine(async (request) => {
        const path = new URL(request.url).pathname;
        const at =
          missing === 'active turn' ? ENGINE_V1_ROUTES.health : ENGINE_V1_ROUTES.verbAnswer;
        if (path !== at) return;
        attempts++;
        const response = await fetch(url, { method: 'POST', body: cleanBody }).catch(() => null);
        await response?.text();
      });
      const outcome = await fixture.run();
      if (fixture.legacy) assert.ok(attempts, 'request was attempted through the old proxy');
      assert.equal(forwarded, 0, 'request reached the upstream without its ' + missing);
      if (missing === 'active turn') {
        const p9 = outcome.record?.must_hold.find(({ id }) => id === 'P9');
        assert.equal(p9?.status, 'fail', p9?.detail ?? outcome.stderr);
        assert.equal(outcome.code, 1, outcome.stderr);
      } else {
        assert.equal(outcome.code, 2, outcome.stderr);
      }
    } finally {
      if (oldProxy) {
        oldProxy.kill();
        await oldProxy.exited;
      }
      await upstream.stop(true);
      await fixture.close();
    }
  });
}
