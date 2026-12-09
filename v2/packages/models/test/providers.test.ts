// Provider conformance suite (L0) + strict sort, prepared WAV, trust checks, and single-sender structural test.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { AttestationError } from 'tinfoil';
import { runModelProviderConformance } from '@olympus/memory-core/conformance/model-provider';
import {
  DEFAULT_LIMITS,
  isModelCallError,
  LEVEL_PRIVATE,
  type Limits,
  type ModelJob,
  type ModelSpec,
  type ModelSpendLedger,
} from '@olympus/memory-core';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  makeTempDir,
  test,
  type TempDirHandle,
} from '../../../testkit.ts';
import {
  createLocalProvider,
  createServerProvider,
  createTinfoilProvider,
  createVeniceProvider,
  LocalRunnerSupervisor,
  TRUST_LABELS,
} from '../src/index.ts';
import {
  makeSyntheticPcmWav,
  startFakeModelServer,
  writeFakeEmbedHelperScript,
  type FakeModelServer,
} from './helpers.ts';

let fakeServer: FakeModelServer;
let tempDir: TempDirHandle;
let embedHelperScript: string;
let supervisor: LocalRunnerSupervisor;
const createdConformanceFixtures: string[] = [];

function makeTestLedger(): ModelSpendLedger {
  let spent = 0;
  return {
    async checkDailyCap(bucket) {
      return {
        allowed: spent < DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
        bucket,
        spent_microusd: spent,
        cap_microusd: DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
      };
    },
    async recordSpend(entry) {
      spent += entry.cost_microusd;
    },
  };
}

function specFor(provider: string, job: ModelJob): ModelSpec {
  if (provider === 'local' && job === 'embed') {
    return {
      short_name: 'local-test-embed',
      provider: 'local',
      provider_model_id: 'embeddinggemma-2-litert-24d962e',
      trust_kind: 'local',
      trust_label: TRUST_LABELS.local,
      context_window: 2048,
      capabilities: { image_embed: true },
      min_ram_gb: 0,
      quirks: { runner: 'embed-stdio' },
    };
  }
  const trustKind =
    provider === 'local'
      ? 'local'
      : provider === 'tinfoil'
        ? 'sealed_hardware'
        : 'provider_promise';
  const quirks: Record<string, unknown> =
    provider === 'venice'
      ? {
          disable_thinking: true,
          pricing_microusd_per_1m_in: 130_000,
          pricing_microusd_per_1m_out: 260_000,
        }
      : provider === 'tinfoil'
        ? { pricing_microusd_per_1m_in: 600_000, pricing_microusd_per_1m_out: 1_450_000 }
        : {};
  return {
    short_name: `${provider}-test-${job}`,
    provider,
    provider_model_id: 'fake-model',
    trust_kind: trustKind,
    trust_label: TRUST_LABELS[trustKind],
    context_window: 32768,
    capabilities: { vision: true, structured_output: true },
    quirks,
  };
}

