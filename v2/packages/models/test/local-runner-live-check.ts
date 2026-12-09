// Live check for the shipped LiteRT-LM embedding helper (one text, one photo).
// Run on a machine with the LiteRT-LM library and EmbeddingGemma 2 weights:
//   bun v2/packages/models/test/local-runner-live-check.ts --model /path/to/embeddinggemma-2-740m.litertlm [--library /path/to/liblitert-lm.dylib] [--photo /path/to/photo.jpg]
// Or download/verify both from the pinned manifest into a directory:
//   bun v2/packages/models/test/local-runner-live-check.ts --models-dir /tmp/olympus-embed-models [--photo /path/to/photo.jpg]

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { loadModelsRegistry, LocalRunnerSupervisor } from '../src/index.ts';

// Minimal 32x32 real baseline JPEG (same known-good LiteRT probe image from M0 test 1a).
const SAMPLE_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAA' +
  'KACAAQAAAABAAAAIKADAAQAAAABAAAAIAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAAB' +
  'DUHYzZjwCyBOmACZjs+EJ+/8AAEQgAIAAgAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//' +
  'EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkq' +
  'NDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1t' +
  're4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQ' +
  'YHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfE' +
  'XGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWm' +
  'p6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMACQkJCQkJEAkJEBYQEBAWH' +
  'hYWFhYeJh4eHh4eJi4mJiYmJiYuLi4uLi4uLjc3Nzc3N0BAQEBASEhISEhISEhISP/bAEMBCwwMEhESHxERH0szKjNLS0' +
  'tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS//dAAQAAv/aAAwDAQACEQMRAD8A8wi' +
  'tvatGK29q0Yrb2rRitvavZqYgzweKM6K29q0Yrb2rRitvatGK29q8+piD6/B4o//QpxW3tWjFbe1aEVt7VoxW3tWNTEHym' +
  'DxRnxW3tWjFbe1aEVt7VoxWvtXn1MQfX4PFH//Z';

function l2Norm(vec: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) sum += vec[i]! * vec[i]!;
  return Math.sqrt(sum);
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) dot += a[i]! * b[i]!;
  return dot / (l2Norm(a) * l2Norm(b));
}

function parseFlags(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith('--') && argv[i + 1] !== undefined) {
      out[arg.slice(2)] = argv[i + 1]!;
      i += 1;
    }
  }
  return out;
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const modelsDir = flags['models-dir'];
  const modelPath = flags.model;
  const libraryPath = flags.library;
  if (!modelsDir && !modelPath) {
    console.error(
      'Usage: bun v2/packages/models/test/local-runner-live-check.ts ' +
        '(--models-dir <dir> | --model <path> [--library <path>]) [--photo <path>]',
    );
    process.exit(2);
  }

  let tempDir: string | null = null;
  let photoPath = flags.photo;
  if (!photoPath) {
    tempDir = mkdtempSync(join(tmpdir(), 'olympus-embed-live-'));
    photoPath = join(tempDir, 'sample.jpg');
    writeFileSync(photoPath, Buffer.from(SAMPLE_JPEG_BASE64, 'base64'));
  }

  const registry = await loadModelsRegistry();
  const spec = registry.jobs.embed[0];
  if (!spec) throw new Error('Default models.yaml has no embed entry');

  const supervisor = new LocalRunnerSupervisor({
    limits: DEFAULT_LIMITS,
    ...(modelsDir ? { modelsDir } : {}),
    ...(modelPath ? { modelPathResolver: () => modelPath } : {}),
    ...(libraryPath ? { libraryPathResolver: () => libraryPath } : {}),
  });

  try {
    const t0 = performance.now();
    const textOut = await supervisor.withRunner(spec, undefined, async (handle) => {
      if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
        throw new Error(`Expected embed-stdio handle, got ${handle.kind}`);
      }
      return handle.embed({
        items: [
          {
            id: 'text-1',
            task: 'document',
            text: 'The harbor lighthouse blinks twice before dawn.',
          },
        ],
      });
    });
    const textMs = Math.round(performance.now() - t0);

    const t1 = performance.now();
    const photoOut = await supervisor.withRunner(spec, undefined, async (handle) => {
      if (handle.kind !== 'embed-stdio' || !('embed' in handle)) {
        throw new Error(`Expected embed-stdio handle, got ${handle.kind}`);
      }
      return handle.embed({
        items: [{ id: 'photo-1', task: 'document', text: '', image_path: photoPath }],
      });
    });
    const photoMs = Math.round(performance.now() - t1);

    const textVec = textOut.vectors[0]!.vector;
    const photoVec = photoOut.vectors[0]!.vector;
    const textNorm = l2Norm(textVec);
    const photoNorm = l2Norm(photoVec);
    const expectedDim = Number(spec.quirks?.dimension ?? 768);

    const receipt = {
      model_short_name: spec.short_name,
      text: { dimension: textVec.length, l2_norm: Number(textNorm.toFixed(6)), latency_ms: textMs },
      photo: {
        dimension: photoVec.length,
        l2_norm: Number(photoNorm.toFixed(6)),
        latency_ms: photoMs,
      },
      text_photo_cosine: Number(cosine(textVec, photoVec).toFixed(6)),
    };
    console.log(JSON.stringify(receipt, null, 2));

    if (textVec.length !== expectedDim || photoVec.length !== expectedDim) {
      throw new Error(
        `Unexpected vector dimension: text=${textVec.length}, photo=${photoVec.length}, expected=${expectedDim}`,
      );
    }
    if (Math.abs(textNorm - 1) > 0.01 || Math.abs(photoNorm - 1) > 0.01) {
      throw new Error(`Vectors are not unit-normalized: text=${textNorm}, photo=${photoNorm}`);
    }
  } finally {
    await supervisor.stopAll();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
