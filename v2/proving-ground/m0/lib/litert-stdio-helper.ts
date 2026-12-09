/**
 * Standalone Bun FFI LiteRT-LM EmbeddingGemma 2 stdio helper for Test 1a.
 *
 * Matches v1's exact LiteRT engine & embedding configuration:
 *  - vision_tokens_per_image = 140
 *  - max_input_length = 2048, min_input_length = 128
 *  - activation_data_type = 0 (ACTIVATION_FLOAT32)
 *  - normalize = true, overflow_strategy = 0 (OVERFLOW_CHUNK_AND_AVERAGE)
 *  - fallback chain: [gpu, vision] -> [cpu, vision] -> [gpu, no-vision] -> [cpu, no-vision]
 *
 * Also supports `mode: "synthetic_stub"` ONLY for synthetic laptop smoke runs
 * where EmbeddingGemma 2 weights are absent; real runs always use `mode: "litert"`.
 *
 * Protocol (line-delimited JSON on stdin/stdout):
 *   Helper -> Parent ready: {"ready":true,"device":"cpu"|"gpu","vision":true|false,"loadMs":...}
 *   Parent -> Helper req:   {"id":N,"items":[{"text":"...","image":"/path.jpg"?}]}
 *   Helper -> Parent resp:  {"id":N,"dimension":768,"vectors":"<base64 LE float32>","embedMs":...}
 */
import { dlopen, FFIType, ptr, toArrayBuffer } from 'bun:ffi';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

interface HelperSettings {
  mode: 'litert' | 'synthetic_stub';
  library?: string;
  model?: string;
  cacheDir?: string;
  threads?: number;
  device?: 'auto' | 'cpu' | 'gpu';
  vision?: boolean;
  visionTokensPerImage?: number;
  maxInputTokens?: number;
  dim?: number;
}

interface EmbedItem {
  text: string;
  image?: string;
}

interface HelperRequest {
  id: number;
  items: EmbedItem[];
}

const INPUT_TEXT = 0;
const INPUT_IMAGE = 1;
const ACTIVATION_FLOAT32 = 0;
const OVERFLOW_CHUNK_AND_AVERAGE = 0;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

function cstr(value: string): Buffer {
  return Buffer.from(`${value}\0`, 'utf8');
}

function l2NormalizeInPlace(vec: Float32Array): void {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sum);
  if (norm === 0) return;
  const inv = 1 / norm;
  for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! * inv;
}

function hashToUnitVector(tag: string, dim: number): Float32Array {
  const seedBytes = createHash('sha256').update(tag, 'utf8').digest();
  let s = seedBytes.readUInt32LE(0);
  const vec = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    vec[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  }
  l2NormalizeInPlace(vec);
  return vec;
}

function syntheticEmbed(item: EmbedItem, dim: number): Float32Array {
  const h = createHash('sha256');
  h.update(item.text, 'utf8');
  if (item.image && existsSync(item.image)) {
    h.update('\0image:');
    h.update(readFileSync(item.image));
  }
  const itemVec = hashToUnitVector(h.digest('hex'), dim);
  const topicMatch = /\btopic\s+(\d+)\b/i.exec(item.text);
  if (topicMatch) {
    const centroid = hashToUnitVector(`synthetic-topic-centroid-${topicMatch[1]}`, dim);
    for (let i = 0; i < dim; i++) itemVec[i] = centroid[i]! * 0.8 + itemVec[i]! * 0.2;
    l2NormalizeInPlace(itemVec);
  }
  return itemVec;
}

