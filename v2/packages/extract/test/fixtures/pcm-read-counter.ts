import { createRequire } from 'node:module';
import { sep } from 'node:path';
import type {
  ModelJob,
  ModelJobInputMap,
  ModelRouter,
  ModelRunResult,
  TranscribeJobInput,
} from '@olympus/memory-core';

const [allowedRoot, scratchRoot, sourcePath] = process.argv.slice(2);
if (!allowedRoot || !scratchRoot || !sourcePath) throw new Error('Missing PCM fixture paths');

// This runs in its own Bun process. Install the counter before extract imports the
// named fs bindings so the other tests never share the instrumented module.
const require = createRequire(import.meta.url);
const fs = require('node:fs/promises') as typeof import('node:fs/promises');
const { open, readFile, stat } = fs;
const isScratchPath = (path: unknown) =>
  typeof path === 'string' && path.startsWith(scratchRoot + sep);
let largestRead = 0;
function countRead(bytes: number) {
  largestRead = Math.max(largestRead, bytes);
}

Object.assign(fs, {
  async readFile(...args: Parameters<typeof readFile>) {
    const bytes = await readFile(...args);
    if (isScratchPath(args[0])) countRead(Buffer.byteLength(bytes));
    return bytes;
  },
  async open(...args: Parameters<typeof open>) {
    const handle = await open(...args);
    if (isScratchPath(args[0])) {
      const read = handle.read.bind(handle);
      const readFile = handle.readFile.bind(handle);
      Object.assign(handle, {
        async read(...args: Parameters<typeof read>) {
          const result = await read(...args);
          countRead(result.bytesRead);
          return result;
        },
        async readFile(...args: Parameters<typeof readFile>) {
          const bytes = await readFile(...args);
          countRead(Buffer.byteLength(bytes));
          return bytes;
        },
      });
    }
    return handle;
  },
});

const { createExtractRunner } = await import('@olympus/extract');
const { DEFAULT_LIMITS } = await import('@olympus/memory-core');
const chunkSizes: number[] = [];
const models: Pick<ModelRouter, 'run'> = {
  async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]) {
    if (job !== 'transcribe') throw new Error(`Unexpected extraction job ${job}`);
    const audio = input as TranscribeJobInput;
    chunkSizes.push((await stat(audio.audio_path)).size);
    return {
      job,
      output: { text: 'Synthetic transcription.' } as ModelRunResult<J>['output'],
      model_short_name: 'fixture-model',
      provider: 'fixture-router',
      latency_ms: 0,
      spend: { bucket: job, cost_microusd: 0 },
    };
  },
};
const runner = createExtractRunner({
  allowedRoot,
  scratchRoot,
  searchPath: (process.env.PATH ?? '').split(':').filter((path) => path.startsWith('/')),
  limits: DEFAULT_LIMITS,
  models,
});
const result = await runner.extract({
  item_id: 'bounded-pcm',
  file_path: sourcePath,
  mime_type: 'audio/wav',
  size_bytes: (await stat(sourcePath)).size,
});
console.log(JSON.stringify({ result, chunkSizes, largestRead }));