beforeAll(async () => {
  for (const [p, bytes] of [
    ['/tmp/synthetic.wav', makeSyntheticPcmWav(1, 16000)],
    ['/tmp/synthetic.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
  ] as const) {
    if (!existsSync(p)) {
      await writeFile(p, bytes);
      createdConformanceFixtures.push(p);
    } else if (p === '/tmp/synthetic.wav') {
      await writeFile(p, bytes);
    }
  }
  fakeServer = await startFakeModelServer();
  tempDir = await makeTempDir('olympus-models-providers-');
  embedHelperScript = await writeFakeEmbedHelperScript(tempDir.dir);
  supervisor = new LocalRunnerSupervisor({
    limits: DEFAULT_LIMITS,
    embedHelperCommand: [process.execPath, embedHelperScript],
    getFreeRamBytes: () => 32 * 1024 * 1024 * 1024,
    runners: {
      'llama-server': async () => ({
        kind: 'llama-server',
        baseUrl: fakeServer.baseUrl,
        apiKey: 'local-test-key',
        isAlive: () => true,
        stop: async () => undefined,
      }),
    },
  });
});

afterAll(async () => {
  await supervisor.stopAll();
  await fakeServer.close();
  await tempDir.cleanup();
  for (const p of createdConformanceFixtures) await unlink(p).catch(() => undefined);
});

// --- L0 ModelProvider conformance suite against all 4 adapters ---

runModelProviderConformance(
  () => ({
    provider: createServerProvider({
      baseUrl: fakeServer.baseUrl,
      apiKey: 'srv-key',
      limits: DEFAULT_LIMITS,
    }),
    specForJob: (job) => specFor('server', job),
  }),
  'ServerProvider',
);

runModelProviderConformance(
  () => ({
    provider: createTinfoilProvider({
      apiKey: 'tf-test-key',
      limits: DEFAULT_LIMITS,
      spending: makeTestLedger(),
      clientFactory: () => ({
        ready: async () => undefined,
        fetch: (input, init) =>
          fetch(`${fakeServer.baseUrl.replace(/\/v1$/, '')}${String(input)}`, init),
      }),
    }),
    specForJob: (job) => specFor('tinfoil', job),
  }),
  'TinfoilProvider',
);

runModelProviderConformance(
  () => ({
    provider: createVeniceProvider({
      apiKey: 'vn-test-key',
      baseUrl: fakeServer.baseUrl,
      limits: DEFAULT_LIMITS,
      spending: makeTestLedger(),
    }),
    specForJob: (job) => specFor('venice', job),
  }),
  'VeniceProvider',
);

runModelProviderConformance(
  () => ({
    provider: createLocalProvider({ supervisor, limits: DEFAULT_LIMITS }),
    specForJob: (job) => specFor('local', job),
  }),
  'LocalProvider',
);

// --- Structural single-sender & Amendment 8 checks ---

describe('Structural single-sender and limits invariants', () => {
  test('only transport.ts sends requests or uses timers, and only spend-gate.ts touches the spend ledger (excluding local-runner)', () => {
    const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full);
      }
    };
    walk(srcRoot);

    const violations: string[] = [];
    const socketMods = new Set([
      'node:http',
      'node:https',
      'node:net',
      'node:tls',
      'http',
      'https',
      'net',
      'tls',
    ]);
    const ledgerMethods = new Set(['recordSpend', 'checkDailyCap']);

    for (const file of files) {
      const rel = relative(srcRoot, file).replace(/\\/g, '/');
      if (rel.startsWith('local-runner/')) continue;
      const raw = readFileSync(file, 'utf8');
      const sf = ts.createSourceFile(rel, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

      const visit = (node: ts.Node): void => {
        // Amendment 8: no file in src/ (excluding local-runner owned by L3r) names DEFAULT_LIMITS.
        if (ts.isIdentifier(node) && node.text === 'DEFAULT_LIMITS') {
          violations.push(`${rel}: references DEFAULT_LIMITS`);
        }
        if (rel !== 'providers/transport.ts') {
          if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            if (socketMods.has(node.moduleSpecifier.text)) {
              violations.push(`${rel}: imports socket module ${node.moduleSpecifier.text}`);
            }
          }
          if (ts.isCallExpression(node)) {
            if (ts.isIdentifier(node.expression)) {
              const name = node.expression.text;
              if (name === 'fetch' || name === 'setTimeout' || name === 'setInterval') {
                violations.push(`${rel}: calls ${name}() outside transport.ts`);
              }
            } else if (ts.isPropertyAccessExpression(node.expression)) {
              const prop = node.expression.name.text;
              if (prop === 'fetch' || prop === 'request') {
                violations.push(`${rel}: calls .${prop}() outside transport.ts`);
              }
            }
          }
        }
        if (rel !== 'providers/spend-gate.ts') {
          if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const prop = node.expression.name.text;
            if (ledgerMethods.has(prop)) {
              violations.push(`${rel}: calls .${prop}() outside spend-gate.ts`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(violations).toEqual([]);
  });
});

// --- Provider-specific security, strict sort, prepared WAV, and error-wrapping guarantees ---

describe('Provider-specific guarantees', () => {
  test('tinfoil checks sealed hardware via typed SDK errors only, redacts key, and classifies connect timeout as unavailable', async () => {
    let fetchCalled = false;
    const secretKey = 'tf-secret-never-leak-999';
    const provider = createTinfoilProvider({
      apiKey: secretKey,
      limits: DEFAULT_LIMITS,
      spending: makeTestLedger(),
      clientFactory: () => ({
        ready: async () => {
          throw new AttestationError(`Enclave measurement mismatch while using ${secretKey}`);
        },
        fetch: async () => {
          fetchCalled = true;
          return new Response('{}');
        },
      }),
    });
    let caught: unknown;
    try {
      await provider.run('answer', specFor('tinfoil', 'answer'), {
        question: 'Test?',
        system_prompt: 'Answer.',
        evidence: [],
      });
    } catch (err) {
      caught = err;
    }
    expect(fetchCalled).toBe(false);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('provider_error');
      expect(caught.retryable).toBe(false);
      expect(caught.message).toContain('attestation');
      expect(caught.message).not.toContain(secretKey);
    }

    // Plain untyped Error mentioning "attestation" is NOT classified by regex — treated as unreachable preflight.
    const plainErrProvider = createTinfoilProvider({
      apiKey: 'tf-key',
      limits: DEFAULT_LIMITS,
      spending: makeTestLedger(),
      clientFactory: () => ({
        ready: async () => {
          throw new Error('network failed while fetching attestation endpoint');
        },
        fetch: async () => new Response('{}'),
      }),
    });
    let plainErr: unknown;
    try {
      await plainErrProvider.run('answer', specFor('tinfoil', 'answer'), {
        question: 'Q?',
        system_prompt: 'S',
        evidence: [],
      });
    } catch (err) {
      plainErr = err;
    }
    expect(isModelCallError(plainErr)).toBe(true);
    if (isModelCallError(plainErr)) expect(plainErr.kind).toBe('unavailable');

    // Connect/ready stall classifies as unavailable (eligible for failover).
    const slowProvider = createTinfoilProvider({
      apiKey: 'tf-key',
      limits: { ...DEFAULT_LIMITS, MODEL_CONNECT_TIMEOUT_MS: 30 },
      spending: makeTestLedger(),
      clientFactory: () => ({
        ready: () => new Promise(() => undefined),
        fetch: async () => new Response('{}'),
      }),
    });
    let timeoutErr: unknown;
    try {
      await slowProvider.run('answer', specFor('tinfoil', 'answer'), {
        question: 'Q?',
        system_prompt: 'S',
        evidence: [],
      });
    } catch (err) {
      timeoutErr = err;
    }
    expect(isModelCallError(timeoutErr)).toBe(true);
    if (isModelCallError(timeoutErr)) expect(timeoutErr.kind).toBe('unavailable');
  });

  test('tinfoil /v1/decisions computes non-zero billed spend and rejects malformed probabilities as bad_output', async () => {
    const provider = createTinfoilProvider({
      apiKey: 'tf-key',
      limits: DEFAULT_LIMITS,
      spending: makeTestLedger(),
      clientFactory: () => ({
        ready: async () => undefined,
        fetch: (input, init) =>
          fetch(`${fakeServer.baseUrl.replace(/\/v1$/, '')}${String(input)}`, init),
      }),
    });
    const decisionSpec: ModelSpec = {
      ...specFor('tinfoil', 'sort'),
      quirks: {
        tinfoil_endpoint: 'decisions',
        pricing_microusd_per_1m_in: 60_000,
        pricing_microusd_per_1m_out: 0,
      },
    };
    const res = await provider.run('sort', decisionSpec, {
      policy_prompt: 'Keep private things Secure.',
      items: [{ item_id: 'd1', window_index: 0, text: 'Public newsletter.' }],
    });
    expect(res.output.verdicts).toHaveLength(1);
    expect(res.output.verdicts[0]?.level).toBe(LEVEL_PRIVATE);
    expect(res.spend.cost_microusd).toBeGreaterThan(0);

    const badProbProvider = createTinfoilProvider({
      apiKey: 'tf-key',
      limits: DEFAULT_LIMITS,
      spending: makeTestLedger(),
      clientFactory: () => ({
        ready: async () => undefined,
        fetch: async () =>
          new Response(JSON.stringify({ answers: [{ probabilities: [] }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      }),
    });
    let caught: unknown;
    try {
      await badProbProvider.run('sort', decisionSpec, {
        policy_prompt: 'P',
        items: [{ item_id: 'd1', window_index: 0, text: 't' }],
      });
    } catch (err) {
      caught = err;
    }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) expect(caught.kind).toBe('bad_output');
  });

  test('strict sort output: rejects missing id, unknown item/window, duplicates, count mismatch, and invalid level', async () => {
    const badPayloads = [
      JSON.stringify({
        verdicts: [
          { window_index: 0, level: 0, reason: 'ok' },
          { item_id: 'i2', window_index: 1, level: 10, reason: 'ok' },
        ],
      }),
      JSON.stringify({
        verdicts: [
          { item_id: 'i1', window_index: 9, level: 0, reason: 'ok' },
          { item_id: 'i2', window_index: 1, level: 10, reason: 'ok' },
        ],
      }),
      JSON.stringify({
        verdicts: [
          { item_id: 'i1', window_index: 0, level: 0, reason: 'ok' },
          { item_id: 'i1', window_index: 0, level: 10, reason: 'ok' },
        ],
      }),
      JSON.stringify({
        verdicts: [
          { item_id: 'i1', window_index: 0, level: 99, reason: 'ok' },
          { item_id: 'i2', window_index: 1, level: 10, reason: 'ok' },
        ],
      }),
      JSON.stringify({
        verdicts: [
          { item_id: 'i1', window_index: 0, level: 'maybe', reason: 'ok' },
          { item_id: 'i2', window_index: 1, level: 10, reason: 'ok' },
        ],
      }),
      JSON.stringify({ verdicts: [{ item_id: 'i1', window_index: 0, level: 0, reason: 'ok' }] }),
    ];

    for (const badContent of badPayloads) {
      const srv = await startFakeModelServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(200);
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: badContent } }] }));
      });
      try {
        const provider = createServerProvider({
          baseUrl: srv.baseUrl,
          apiKey: 'k',
          limits: DEFAULT_LIMITS,
        });
        let caught: unknown;
        try {
          await provider.run('sort', specFor('server', 'sort'), {
            policy_prompt: 'Sort.',
            items: [
              { item_id: 'i1', window_index: 0, text: 'hello' },
              { item_id: 'i2', window_index: 1, text: 'world' },
            ],
          });
        } catch (err) {
          caught = err;
        }
        expect(isModelCallError(caught)).toBe(true);
        if (isModelCallError(caught)) expect(caught.kind).toBe('bad_output');
      } finally {
        await srv.close();
      }
    }
  });

  test('every adapter path wraps JSON and file errors into ModelCallError', async () => {
    const badJsonServer = await startFakeModelServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not-valid-json');
    });
    try {
      const provider = createServerProvider({
        baseUrl: badJsonServer.baseUrl,
        apiKey: 'k',
        limits: DEFAULT_LIMITS,
      });
      let jsonErr: unknown;
      try {
        await provider.run('answer', specFor('server', 'answer'), {
          question: 'Q?',
          system_prompt: 'S',
          evidence: [],
        });
      } catch (err) {
        jsonErr = err;
      }
      expect(isModelCallError(jsonErr)).toBe(true);
      if (isModelCallError(jsonErr)) expect(jsonErr.kind).toBe('bad_output');

      let fileErr: unknown;
      try {
        await provider.run('transcribe', specFor('server', 'transcribe'), {
          audio_path: '/tmp/definitely-missing-olympus-file.wav',
        });
      } catch (err) {
        fileErr = err;
      }
      expect(isModelCallError(fileErr)).toBe(true);
      if (isModelCallError(fileErr)) expect(fileErr.kind).toBe('provider_error');

      let imgFileErr: unknown;
      try {
        await provider.run('see', specFor('server', 'see'), {
          image_path: '/tmp/definitely-missing-olympus-img.jpg',
          mime_type: 'image/jpeg',
          prompt: 'read',
        });
      } catch (err) {
        imgFileErr = err;
      }
      expect(isModelCallError(imgFileErr)).toBe(true);
      if (isModelCallError(imgFileErr)) expect(imgFileErr.kind).toBe('provider_error');
    } finally {
      await badJsonServer.close();
    }
  });

  test('transcribe accepts prepared 16 kHz mono 16-bit WAV and refuses wrong format, metadata chunks, or over-cap audio without sending', async () => {
    const srv = await startFakeModelServer();
    try {
      const limits: Limits = { ...DEFAULT_LIMITS, AUDIO_CHUNK_MAX_SECONDS: 4 };
      const provider = createServerProvider({ baseUrl: srv.baseUrl, apiKey: 'k', limits });

      // Valid prepared WAV succeeds with one request.
      const goodWav = join(tempDir.dir, 'good.wav');
      await writeFile(goodWav, makeSyntheticPcmWav(2, 16000));
      const ok = await provider.run('transcribe', specFor('server', 'transcribe'), {
        audio_path: goodWav,
      });
      expect(ok.output.text).toBe('Synthetic audio transcript.');
      const sentBeforeRefusals = srv.requests.filter((r) => r.method === 'POST').length;

      // 1. Wrong sample rate (8 kHz) refused before sending.
      const wrongRate = join(tempDir.dir, '8khz.wav');
      await writeFile(wrongRate, makeSyntheticPcmWav(1, 8000));
      let errRate: unknown;
      try {
        await provider.run('transcribe', specFor('server', 'transcribe'), {
          audio_path: wrongRate,
        });
      } catch (err) {
        errRate = err;
      }
      expect(isModelCallError(errRate) && /16 kHz/i.test(errRate.message)).toBe(true);

      // 2. Unstripped LIST metadata chunk refused before sending.
      const baseWav = makeSyntheticPcmWav(1, 16000);
      const listChunk = Buffer.from('LIST\x04\x00\x00\x00INFO', 'binary');
      const withMeta = Buffer.concat([baseWav, listChunk]);
      withMeta.writeUInt32LE(withMeta.byteLength - 8, 4);
      const metaWav = join(tempDir.dir, 'meta.wav');
      await writeFile(metaWav, withMeta);
      let errMeta: unknown;
      try {
        await provider.run('transcribe', specFor('server', 'transcribe'), { audio_path: metaWav });
      } catch (err) {
        errMeta = err;
      }
      expect(isModelCallError(errMeta) && /metadata/i.test(errMeta.message)).toBe(true);

      // 3. Over model max_audio_seconds quirk refused before sending.
      const threeSec = join(tempDir.dir, 'three.wav');
      await writeFile(threeSec, makeSyntheticPcmWav(3, 16000));
      let errQuirk: unknown;
      try {
        await provider.run(
          'transcribe',
          { ...specFor('server', 'transcribe'), quirks: { max_audio_seconds: 2 } },
          { audio_path: threeSec },
        );
      } catch (err) {
        errQuirk = err;
      }
      expect(isModelCallError(errQuirk) && /max_audio_seconds/i.test(errQuirk.message)).toBe(true);

      // 4. Over AUDIO_CHUNK_MAX_SECONDS refused before sending.
      const fiveSec = join(tempDir.dir, 'five.wav');
      await writeFile(fiveSec, makeSyntheticPcmWav(5, 16000));
      let errLimit: unknown;
      try {
        await provider.run('transcribe', specFor('server', 'transcribe'), { audio_path: fiveSec });
      } catch (err) {
        errLimit = err;
      }
      expect(isModelCallError(errLimit) && /AUDIO_CHUNK_MAX_SECONDS/i.test(errLimit.message)).toBe(
        true,
      );

      expect(srv.requests.filter((r) => r.method === 'POST').length).toBe(sentBeforeRefusals);
    } finally {
      await srv.close();
    }
  });

  test('venice verifies privacy class from /models and sends privacy venice_parameters', async () => {
    const provider = createVeniceProvider({
      apiKey: 'vn-key',
      baseUrl: fakeServer.baseUrl,
      limits: DEFAULT_LIMITS,
      spending: makeTestLedger(),
    });

    const beforePosts = fakeServer.requests.filter((r) => r.method === 'POST').length;
    await provider.run('answer', specFor('venice', 'answer'), {
      question: 'Q?',
      system_prompt: 'S',
      evidence: [],
    });
    const posts = fakeServer.requests.filter((r) => r.method === 'POST');
    expect(posts.length).toBe(beforePosts + 1);
    const parsedBody = JSON.parse(posts[beforePosts]!.body) as {
      venice_parameters?: Record<string, unknown>;
    };
    expect(parsedBody.venice_parameters?.enable_web_search).toBe('off');
    expect(parsedBody.venice_parameters?.include_venice_system_prompt).toBe(false);
    expect(parsedBody.venice_parameters?.disable_thinking).toBe(true);
  });

  test('enforces provider byte/length cap quirks and splits embed/rerank into bounded batches', async () => {
    const serverProvider = createServerProvider({
      baseUrl: fakeServer.baseUrl,
      apiKey: 'srv-key',
      limits: DEFAULT_LIMITS,
    });
    const reqCountBefore = fakeServer.requests.filter((r) => r.method === 'POST').length;

    let imgErr: unknown;
    try {
      await serverProvider.run(
        'see',
        { ...specFor('server', 'see'), quirks: { max_image_bytes: 4 } },
        { image_bytes: new Uint8Array(16), mime_type: 'image/jpeg', prompt: 'read' },
      );
    } catch (err) {
      imgErr = err;
    }
    expect(isModelCallError(imgErr) && imgErr.message.includes('max_image_bytes')).toBe(true);

    let charErr: unknown;
    try {
      await serverProvider.run(
        'rerank',
        { ...specFor('server', 'rerank'), quirks: { max_input_chars: 5 } },
        { query: 'q', documents: [{ id: 'd1', text: 'too long text' }] },
      );
    } catch (err) {
      charErr = err;
    }
    expect(isModelCallError(charErr) && charErr.message.includes('max_input_chars')).toBe(true);
    expect(fakeServer.requests.filter((r) => r.method === 'POST').length).toBe(reqCountBefore);

    const localProvider = createLocalProvider({ supervisor, limits: DEFAULT_LIMITS });
    let embedTicks = 0;
    const embedRes = await localProvider.run(
      'embed',
      { ...specFor('local', 'embed'), quirks: { runner: 'embed-stdio', max_batch_items: 2 } },
      {
        items: [
          { id: 'e1', task: 'document', text: 'a' },
          { id: 'e2', task: 'document', text: 'b' },
          { id: 'e3', task: 'document', text: 'c' },
          { id: 'e4', task: 'document', text: 'd' },
          { id: 'e5', task: 'document', text: 'e' },
        ],
      },
      {
        onProgress: () => {
          embedTicks += 1;
        },
      },
    );
    expect(embedRes.output.vectors.map((v) => v.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(embedTicks).toBe(3);

    const reqsBefore = fakeServer.requests.filter((r) => r.method === 'POST').length;
    let rerankTicks = 0;
    const rerankRes = await serverProvider.run(
      'rerank',
      { ...specFor('server', 'rerank'), quirks: { max_batch_items: 2 } },
      {
        query: 'invoice',
        top_n: 2,
        documents: [
          { id: 'd1', text: 'pasta recipe' },
          { id: 'd2', text: 'garden notes' },
          { id: 'd3', text: 'meeting agenda' },
          { id: 'd4', text: 'Invoice #999 target' },
          { id: 'd5', text: 'weather report' },
        ],
      },
      {
        onProgress: () => {
          rerankTicks += 1;
        },
      },
    );
    expect(fakeServer.requests.filter((r) => r.method === 'POST').length - reqsBefore).toBe(3);
    expect(rerankTicks).toBe(3);
    expect(rerankRes.output.results).toHaveLength(2);
    expect(rerankRes.output.results[0]?.id).toBe('d4');
  });
});