function emit(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function main(): void {
  const rawSettings = process.argv[2];
  if (!rawSettings) {
    emit({ fatal: 'missing_settings' });
    process.exit(2);
  }
  const settings = JSON.parse(rawSettings) as HelperSettings;
  const dim = settings.dim ?? 768;
  const t0 = performance.now();

  if (settings.mode === 'synthetic_stub') {
    const loadMs = performance.now() - t0;
    emit({ ready: true, device: 'cpu', vision: true, loadMs });
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const req = JSON.parse(line) as HelperRequest;
        const start = performance.now();
        const out = new Float32Array(req.items.length * dim);
        for (let i = 0; i < req.items.length; i++) {
          const vec = syntheticEmbed(req.items[i]!, dim);
          out.set(vec, i * dim);
        }
        const b64 = Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64');
        emit({ id: req.id, dimension: dim, vectors: b64, embedMs: performance.now() - start });
      } catch {
        emit({ id: -1, error: 'protocol_error' });
      }
    });
    return;
  }

  if (!settings.library || !settings.model || !existsSync(settings.library) || !existsSync(settings.model)) {
    emit({ fatal: 'model_or_library_missing' });
    process.exit(1);
  }
  if (settings.cacheDir) mkdirSync(settings.cacheDir, { recursive: true });

  const lib = dlopen(settings.library, {
    litert_lm_embedding_engine_settings_create: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.ptr,
    },
    litert_lm_embedding_engine_settings_delete: { args: [FFIType.ptr], returns: FFIType.void },
    litert_lm_embedding_engine_settings_set_cache_dir: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
    litert_lm_embedding_engine_settings_set_num_threads: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.void },
    litert_lm_embedding_engine_settings_set_max_input_length: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.void },
    litert_lm_embedding_engine_settings_set_min_input_length: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.void },
    litert_lm_embedding_engine_settings_set_activation_data_type: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.void },
    litert_lm_embedding_engine_settings_set_vision_tokens_per_image: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.void },
    litert_lm_embedding_engine_create: { args: [FFIType.ptr], returns: FFIType.ptr },
    litert_lm_embedding_engine_delete: { args: [FFIType.ptr], returns: FFIType.void },
    litert_lm_embedding_options_create: { args: [], returns: FFIType.ptr },
    litert_lm_embedding_options_delete: { args: [FFIType.ptr], returns: FFIType.void },
    litert_lm_embedding_options_set_normalize: { args: [FFIType.ptr, FFIType.bool], returns: FFIType.void },
    litert_lm_embedding_options_set_input_overflow_strategy: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.void },
    litert_lm_input_data_create: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
    litert_lm_input_data_delete: { args: [FFIType.ptr], returns: FFIType.void },
    litert_lm_embedding_engine_compute_embedding_batch: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.ptr,
    },
    // LiteRT-LM 0.18 (v1's pinned runtime) returns a responses list: one
    // response per item, each with its own size and values.
    litert_lm_embedding_responses_get_size: { args: [FFIType.ptr], returns: FFIType.u64 },
    litert_lm_embedding_responses_get_at: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
    litert_lm_embedding_response_get_size: { args: [FFIType.ptr], returns: FFIType.u64 },
    litert_lm_embedding_response_get_values: { args: [FFIType.ptr], returns: FFIType.ptr },
    litert_lm_embedding_responses_delete: { args: [FFIType.ptr], returns: FFIType.void },
  }).symbols;

  const wantVision = settings.vision ?? true;
  const preferredDevice = settings.device ?? 'auto';
  const attempts: Array<['gpu' | 'cpu', boolean]> =
    preferredDevice === 'cpu'
      ? wantVision ? [['cpu', true], ['cpu', false]] : [['cpu', false]]
      : preferredDevice === 'gpu'
        ? wantVision ? [['gpu', true], ['gpu', false]] : [['gpu', false]]
        : wantVision
          ? [['gpu', true], ['cpu', true], ['gpu', false], ['cpu', false]]
          : [['gpu', false], ['cpu', false]];

  let engine: ReturnType<typeof lib.litert_lm_embedding_engine_create> = null;
  let activeDevice: 'cpu' | 'gpu' = 'cpu';
  let activeVision = false;

  const modelBuf = cstr(settings.model);
  const cacheBuf = settings.cacheDir ? cstr(settings.cacheDir) : null;

  for (const [backend, useVision] of attempts) {
    const backendBuf = cstr(backend);
    const es = lib.litert_lm_embedding_engine_settings_create(
      ptr(modelBuf),
      ptr(backendBuf),
      useVision ? ptr(backendBuf) : null,
      null,
    );
    if (!es) continue;
    try {
      if (cacheBuf) lib.litert_lm_embedding_engine_settings_set_cache_dir(es, ptr(cacheBuf));
      lib.litert_lm_embedding_engine_settings_set_num_threads(es, settings.threads ?? 2);
      lib.litert_lm_embedding_engine_settings_set_max_input_length(es, settings.maxInputTokens ?? 2048);
      lib.litert_lm_embedding_engine_settings_set_min_input_length(es, 128);
      lib.litert_lm_embedding_engine_settings_set_activation_data_type(es, ACTIVATION_FLOAT32);
      if (useVision) {
        lib.litert_lm_embedding_engine_settings_set_vision_tokens_per_image(es, settings.visionTokensPerImage ?? 140);
      }
      engine = lib.litert_lm_embedding_engine_create(es);
      if (engine) {
        activeDevice = backend;
        activeVision = useVision;
        break;
      }
    } finally {
      lib.litert_lm_embedding_engine_settings_delete(es);
    }
  }

  if (!engine) {
    emit({ fatal: 'engine_create_failed' });
    process.exit(1);
  }

  const options = lib.litert_lm_embedding_options_create();
  lib.litert_lm_embedding_options_set_normalize(options, true);
  lib.litert_lm_embedding_options_set_input_overflow_strategy(options, OVERFLOW_CHUNK_AND_AVERAGE);

  const loadMs = performance.now() - t0;
  emit({ ready: true, device: activeDevice, vision: activeVision, loadMs });

  function embedOne(item: EmbedItem): { dim: number; vec: Float32Array } {
    const inputPtrs: bigint[] = [];
    const pinnedBuffers: Buffer[] = [];
    try {
      if (item.text.length > 0 || !item.image) {
        const textBuf = Buffer.from(item.text, 'utf8');
        pinnedBuffers.push(textBuf);
        const h = lib.litert_lm_input_data_create(INPUT_TEXT, textBuf.length > 0 ? ptr(textBuf) : null, BigInt(textBuf.length));
        if (!h) throw new Error('input_text_create_failed');
        inputPtrs.push(BigInt(h as unknown as number));
      }
      if (item.image) {
        if (!activeVision) throw new Error('vision_disabled');
        const imgBuf = readFileSync(item.image);
        if (imgBuf.length > MAX_IMAGE_BYTES) throw new Error('image_too_large');
        pinnedBuffers.push(imgBuf);
        const h = lib.litert_lm_input_data_create(INPUT_IMAGE, ptr(imgBuf), BigInt(imgBuf.length));
        if (!h) throw new Error('input_image_create_failed');
        inputPtrs.push(BigInt(h as unknown as number));
      }
      const partArray = new BigUint64Array(inputPtrs);
      const batchPtrs = new BigUint64Array([BigInt(ptr(partArray) as unknown as number)]);
      const batchCounts = new BigUint64Array([BigInt(inputPtrs.length)]);
      const batch = lib.litert_lm_embedding_engine_compute_embedding_batch(
        engine,
        ptr(batchPtrs),
        ptr(batchCounts),
        1n,
        options,
      );
      if (!batch) throw new Error('compute_batch_failed');
      try {
        if (Number(lib.litert_lm_embedding_responses_get_size(batch)) !== 1) throw new Error('response_count_mismatch');
        const response = lib.litert_lm_embedding_responses_get_at(batch, 0n);
        if (!response) throw new Error('empty_embedding');
        const outDim = Number(lib.litert_lm_embedding_response_get_size(response));
        const valPtr = lib.litert_lm_embedding_response_get_values(response);
        if (!valPtr || outDim <= 0) throw new Error('empty_embedding');
        const view = new Float32Array(toArrayBuffer(valPtr, 0, outDim * 4));
        const copy = new Float32Array(view);
        l2NormalizeInPlace(copy);
        return { dim: outDim, vec: copy };
      } finally {
        lib.litert_lm_embedding_responses_delete(batch);
      }
    } finally {
      for (const p of inputPtrs) {
        lib.litert_lm_input_data_delete(Number(p) as never);
      }
      void pinnedBuffers;
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let reqId = -1;
    try {
      const req = JSON.parse(line) as HelperRequest;
      reqId = req.id;
      const start = performance.now();
      let outDim = dim;
      const results: Float32Array[] = [];
      for (const item of req.items) {
        const r = embedOne(item);
        outDim = r.dim;
        results.push(r.vec);
      }
      const flat = new Float32Array(results.length * outDim);
      for (let i = 0; i < results.length; i++) flat.set(results[i]!, i * outDim);
      const b64 = Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength).toString('base64');
      emit({ id: req.id, dimension: outDim, vectors: b64, embedMs: performance.now() - start });
    } catch (err) {
      emit({ id: reqId, error: err instanceof Error ? err.message : 'native_error' });
    }
  });
  rl.on('close', () => {
    lib.litert_lm_embedding_options_delete(options);
    lib.litert_lm_embedding_engine_delete(engine);
  });
}

main();
