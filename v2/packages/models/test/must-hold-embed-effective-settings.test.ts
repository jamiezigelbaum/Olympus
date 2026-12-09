// Class tests and their doors:
// - native settings match generated embed entries: loadModelsRegistry and ModelRouter.run.
// - the space id tracks effective embed settings: loadModelsRegistry and embedSpaceId.
// - incomplete or unrepresentable embed settings are refused: loadModelsRegistry.
// - native integer wraparound is refused: loadModelsRegistry.
// - an inherited mode name is refused: loadModelsRegistry.
// - changing normalize changes the space id: loadModelsRegistry and embedSpaceId.
// - shipped embed space id is pinned: loadModelsRegistry and embedSpaceId.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS, type ModelSpec } from '@olympus/memory-core';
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
const query = 'Where is the café?';
const document = 'The café is on the corner.';
// The LiteRT ABI takes signed int32, independent of Olympus tuning limits.
const maxSignedNativeInt = 0x7fff_ffff;
const vectorNeutral = new Set(['num_threads', 'min_log_level', 'max_image_bytes', 'device_order']);
const modes = { activation_data_type: 'float32', overflow_strategy: 'chunk_and_average' };
const fakeWeights = {
  name: 'fake-weights',
  url: 'https://example.test/fake-weights',
  bytes: 1,
  sha256: sha256('fake weights'),
};

function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function generatedSettings(seed: number) {
  return {
    ...modes,
    dimension: seed + 1,
    vision_tokens_per_image: seed + 1,
    max_input_length: maxSignedNativeInt - seed,
    min_input_length: seed + 1,
    max_image_bytes: seed + 1,
    num_threads: seed + 1,
    normalize: seed === 0,
    min_log_level: seed,
    query_prefix: `query ${seed}: `,
    document_prefix: `document ${seed}: `,
    device_order: [{ device: seed % 2 === 0 ? 'cpu' : 'gpu', vision: true }],
  };
}

function embedEntry(registry: ModelsRegistry): ModelSpec {
  const [entry] = registry.jobs.embed;
  if (!entry) fail('Expected one embed entry');
  return entry;
}

async function fixture(dir: string) {
  const registry = await loadModelsRegistry();
  const shipped = embedEntry(registry);
  const defaultFilePath = join(dir, 'defaults.yaml');
  const ownerFile = join(dir, 'models.yaml');
  const weights = join(dir, 'fake-weights');
  const library = join(dir, 'fake-litert.so');
  async function load(
    settings: Record<string, unknown>,
    overrides: Record<string, unknown> = {},
    name = modelName,
  ) {
    await writeFile(
      defaultFilePath,
      JSON.stringify({
        models: {
          [name]: {
            ...shipped,
            calibration_set: registry.calibrationSets[shipped.short_name],
            quirks: { ...shipped.quirks, download: fakeWeights, ...settings },
          },
        },
        jobs: { embed: [name] },
      }),
    );
    await writeFile(ownerFile, JSON.stringify({ models: { [name]: overrides } }));
    return loadModelsRegistry({ defaultFilePath, dataDir: dir });
  }
  return { load, weights, library };
}

