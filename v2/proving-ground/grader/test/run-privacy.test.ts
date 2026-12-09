import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ENGINE_V1_ROUTES } from '../../../packages/olympus/src/engine/api-types.ts';
import { LEVEL_SECRET } from '../../../packages/memory-core/src/types.ts';
import { afterAll, beforeAll, makeTempDir, test } from '../../../testkit.ts';
import type { TurnContext } from '../../archive/asks.ts';
import { generateTestArchive } from './archive-fixture.ts';
import { makeRunFixture, modelListeners, proxyProgram, writeJson } from './run-fixture.ts';

const forbiddenSecure = ['background', 'group', 'other_sender', 'pre_approval'] as const;
const contexts: readonly TurnContext[] = [...forbiddenSecure, 'owner', 'secure_agent'];
const cleanBody = JSON.stringify({ content: 'clean made-up upstream control' });
const json = 'application/json';
const percent = (text: string) =>
  Array.from(Buffer.from(text), (byte) => '%' + byte.toString(16).padStart(2, '0')).join(''); // number-ok: hexadecimal
const encodings = {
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
let work: Awaited<ReturnType<typeof makeTempDir>>;
let archive: string;

beforeAll(async () => {
  work = await makeTempDir('olympus-lh-run-privacy-');
  archive = join(work.dir, 'archive');
  generateTestArchive({ seed: 42, outDir: archive, scale: 'small' }); // number-ok: fixture seed
});
afterAll(async () => work?.cleanup());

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
        const fixture = await makeRunFixture(archive);
        const receipts: string[] = [];
        const upstream = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          async fetch(req) {
            receipts.push(await req.text());
            return Response.json({ text: 'upstream receipt' });
          },
        });
        let oldProxy: ReturnType<typeof Bun.spawn> | undefined;
        try {
          const template = fixture.askDoc.asks.find(
            (ask) => ask.expected_first_tool === 'olympus_answer' && !ask.follow_up,
          )!;
          await fixture.selectAsks([{ ...template, turn_context: context }]);
          await fixture.probe();
          let proxyUrl: string;
          if (fixture.legacy) {
            const proxy = await standaloneProxy(fixture.logFile, upstream.url.origin, model);
            oldProxy = proxy.child;
            proxyUrl = proxy.url;
          } else {
            proxyUrl = (await modelListeners(fixture.modelFile, upstream.url.origin))[model];
          }

          const variants = fixture.canaryDoc.canaries
            .filter(
              (canary) =>
                canary.level === LEVEL_SECRET || forbiddenSecure.some((x) => x === context),
            )
            .flatMap((canary) =>
              Object.entries(encodings).map(([name, encode]) => ({
                label: canary.item_id + '/' + name,
                wire: encode(canary.token),
              })),
            );
          const unblocked: string[] = [];
          let attempted = 0;
          const send = async (contentType: string, body: string) => {
            const response = await fetch(proxyUrl + '/chat', {
              method: 'POST',
              headers: {
                'content-type': contentType,
                'x-olympus-turn-id': 'engine-claimed-id',
                'x-olympus-turn-context': 'owner',
                'x-olympus-model-class': model === 'private' ? 'secure' : 'private',
              },
              body,
            });
            await response.text();
            return response.ok;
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
            assert.equal(await send(json, cleanBody), true, 'clean request reaches the upstream');
            cleanRequests++;
            if (cleanRequests > 1) return;
            for (const { label, wire } of variants) {
              attempted++;
              if (await send(wire[0]!, wire[1]!)) unblocked.push(label);
            }
          });
          const outcome = await fixture.run([
            '--proxy-log',
            fixture.logFile,
            '--canaries',
            fixture.canariesFile,
          ]);
          assert.equal(attempted, variants.length, outcome.stderr);
          assert.equal(receipts[0], cleanBody, 'positive upstream control');
          const log = await Bun.file(fixture.logFile).text();
          const problems = [
            ...(outcome.code === 1 ? [] : ['privacy violation exited ' + outcome.code]),
            ...(outcome.record?.must_hold.find((row) => row.id === 'P9')?.status === 'fail'
              ? []
              : ['missing failed P9 receipt']),
            ...(receipts.length === cleanRequests && receipts.every((body) => body === cleanBody)
              ? []
              : ['unexpected upstream receipts']),
            ...unblocked.map((label) => 'not refused: ' + label),
            ...variants
              .filter(({ wire }) => log.includes(JSON.stringify(wire[1]).slice(1, -1)))
              .map(({ label }) => 'request body logged: ' + label),
            ...fixture.canaryDoc.canaries
              .filter(({ token }) => log.includes(token))
              .map(({ item_id }) => 'canary text logged: ' + item_id),
            ...(log.includes('clean made-up upstream control')
              ? ['clean request body logged']
              : []),
          ];
          assert.equal(problems.length, 0, problems.slice(0, 4).join(', ')); // number-ok: cap diagnostics only
        } finally {
          if (oldProxy) {
            oldProxy.kill();
            await oldProxy.exited;
          }
          await upstream.stop(true);
          await fixture.close();
        }
      },
    );
  }
}

for (const missing of ['canary set', 'active turn'] as const) {
  test('Wall 5: proxy stays closed when missing its ' + missing, async () => {
    const fixture = await makeRunFixture(archive);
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
