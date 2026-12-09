// Run explicitly with Bun and the pinned assets on a local disk:
// Put the v1 assets under <data-dir>/models/built-in-embedding, then run:
// OLYMPUS_DATA_DIR=/absolute/path bun test ./packages/models/test/local-runner-embedding-probe.ts
// The ordinary test suite has no native model assets.

import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS, type EmbedInputItem } from '@olympus/memory-core';
import {
  createLocalProvider,
  extractPinnedArtifact,
  extractPinnedRuntimeArtifact,
  loadModelsRegistry,
  LocalRunnerSupervisor,
} from '@olympus/models';
import { expect, fail, test } from '../../../testkit.ts';
import fixture from './fixtures/local-runner-v1-document.json' with { type: 'json' };

// Ignore floating-point roundoff while comparing every coordinate.
const roundoffTolerance = 0.0001;

function distance(a: Float32Array, b: ArrayLike<number>): number {
  let squaredError = 0;
  for (const [index, coordinate] of a.entries()) {
    const difference = coordinate - b[index]!;
    squaredError += difference * difference;
  }
  return Math.sqrt(squaredError);
}

async function embed(items: readonly EmbedInputItem[]) {
  const dataDir = process.env.OLYMPUS_DATA_DIR;
  if (!dataDir) fail('Set OLYMPUS_DATA_DIR to the data directory containing the v1 model assets');
  const assets = join(dataDir, 'models', 'built-in-embedding');
  const registry = await loadModelsRegistry();
  const spec = registry.jobs.embed[0];
  if (!spec) fail('The default embedding entry is missing');
  expect(spec.provider_model_id).toBe(fixture.model);
  const weights = extractPinnedArtifact(spec);
  const runtime = extractPinnedRuntimeArtifact(spec);
  if (!weights || !runtime?.extractedName) fail('The default embedding assets are missing pins');
  const modelPath = join(assets, spec.provider_model_id, weights.name);
  const platform = `${process.platform}-${process.arch}`;
  const wheelName = runtime.name.split('-');
  const version = wheelName[1];
  if (!version) fail('The runtime wheel name has no version');
  const libraryPath = join(assets, `litert-lm-${version}-${platform}`, runtime.extractedName);
  await access(modelPath);
  await access(libraryPath);

  const supervisor = new LocalRunnerSupervisor({
    limits: DEFAULT_LIMITS,
    modelPathResolver: () => modelPath,
    libraryPathResolver: () => libraryPath,
  });
  const provider = createLocalProvider({ supervisor, limits: DEFAULT_LIMITS });
  try {
    // The v1 receipt was captured on the CPU with the vision encoder loaded.
    const cpuSpec = {
      ...spec,
      min_ram_gb: 0,
      quirks: { ...spec.quirks, device_order: [{ device: 'cpu', vision: true }] },
    };
    const result = await provider.run('embed', cpuSpec, { items });
    expect(result.output.vectors.map(({ id }) => id)).toEqual(items.map(({ id }) => id));
    return result.output.vectors.map(({ vector }) => vector);
  } finally {
    await supervisor.stopAll();
  }
}

test('must-hold: query and document tasks give different vectors for the same text', async () => {
  const [query, document] = await embed([
    { id: 'query', text: fixture.text, task: 'query' },
    { id: 'document', text: fixture.text, task: 'document' },
  ]);
  if (!query || !document) fail('Expected both embeddings');
  expect(query).toHaveLength(fixture.vector.length);
  expect(document).toHaveLength(fixture.vector.length);
  expect(distance(query, document)).toBeGreaterThan(roundoffTolerance);
});

test('must-hold: document embedding matches the v1 LiteRT vector', async () => {
  const [document] = await embed([{ id: 'document', text: fixture.text, task: 'document' }]);
  if (!document) fail('Expected a document embedding');
  expect(document).toHaveLength(fixture.vector.length);
  expect(distance(document, fixture.vector)).toBeLessThan(roundoffTolerance);
});
