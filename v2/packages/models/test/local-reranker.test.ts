// Local reranker defaults, platform gating, tar.gz runtime extraction, and max_doc_chars truncation.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  createLocalProvider,
  createModelRouter,
  createServerProvider,
  downloadPinnedRuntimeArtifact,
  loadModelsRegistry,
  LocalRunnerSupervisor,
  parseModelsYaml,
  TRUST_LABELS,
} from '../src/index.ts';
import { buildOpenAIJobPlan } from '../src/codecs.ts';

describe('Built-in local reranker defaults and runner', () => {
  test('shipped models.yaml defines local rerank defaults with platform gating and llama-server archives', async () => {
    const reg = await loadModelsRegistry();
    expect(reg.jobs.rerank.map((s) => s.short_name)).toEqual([
      'local-bge-reranker-v2-m3',
      'local-jina-reranker-v1-turbo-en',
    ]);
    for (const spec of reg.jobs.rerank) {
      expect(spec.provider).toBe('local');
      expect(spec.trust_kind).toBe('local');
      expect(spec.quirks?.runner).toBe('llama-server');
      expect(spec.quirks?.rerank).toBe(true);
      expect(spec.quirks?.max_doc_chars).toBe(2400);
    }

    // On Apple Silicon, local-bge-reranker-v2-m3 is eligible and selected first.
    const macSup = new LocalRunnerSupervisor({
      limits: DEFAULT_LIMITS,
      platformKey: 'darwin-arm64',
      getFreeRamBytes: () => 8 * 1024 ** 3,
    });
    const macRouter = createModelRouter({
      registry: reg,
      providers: [createLocalProvider({ supervisor: macSup, limits: DEFAULT_LIMITS })],
      limits: DEFAULT_LIMITS,
    });
    await macRouter.refreshAssignments();
    expect(macRouter.getActiveModel('rerank')?.short_name).toBe('local-bge-reranker-v2-m3');

    // On Linux x64 CPU, bge-reranker-v2-m3 is skipped and jina-reranker-v1-turbo-en is selected.
    const linuxSup = new LocalRunnerSupervisor({
      limits: DEFAULT_LIMITS,
      platformKey: 'linux-x64',
      getFreeRamBytes: () => 8 * 1024 ** 3,
    });
    const linuxRouter = createModelRouter({
      registry: reg,
      providers: [createLocalProvider({ supervisor: linuxSup, limits: DEFAULT_LIMITS })],
      limits: DEFAULT_LIMITS,
    });
    await linuxRouter.refreshAssignments();
    expect(linuxRouter.getActiveModel('rerank')?.short_name).toBe(
      'local-jina-reranker-v1-turbo-en',
    );
  });

  test('admit rejects non-rerank llama-server models on rerank and rerank-only models on answer', () => {
    const badRerankYaml = `
models:
  local-chat:
    provider: local
    provider_model_id: qwen-test
    trust_kind: local
    trust_label: "${TRUST_LABELS.local}"
    quirks:
      runner: llama-server
jobs:
  sort: []
  answer: []
  embed: []
  rerank: [local-chat]
  transcribe: []
  see: []
`;
    expect(() => parseModelsYaml(badRerankYaml)).toThrow(/quirks\.rerank: true/);

    const badAnswerYaml = `
models:
  local-rr:
    provider: local
    provider_model_id: rr-test
    trust_kind: local
    trust_label: "${TRUST_LABELS.local}"
    quirks:
      runner: llama-server
      rerank: true
jobs:
  sort: []
  answer: [local-rr]
  embed: []
  rerank: []
  transcribe: []
  see: []
`;
    expect(() => parseModelsYaml(badAnswerYaml)).toThrow(/rerank-only model/);
  });

  test('codecs truncates long rerank query and documents to max_doc_chars', () => {
    const spec = {
      short_name: 'local-rr',
      provider: 'local',
      provider_model_id: 'rr-test',
      trust_kind: 'local' as const,
      trust_label: TRUST_LABELS.local,
      capabilities: {},
      quirks: { runner: 'llama-server', rerank: true, max_doc_chars: 16 },
    };
    const plan = buildOpenAIJobPlan(
      'rerank',
      spec,
      {
        query: '0123456789abcdefghijklmnopqrstuvwxyz',
        documents: [
          { id: 'a', text: 'short' },
          { id: 'b', text: 'abcdefghijklmnopqrstuvwxyz0123456789' },
        ],
        top_n: 2,
      },
      DEFAULT_LIMITS,
      {},
    );
    const body = (plan.steps[0]!.payload as { kind: 'json'; body: Record<string, unknown> }).body;
    expect(body.query).toBe('0123456789abcdef');
    expect(body.documents).toEqual(['short', 'abcdefghijklmnop']);
  });

  test('downloadPinnedRuntimeArtifact extracts tar.gz runtime bundle and reuses cached binary', async () => {
    await withTempDir('olympus-tar-runtime-', async (dir) => {
      const srcDir = join(dir, 'src', 'llama-test');
      await mkdir(srcDir, { recursive: true });
      const fakeBin = join(srcDir, 'llama-server');
      await writeFile(fakeBin, '#!/bin/sh\necho ok\n', 'utf8');
      await chmod(fakeBin, 0o755);

      const tarball = join(dir, 'llama-test.tar.gz');
      execFileSync('tar', ['-czf', tarball, '-C', join(dir, 'src'), 'llama-test']);
      const tarBytes = await readFile(tarball);
      const tarSha = createHash('sha256').update(tarBytes).digest('hex');

      let fetchCount = 0;
      const fetchImpl = (async () => {
        fetchCount += 1;
        return new Response(new Uint8Array(tarBytes), { status: 200 });
      }) as unknown as typeof fetch;

      const destDir = join(dir, 'models');
      const spec = {
        short_name: 'local-rr',
        provider: 'local',
        provider_model_id: 'rr-test',
        trust_kind: 'local' as const,
        trust_label: TRUST_LABELS.local,
        capabilities: {},
      };
      const artifact = {
        name: 'llama-test.tar.gz',
        url: 'https://example.test/llama-test.tar.gz',
        bytes: tarBytes.byteLength,
        sha256: tarSha,
        archiveFormat: 'tar.gz' as const,
        extractedName: 'llama-server',
      };

      const extracted = await downloadPinnedRuntimeArtifact(artifact, {
        spec,
        destDir,
        limits: DEFAULT_LIMITS,
        fetchImpl,
      });
      expect(extracted.endsWith('/llama-test/llama-server')).toBe(true);
      expect(fetchCount).toBe(1);

      // Second call reuses extracted binary without fetching again.
      const reused = await downloadPinnedRuntimeArtifact(artifact, {
        spec,
        destDir,
        limits: DEFAULT_LIMITS,
        fetchImpl,
      });
      expect(reused).toBe(extracted);
      expect(fetchCount).toBe(1);
    });
  });

  test('llama-server runner passes --reranking and --pooling rank and completes /v1/rerank', async () => {
    await withTempDir('olympus-local-rerank-', async (dir) => {
      const argsLog = join(dir, 'args.json');
      const fakeServer = join(dir, 'fake-llama-server');
      const modelFile = join(dir, 'fake-rerank.gguf');
      await writeFile(modelFile, 'gguf-bytes', 'utf8');
      await writeFile(
        fakeServer,
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
const portIdx = args.indexOf('--port');
const port = Number(args[portIdx + 1]);
Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return new Response('ok', { status: 200 });
    if (url.pathname === '/v1/rerank' && req.method === 'POST') {
      const body = await req.json();
      const results = body.documents.map((text, index) => ({
        index,
        relevance_score: text.includes('dentist') ? 0.95 : 0.05,
      }));
      return Response.json({ results });
    }
    return new Response('not found', { status: 404 });
  },
});
`,
        'utf8',
      );
      await chmod(fakeServer, 0o755);

      const yaml = `
models:
  local-rr:
    provider: local
    provider_model_id: rr-fake
    trust_kind: local
    trust_label: "${TRUST_LABELS.local}"
    context_window: 2048
    min_ram_gb: 0
    quirks:
      runner: llama-server
      rerank: true
      max_doc_chars: 1200
jobs:
  sort: []
  answer: []
  embed: []
  rerank: [local-rr]
  transcribe: []
  see: []
`;
      const reg = parseModelsYaml(yaml);
      const sup = new LocalRunnerSupervisor({
        limits: DEFAULT_LIMITS,
        llamaServerBin: fakeServer,
        modelPathResolver: () => modelFile,
      });
      try {
        const router = createModelRouter({
          registry: reg,
          providers: [createLocalProvider({ supervisor: sup, limits: DEFAULT_LIMITS })],
          limits: DEFAULT_LIMITS,
        });
        const res = await router.run('rerank', {
          query: 'dentist appointment',
          documents: [
            { id: 'doc-1', text: 'tax deadline' },
            { id: 'doc-2', text: 'dentist visit at 2pm' },
          ],
          top_n: 2,
        });
        expect(res.model_short_name).toBe('local-rr');
        expect(res.output.results).toEqual([
          { id: 'doc-1', score: 0.05 },
          { id: 'doc-2', score: 0.95 },
        ]);

        const spawnedArgs = JSON.parse(await readFile(argsLog, 'utf8')) as string[];
        expect(spawnedArgs).toContain('--reranking');
        expect(spawnedArgs).toContain('--pooling');
        expect(spawnedArgs).toContain('rank');
        expect(spawnedArgs).toContain('--ctx-size');
        expect(spawnedArgs).toContain('2048');
        expect(spawnedArgs).toContain('--batch-size');
        expect(spawnedArgs).toContain('--ubatch-size');
      } finally {
        await sup.stopAll();
      }
    });
  });

  test('server provider resolves actual backendModel from /models and uses your server trust label', async () => {
    const srv = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'router/default-chat',
                metadata: { backendModel: 'qwen4-35b-a3b-text' },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const yaml = `
models:
  my-server-chat:
    provider: server
    provider_model_id: router/default-chat
    trust_kind: owner_server
    trust_label: "${TRUST_LABELS.owner_server}"
    context_window: 32768
    capabilities:
      structured_output: true
jobs:
  sort: [my-server-chat]
  answer: [my-server-chat]
  embed: []
  rerank: []
  transcribe: []
  see: []
`;
      const reg = parseModelsYaml(yaml);
      const router = createModelRouter({
        registry: reg,
        providers: [
          createServerProvider({
            baseUrl: `http://127.0.0.1:${port}/v1`,
            limits: DEFAULT_LIMITS,
          }),
        ],
        limits: DEFAULT_LIMITS,
      });
      const assignments = await router.refreshAssignments();
      const sortAssign = assignments.find((a) => a.job === 'sort');
      expect(sortAssign?.active?.trust_kind).toBe('owner_server');
      expect(sortAssign?.active?.trust_label).toBe('your server');
      expect(sortAssign?.resolved_model_id).toBe('qwen4-35b-a3b-text');
      expect(sortAssign?.reason).toContain('qwen4-35b-a3b-text');
      expect(sortAssign?.reason).not.toContain('my-server-chat');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
