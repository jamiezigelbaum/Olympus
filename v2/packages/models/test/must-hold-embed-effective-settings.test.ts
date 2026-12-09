// Class test and its doors:
// - embed space tracks effective settings: loadModelsRegistry reads external files, embedSpaceId
//   names the space, and ModelRouter.run sends inputs through the shipped helper to native LiteRT.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import {
  createLocalProvider,
  createModelRouter,
  embedSpaceId,
  loadModelsRegistry,
  LocalRunnerSupervisor,
  type ModelsRegistry,
} from '@olympus/models';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';

const limits = DEFAULT_LIMITS;
const librarySource = fileURLToPath(new URL('./fixtures/embed-seam-litert.c', import.meta.url));
const modelName = 'fixture-embed';
const weightsName = 'fixture-weights';
const query = 'Where is the café?';
const document = 'The café is on the corner.';

function checksum(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function pinnedWeights(bytes: string) {
  return {
    name: weightsName,
    url: 'https://example.test/fixture-weights',
    bytes: Buffer.byteLength(bytes),
    sha256: checksum(bytes),
  };
}

async function runHelper(registry: ModelsRegistry, library: string, dir: string, weights: string) {
  const modelsDir = join(dir, 'weights');
  const weightsPath = join(modelsDir, weightsName);
  await mkdir(modelsDir, { recursive: true });
  await writeFile(weightsPath, `${weights}\n`);
  const supervisor = new LocalRunnerSupervisor({
    limits,
    modelsDir,
    getFreeRamBytes: () => Number.MAX_SAFE_INTEGER,
    libraryPathResolver: () => library,
    fetchImpl: async () => fail('The embed fixture assets must be available locally'),
  });
  const router = createModelRouter({
    registry,
    limits,
    providers: [createLocalProvider({ limits, supervisor })],
  });
  try {
    await router.run('embed', {
      items: [
        { id: 'query', task: 'query', text: query },
        { id: 'document', task: 'document', text: document },
      ],
    });
    return (await readFile(weightsPath, 'utf8')).trimEnd().split('\n');
  } finally {
    await supervisor.stopAll();
  }
}

test('must-hold: embed space tracks effective settings', async () => {
  await withTempDir('olympus-embed-effective-', async (dir) => {
    const library = join(dir, 'fixture-litert.so');
    execFileSync('cc', ['-shared', '-fPIC', '-o', library, librarySource], {
      timeout: limits.MODEL_CONNECT_TIMEOUT_MS,
    });
    const shippedRegistry = await loadModelsRegistry();
    const [shipped] = shippedRegistry.jobs.embed;
    if (!shipped?.quirks) fail('The shipped embed entry must provide model settings');
    const cut = shipped.quirks.max_input_length;
    const visionTokens = shipped.quirks.vision_tokens_per_image;
    if (typeof cut !== 'number' || typeof visionTokens !== 'number') {
      fail('The shipped embed entry must provide numeric model settings');
    }
    const smallerCut = cut / 2;
    const baseWeights = 'fake weights A';
    const newWeights = 'fake weights B';
    const queryPrefix = 'question: ';
    const documentPrefix = 'document: ';
    const defaults = {
      ...shipped,
      calibration_set: shippedRegistry.calibrationSets[shipped.short_name],
      context_window: cut,
      quirks: {
        ...shipped.quirks,
        query_prefix: queryPrefix,
        document_prefix: documentPrefix,
        max_input_length: cut,
        overflow_strategy: 'chunk_and_average',
        vision_tokens_per_image: visionTokens,
        download: pinnedWeights(`${baseWeights}\n`),
        runtime_downloads: {
          [`${process.platform}-${process.arch}`]: {
            name: 'fixture-runtime',
            url: 'https://example.test/fixture-runtime',
            bytes: 1,
            sha256: checksum('fixture-runtime'),
            extracted_sha256: checksum(await readFile(library)),
          },
        },
      },
    };
    type Settings = { context_window?: number | null; quirks?: Record<string, unknown> };
    const defaultFilePath = join(dir, 'defaults.yaml');
    const ownerFilePath = join(dir, 'models.yaml');
    async function load(defaultPatch: Settings = {}, ownerPatch: Settings = {}, name = modelName) {
      await writeFile(
        defaultFilePath,
        JSON.stringify({
          models: {
            [name]: {
              ...defaults,
              ...defaultPatch,
              quirks: { ...defaults.quirks, ...defaultPatch.quirks },
            },
          },
          jobs: { embed: [name] },
        }),
      );
      await writeFile(ownerFilePath, JSON.stringify({ models: { [name]: ownerPatch } }));
      return loadModelsRegistry({ defaultFilePath, dataDir: dir });
    }

    function receipt(
      weights: string,
      question: string,
      text: string,
      maxLength: number,
      overflowMode: number,
      tokens: number,
    ) {
      return [
        weights,
        `max_input_length ${maxLength}`,
        `overflow_strategy ${overflowMode}`,
        `vision_tokens_per_image ${tokens}`,
        `input 0 ${Buffer.from(`${question}${query}`).toString('hex')}`,
        'compute',
        `input 0 ${Buffer.from(`${text}${document}`).toString('hex')}`,
        'compute',
      ].sort();
    }

    const base = await load();
    const baseReceipt = receipt(baseWeights, queryPrefix, documentPrefix, cut, 0, visionTokens);

    const changes = [
      [
        'weights identity',
        { download: pinnedWeights(`${newWeights}\n`) },
        receipt(newWeights, queryPrefix, documentPrefix, cut, 0, visionTokens),
        newWeights,
      ],
      [
        'question prefix',
        { query_prefix: '' },
        receipt(baseWeights, '', documentPrefix, cut, 0, visionTokens),
        baseWeights,
      ],
      [
        'document prefix',
        { document_prefix: '' },
        receipt(baseWeights, queryPrefix, '', cut, 0, visionTokens),
        baseWeights,
      ],
      [
        'cut',
        { max_input_length: smallerCut },
        receipt(baseWeights, queryPrefix, documentPrefix, smallerCut, 0, visionTokens),
        baseWeights,
      ],
      [
        'past the cut',
        { overflow_strategy: 1 },
        receipt(baseWeights, queryPrefix, documentPrefix, cut, 1, visionTokens),
        baseWeights,
      ],
      [
        'vision tokens',
        { vision_tokens_per_image: visionTokens + 1 },
        receipt(baseWeights, queryPrefix, documentPrefix, cut, 0, visionTokens + 1),
        baseWeights,
      ],
    ] as const;
    const mismatches: string[] = [];
    const observations: { label: string; id: string; nativeInput: string }[] = [];
    async function compare(
      label: string,
      registry: ModelsRegistry,
      expected: string[],
      weights = baseWeights,
    ) {
      const observed = (await runHelper(registry, library, dir, weights)).sort();
      expect({ label, observed }).toEqual({ label, observed: expected });
      const id = embedSpaceId(registry.jobs.embed[0]!);
      const nativeInput = JSON.stringify(observed);
      for (const previous of observations) {
        if ((id === previous.id) !== (nativeInput === previous.nativeInput)) {
          mismatches.push(`${previous.label} vs ${label}`);
        }
      }
      observations.push({ label, id, nativeInput });
    }

    await compare('explicit shipped cut', base, baseReceipt);
    for (const [label, quirks, expected, weights] of changes) {
      await compare(`${label} changed in defaults`, await load({ quirks }), expected, weights);
      await compare(`${label} changed by owner`, await load({}, { quirks }), expected, weights);
    }

    const smallerReceipt = receipt(
      baseWeights,
      queryPrefix,
      documentPrefix,
      smallerCut,
      0,
      visionTokens,
    );
    const ownerFallback = { quirks: { max_input_length: null } };
    const absentCut = { quirks: { max_input_length: undefined } };
    for (const [label, fallbackDefaults, fallbackOwner] of [
      ['null owner cut', {}, ownerFallback],
      ['null default cut', ownerFallback, {}],
      ['absent default cut', absentCut, {}],
    ] as const) {
      const sameCut = await load(fallbackDefaults, fallbackOwner);
      await compare(`${label} with original context window`, sameCut, baseReceipt);
      const smaller = await load(fallbackDefaults, {
        ...fallbackOwner,
        context_window: smallerCut,
      });
      await compare(`${label} with smaller context window`, smaller, smallerReceipt);
    }

    await compare('short name alone', await load({}, {}, 'renamed-fixture'), baseReceipt);
    await compare(
      'context window with an explicit cut',
      await load({}, { context_window: smallerCut }),
      baseReceipt,
    );
    await compare(
      'numeric spelling of the same overflow mode',
      await load({}, { quirks: { overflow_strategy: 0 } }),
      baseReceipt,
    );

    for (const [field, defaultPatch, ownerPatch] of [
      ['max_input_length', {}, { context_window: null, ...ownerFallback }],
      ['max_input_length', { context_window: undefined, ...absentCut }, {}],
      ['overflow_strategy', {}, { quirks: { overflow_strategy: null } }],
      ['overflow_strategy', { quirks: { overflow_strategy: undefined } }, {}],
    ] as const) {
      const reason = await load(defaultPatch, ownerPatch).then(
        () => '',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      if (!reason.includes(modelName) || !reason.includes(field)) {
        mismatches.push(`loading without ${field} must name ${modelName} and ${field}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});
