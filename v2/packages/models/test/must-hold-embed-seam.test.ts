// Class tests and their doors:
// - embed space identity uses the package export embedSpaceId.
// - shipped embed input matches v1 uses ModelRouter.run and observes the real helper's native input.
// - embed item requires a task uses ModelRouter.run and observes the real helper's native input.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS, type EmbedInputItem, type ModelSpec } from '@olympus/memory-core';
import * as models from '@olympus/models';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';

function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

test('must-hold: embed space identity', () => {
  const { embedSpaceId } = models as typeof models & {
    embedSpaceId?: (entry: ModelSpec) => string;
  };
  if (typeof embedSpaceId !== 'function') fail('@olympus/models must export embedSpaceId');

  const download = {
    name: 'weights',
    url: 'https://example.test/weights',
    bytes: 1,
    sha256: sha256('a'),
  };
  const quirks = {
    download,
    query_prefix: 'question: ',
    document_prefix: 'document: ',
    max_input_length: 1,
    min_input_length: 1,
    overflow_strategy: 'chunk_and_average',
    vision_tokens_per_image: 1,
    dimension: 1,
    activation_data_type: 'float32',
    normalize: true,
    num_threads: 1,
    min_log_level: 0,
    max_image_bytes: 1,
    device_order: [{ device: 'cpu', vision: true }],
  };
  const local: ModelSpec = {
    short_name: 'fixture-local',
    provider: 'local',
    provider_model_id: 'fixture-model',
    trust_kind: 'local',
    trust_label: 'on this computer',
    capabilities: { image_embed: true },
    quirks,
  };
  const remote: ModelSpec = {
    ...local,
    provider: 'server',
    trust_kind: 'provider_promise',
    trust_label: 'fixture server',
  };
  const sameEntry = structuredClone(local);
  const localId = embedSpaceId(local);
  const remoteId = embedSpaceId(remote);
  expect(localId).toMatch(/^[a-f0-9]+$/i);
  expect(localId).toHaveLength(sha256('').length);
  expect(remoteId).not.toBe(localId);
  expect(embedSpaceId(sameEntry)).toBe(localId);

  const changed: readonly (readonly [string, ModelSpec, string])[] = [
    [
      'weights checksum',
      { ...local, quirks: { ...quirks, download: { ...download, sha256: sha256('b') } } },
      localId,
    ],
    ['remote provider', { ...remote, provider: 'venice' }, remoteId],
    ['remote model id', { ...remote, provider_model_id: 'other-model' }, remoteId],
    ['question prefix', { ...local, quirks: { ...quirks, query_prefix: 'question:' } }, localId],
    ['document prefix', { ...local, quirks: { ...quirks, document_prefix: 'doc: ' } }, localId],
    ['input cut', { ...local, quirks: { ...quirks, max_input_length: 2 } }, localId],
    ['vision tokens', { ...local, quirks: { ...quirks, vision_tokens_per_image: 2 } }, localId],
  ];
  for (const [field, entry, originalId] of changed) {
    if (embedSpaceId(entry) === originalId) fail(`Changing ${field} must change the space id`);
  }

  const unrelated: readonly ModelSpec[] = [
    { ...local, short_name: 'renamed' },
    { ...local, provider_model_id: 'renamed-model' },
    { ...local, context_window: 2 },
    { ...local, min_ram_gb: 2 },
    { ...local, trust_label: 'new display label' },
    { ...local, capabilities: { ...local.capabilities, vision: true } },
    { ...local, calibrated_thresholds: { relevance_bar: 1 } },
    { ...local, quirks: { ...quirks, num_threads: 2 } },
    { ...local, quirks: { ...quirks, download: { ...download, name: 'renamed-weights' } } },
  ];
  for (const entry of unrelated) {
    expect(embedSpaceId(entry)).toBe(localId);
  }
  expect(embedSpaceId({ ...remote, short_name: 'renamed' })).toBe(remoteId);
  expect(embedSpaceId({ ...remote, quirks: { ...quirks, download: undefined } })).toBe(remoteId);
});

// v1-archive 20afa0e38, built-in-embedding/provider.ts:755–759 and manifest.ts:125–141.
// Native settings are from v1-archive litert-helper.ts:44–45,88–91,322–325.
const v1Model = {
  dimension: 768,
  max_input_length: 2048,
  min_input_length: 128,
  activation_data_type: 'float32',
  activationMode: 0,
  normalize: true,
  overflow_strategy: 'chunk_and_average',
  vision_tokens_per_image: 140,
  weights_sha256: 'e7a8a2204b91e0f96e92960e84a09a89212e1633dcb7575a9bf3378b4df77f4c',
  overflowMode: 0,
};

const librarySource = fileURLToPath(new URL('./fixtures/embed-seam-litert.c', import.meta.url));