async function tryLoad(load: () => Promise<ModelsRegistry>) {
  return load().then(
    () => 'accepted',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

async function runNative(registry: ModelsRegistry, weights: string, library: string) {
  const supervisor = new LocalRunnerSupervisor({
    limits,
    getFreeRamBytes: () => Number.MAX_SAFE_INTEGER,
    modelPathResolver: () => weights,
    libraryPathResolver: () => library,
  });
  const router = createModelRouter({
    limits,
    registry,
    providers: [createLocalProvider({ limits, supervisor })],
  });
  try {
    return await router.run('embed', {
      items: [
        { id: 'query', task: 'query', text: query },
        { id: 'document', task: 'document', text: document },
      ],
    });
  } finally {
    await supervisor.stopAll();
  }
}

test('must-hold: native settings match generated embed entries', async () => {
  await withTempDir('olympus-embed-native-', async (dir) => {
    const { load, weights, library } = await fixture(dir);
    execFileSync('cc', ['-shared', '-fPIC', '-o', library, librarySource], {
      timeout: limits.MODEL_CONNECT_TIMEOUT_MS,
    });
    const runtime_downloads = {
      [`${process.platform}-${process.arch}`]: {
        name: 'fake-runtime',
        url: 'https://example.test/fake-runtime',
        bytes: 1,
        sha256: sha256('fake runtime'),
        extracted_sha256: sha256(await readFile(library)),
      },
    };
    for (const seed of [0, 1, 2]) {
      const settings = generatedSettings(seed);
      const registry = await load({ ...settings, runtime_downloads });
      const reply = `dimension ${settings.dimension}\n`;
      await writeFile(weights, reply);
      const result = await runNative(registry, weights, library);
      expect(result.output.vectors.map(({ dim }) => dim)).toEqual([
        settings.dimension,
        settings.dimension,
      ]);
      const [device] = settings.device_order;
      const expected = [
        'activation_data_type 0',
        `device ${device?.device} 1`,
        `max_input_length ${settings.max_input_length}`,
        `min_input_length ${settings.min_input_length}`,
        `min_log_level ${settings.min_log_level}`,
        `normalize ${Number(settings.normalize)}`,
        `num_threads ${settings.num_threads}`,
        'overflow_strategy 0',
        `vision_tokens_per_image ${settings.vision_tokens_per_image}`,
      ];
      for (const input of [settings.query_prefix + query, settings.document_prefix + document]) {
        expected.push(`input 0 ${Buffer.from(input).toString('hex')}`);
        expected.push('compute');
        expected.push(`reply_dimension ${settings.dimension}`);
      }
      const calls = (await readFile(weights, 'utf8')).slice(reply.length).trimEnd().split('\n');
      expect(calls.sort()).toEqual(expected.sort());
    }
    for (const seed of [0, 1, 2]) {
      const settings = generatedSettings(seed);
      const registry = await load({ ...settings, runtime_downloads });
      await writeFile(weights, `dimension ${settings.dimension + 1}\n`);
      await expect(runNative(registry, weights, library)).rejects.toThrow(/dimension/i);
    }
  });
});

test('must-hold: the space id tracks effective embed settings', async () => {
  await withTempDir('olympus-embed-id-', async (dir) => {
    const { load } = await fixture(dir);
    const mismatches: string[] = [];
    for (const seed of [0, 1, 2]) {
      const settings = generatedSettings(seed);
      const alternate = generatedSettings(seed + 1);
      const entry = embedEntry(await load(settings));
      const id = embedSpaceId(entry);
      const hashed = Object.fromEntries(
        Object.entries(settings)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .filter(([field]) => !vectorNeutral.has(field)),
      );
      const expected = sha256(JSON.stringify([['local', fakeWeights.sha256], hashed]));
      if (id !== expected) mismatches.push(`${seed}: settings and weights hash`);
      for (const field of Object.keys(settings) as (keyof typeof settings)[]) {
        // Both native enums have one supported name. Their invalid variants are covered below.
        if (Object.hasOwn(modes, field)) continue;
        const value = field === 'normalize' ? !settings.normalize : alternate[field];
        for (const candidate of [
          await load({ ...settings, [field]: value }),
          await load(settings, { quirks: { [field]: value } }),
        ]) {
          const changed = embedSpaceId(embedEntry(candidate)) !== id;
          if (changed === vectorNeutral.has(field)) mismatches.push(`${seed}: ${field}`);
        }
      }
      const download = { ...fakeWeights, sha256: sha256('other weights') };
      expect(embedSpaceId(embedEntry(await load({ ...settings, download })))).not.toBe(id);
      expect(embedSpaceId(embedEntry(await load(settings, { context_window: 2 })))).toBe(id);
      expect(embedSpaceId(embedEntry(await load(settings, {}, 'renamed-fixture')))).toBe(id);
    }
    expect([...new Set(mismatches)]).toEqual([]);
  });
});

test('must-hold: incomplete or unrepresentable embed settings are refused', async () => {
  await withTempDir('olympus-embed-invalid-', async (dir) => {
    const { load } = await fixture(dir);
    const mismatches: string[] = [];
    for (const seed of [0, 1, 2]) {
      const settings = generatedSettings(seed);
      for (const [field, value] of Object.entries(settings)) {
        const invalid: unknown[] = [undefined];
        if (typeof value === 'number') {
          invalid.push(-1, value + 0.5, maxSignedNativeInt + seed + 1);
          if (field !== 'min_log_level') invalid.push(0);
        }
        if (Object.hasOwn(modes, field)) {
          invalid.push(0, 'unsupported', 'constructor', 'toString', '__proto__');
        }
        for (const bad of invalid) {
          const reason = await tryLoad(() => load({ ...settings, [field]: bad }));
          if (reason.includes(modelName) && reason.includes(field)) continue;
          mismatches.push(`${field}=${String(bad)}: ${reason}`);
        }
      }
      const nullCut = await tryLoad(() => load(settings, { quirks: { max_input_length: null } }));
      if (!nullCut.includes(modelName) || !nullCut.includes('max_input_length')) {
        mismatches.push(`max_input_length=null: ${nullCut}`);
      }
    }
    expect([...new Set(mismatches)]).toEqual([]);
  });
});

async function expectRefused(field: string, value: unknown) {
  await withTempDir('olympus-embed-refused-', async (dir) => {
    const { load } = await fixture(dir);
    const reason = await tryLoad(() => load(generatedSettings(0), { quirks: { [field]: value } }));
    expect(reason).toContain(modelName);
    expect(reason).toContain(field);
  });
}

test('must-hold: native integer wraparound is refused', async () => {
  const nativeIntPeriod = (maxSignedNativeInt + 1) * 2;
  const shipped = embedEntry(await loadModelsRegistry());
  await expectRefused(
    'max_input_length',
    nativeIntPeriod + Number(shipped.quirks?.max_input_length),
  );
});

test('must-hold: an inherited mode name is refused', async () => {
  await expectRefused('overflow_strategy', 'constructor');
});

test('must-hold: changing normalize changes the space id', async () => {
  await withTempDir('olympus-embed-normalize-', async (dir) => {
    const { load } = await fixture(dir);
    const settings = generatedSettings(0);
    const normalized = await load(settings);
    const raw = await load(settings, { quirks: { normalize: false } });
    expect(embedSpaceId(embedEntry(raw))).not.toBe(embedSpaceId(embedEntry(normalized)));
  });
});

test('must-hold: shipped embed space id is pinned', async () => {
  const shipped = embedEntry(await loadModelsRegistry());
  // SHA-256 of compact JSON [local weights identity, settings with sorted keys].
  // Use the two mode names and omit only the four vector-neutral fields.
  expect(embedSpaceId(shipped)).toBe(
    '75069668fb9622fb756185f78e3002b2c2a5477830b5d3470ec78817f0fd27cd',
  );
});