async function withShippedEmbedder(
  check: (fixture: {
    shipped: ModelSpec;
    router: models.ManagedModelRouter;
    receipt: () => Promise<string[]>;
  }) => Promise<void>,
  nativeDimension = v1Model.dimension,
): Promise<void> {
  await withTempDir('olympus-embed-seam-', async (dir) => {
    const registry = await models.loadModelsRegistry({ dataDir: dir });
    const [shipped] = registry.jobs.embed;
    if (!shipped) fail('The package must ship an embed entry');

    const library = join(dir, 'fixture-litert.so');
    execFileSync('cc', ['-shared', '-fPIC', '-o', library, librarySource], {
      timeout: DEFAULT_LIMITS.MODEL_CONNECT_TIMEOUT_MS,
    });
    const weights = join(dir, 'fixture-weights');
    const header = `dimension ${nativeDimension}\n`;
    await writeFile(weights, header);

    // Supply fake assets only. Preserve the shipped prompt, cutoff, overflow and vision settings.
    const platform = `${process.platform}-${process.arch}`;
    const pinnedRuntime = models.extractPinnedRuntimeArtifact(shipped);
    if (!pinnedRuntime) fail(`No shipped LiteRT runtime for ${platform}`);
    const entry: ModelSpec = {
      ...shipped,
      quirks: {
        ...shipped.quirks,
        runtime_downloads: {
          [platform]: {
            name: pinnedRuntime.name,
            url: pinnedRuntime.url,
            bytes: pinnedRuntime.bytes,
            sha256: pinnedRuntime.sha256,
            archive_entry: pinnedRuntime.archiveEntry,
            extracted_name: pinnedRuntime.extractedName,
            extracted_sha256: sha256(await readFile(library)),
          },
        },
      },
    };
    const limits = DEFAULT_LIMITS;
    const supervisor = new models.LocalRunnerSupervisor({
      limits,
      getFreeRamBytes: () => Number.MAX_SAFE_INTEGER,
      modelPathResolver: () => weights,
      libraryPathResolver: () => library,
    });
    const router = models.createModelRouter({
      registry: { ...registry, jobs: { ...registry.jobs, embed: [entry] } },
      providers: [models.createLocalProvider({ limits, supervisor })],
      limits,
    });

    try {
      await check({
        shipped,
        router,
        receipt: async () =>
          (await readFile(weights, 'utf8')).slice(header.length).split('\n').filter(Boolean),
      });
    } finally {
      await supervisor.stopAll();
    }
  });
}

test('must-hold: shipped embed input matches v1', async () => {
  const question = '  Where is the café?\n';
  const text = 'Café at the end of the lane.\n';
  const caption = 'A café sign.';
  const photo = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK6kAAAAASUVORK5CYII=',
    'base64',
  );

  await withShippedEmbedder(async ({ shipped, router, receipt }) => {
    expect(shipped.quirks?.max_input_length).toBe(v1Model.max_input_length);
    expect(shipped.quirks?.min_input_length).toBe(v1Model.min_input_length);
    expect(shipped.quirks?.activation_data_type).toBe(v1Model.activation_data_type);
    expect(shipped.quirks?.normalize).toBe(v1Model.normalize);
    expect(shipped.quirks?.dimension).toBe(v1Model.dimension);
    expect(shipped.quirks?.overflow_strategy).toBe(v1Model.overflow_strategy);
    expect(shipped.quirks?.vision_tokens_per_image).toBe(v1Model.vision_tokens_per_image);
    expect(models.extractPinnedArtifact(shipped)?.sha256).toBe(v1Model.weights_sha256);

    const result = await router.run('embed', {
      items: [{ id: 'query', task: 'query', text: question }],
    });
    expect(result.output.vectors[0]?.vector.length).toBe(v1Model.dimension);
    await router.run('embed', { items: [{ id: 'text', task: 'document', text }] });
    await router.run('embed', {
      items: [{ id: 'photo', task: 'document', text: caption, image_bytes: photo }],
    });

    const calls = await receipt();
    const settings = calls.filter(
      (line) => !/^(input|compute|device|num_threads|min_log_level)\b/.test(line),
    );
    expect(settings.sort()).toEqual([
      `activation_data_type ${v1Model.activationMode}`,
      `max_input_length ${v1Model.max_input_length}`,
      `min_input_length ${v1Model.min_input_length}`,
      `normalize ${Number(v1Model.normalize)}`,
      `overflow_strategy ${v1Model.overflowMode}`,
      `reply_dimension ${v1Model.dimension}`,
      `reply_dimension ${v1Model.dimension}`,
      `reply_dimension ${v1Model.dimension}`,
      `vision_tokens_per_image ${v1Model.vision_tokens_per_image}`,
    ]);
    expect(calls.filter(isEmbeddingCall)).toEqual([
      `input 0 ${Buffer.from(`task: search result | query: ${question}`).toString('hex')}`,
      'compute',
      `input 0 ${Buffer.from(`title: none | text: ${text}`).toString('hex')}`,
      'compute',
      `input 0 ${Buffer.from(`title: none | text: ${caption}`).toString('hex')}`,
      `input 1 ${photo.toString('hex')}`,
      'compute',
    ]);
  });

  await withShippedEmbedder(async ({ router }) => {
    const pending = router.run('embed', {
      items: [{ id: 'query', task: 'query', text: question }],
    });
    await expect(pending).rejects.toThrow(/dimension/i);
  }, v1Model.dimension - 1);
});

function isEmbeddingCall(line: string): boolean {
  return /^(input|compute)\b/.test(line);
}

test('must-hold: embed item requires a task', async () => {
  // A runtime caller can omit task even after the contract requires it.
  const item = { id: 'unlabeled-fixture', text: 'Never embed this bare.' } as EmbedInputItem;
  await withShippedEmbedder(async ({ router, receipt }) => {
    const outcome = await router.run('embed', { items: [item] }).then(
      () => ({ error: null }),
      (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
    );
    const nativeCalls = (await receipt()).filter(isEmbeddingCall);
    const message = outcome.error ?? '';
    const positions =
      message.match(
        /\b(?:index|indices|indexes)\b[^\d]*(\d+(?:(?:\s*[,;&]\s*|\s+and\s+)(?:index\s+)?\d+)*)/gi,
      ) ?? [];
    const indices = positions.flatMap((part) => (part.match(/\d+/g) ?? []).map(Number));
    expect(message).toMatch(/\b(?:missing\b.*\btask|task\b.*\bmissing)\b/i);
    expect(indices).toEqual([0]);
    expect(nativeCalls).toEqual([]);
  });
});
