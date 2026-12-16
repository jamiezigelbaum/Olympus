// Shipped Bun FFI LiteRT-LM embedding helper: RFC 7464 framed stdio, text and photo.
// All model settings arrive from models.yaml via --config; this file holds no model numbers.

import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from 'bun:ffi';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { errMsg, isObj } from '../err-msg.ts';
import {
  ACTIVATION_MODES,
  OVERFLOW_MODES,
  parseEmbedHelperArgs,
  parseEmbedHelperConfig,
  type EmbedHelperConfig,
} from './embed-config.ts';
import { FRAME_SEPARATOR } from './process.ts';

const INPUT_TEXT = 0;
const INPUT_IMAGE = 1;
const { ptr: P, i32: I32, u64: U64, bool: BOOL, void: VOID } = FFIType;

let gcPin: readonly unknown[] = [];
const keepAlive = (...values: readonly unknown[]): void => {
  gcPin = values;
  gcPin = [];
};
const emitFrame = (payload: Record<string, unknown>): void => {
  const buf = Buffer.from(`${FRAME_SEPARATOR}${JSON.stringify(payload)}\n`, 'utf8');
  let offset = 0;
  while (offset < buf.byteLength) {
    try {
      const n = writeSync(1, buf, offset, buf.byteLength - offset);
      if (n <= 0) throw new Error('stdout closed while writing embed frame');
      offset += n;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'EAGAIN' || code === 'EINTR') continue;
      throw err;
    }
  }
};
function emitFatal(reason: string, code = 'runner_fatal'): never {
  emitFrame({ fatal: reason, code });
  process.exit(1);
}
const cstr = (value: string): Buffer => Buffer.from(`${value}\0`, 'utf8');

function l2NormalizeInPlace(vec: Float32Array): void {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) sum += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sum);
  if (norm === 0) return;
  const inv = 1 / norm;
  for (let i = 0; i < vec.length; i += 1) vec[i] = vec[i]! * inv;
}

function openLiteRtLibrary(libraryPath: string) {
  return dlopen(libraryPath, {
    litert_lm_set_min_log_level: { args: [I32], returns: VOID },
    litert_lm_embedding_engine_settings_create: { args: [P, P, P, P], returns: P },
    litert_lm_embedding_engine_settings_delete: { args: [P], returns: VOID },
    litert_lm_embedding_engine_settings_set_cache_dir: { args: [P, P], returns: VOID },
    litert_lm_embedding_engine_settings_set_num_threads: { args: [P, I32], returns: VOID },
    litert_lm_embedding_engine_settings_set_max_input_length: { args: [P, I32], returns: VOID },
    litert_lm_embedding_engine_settings_set_min_input_length: { args: [P, I32], returns: VOID },
    litert_lm_embedding_engine_settings_set_activation_data_type: { args: [P, I32], returns: VOID },
    litert_lm_embedding_engine_settings_set_vision_tokens_per_image: {
      args: [P, I32],
      returns: VOID,
    },
    litert_lm_embedding_engine_create: { args: [P], returns: P },
    litert_lm_embedding_engine_delete: { args: [P], returns: VOID },
    litert_lm_embedding_options_create: { args: [], returns: P },
    litert_lm_embedding_options_delete: { args: [P], returns: VOID },
    litert_lm_embedding_options_set_normalize: { args: [P, BOOL], returns: VOID },
    litert_lm_embedding_options_set_input_overflow_strategy: { args: [P, I32], returns: VOID },
    litert_lm_input_data_create: { args: [I32, P, U64], returns: P },
    litert_lm_input_data_delete: { args: [P], returns: VOID },
    litert_lm_embedding_engine_compute_embedding_batch: { args: [P, P, P, U64, P], returns: P },
    litert_lm_embedding_responses_get_size: { args: [P], returns: U64 },
    litert_lm_embedding_responses_get_at: { args: [P, U64], returns: P },
    litert_lm_embedding_response_get_size: { args: [P], returns: U64 },
    litert_lm_embedding_response_get_values: { args: [P], returns: P },
    litert_lm_embedding_responses_delete: { args: [P], returns: VOID },
  }).symbols;
}

type LiteRtSymbols = ReturnType<typeof openLiteRtLibrary>;

const ALLOWED_ITEM_KEYS = new Set(['id', 'text', 'image', 'image_bytes', 'task']);

function assertImageSize(size: number, maxBytes: number, label: string): void {
  if (size <= 0) throw new Error(`${label} is empty`);
  if (size > maxBytes) throw new Error(`${label} exceeds model cap (${maxBytes} bytes)`);
}

function readImageBytes(item: Record<string, unknown>, maxImageBytes: number): Buffer | null {
  const hasImageBytes = item.image_bytes !== undefined;
  const hasImagePath = item.image !== undefined;
  if (hasImageBytes && hasImagePath) {
    throw new Error('Embed item cannot specify both image_path and image_bytes');
  }
  if (hasImageBytes) {
    if (typeof item.image_bytes !== 'string' || item.image_bytes.length === 0) {
      throw new Error('Image bytes payload is empty');
    }
    const decoded = Buffer.from(item.image_bytes, 'base64');
    assertImageSize(decoded.byteLength, maxImageBytes, 'Image bytes payload');
    return decoded;
  }
  if (hasImagePath) {
    if (typeof item.image !== 'string' || item.image.length === 0) {
      throw new Error('Image path must be a non-empty string');
    }
    const info = statSync(item.image);
    if (!info.isFile()) throw new Error(`Image path is not a regular file: ${item.image}`);
    assertImageSize(info.size, maxImageBytes, `Image file ${item.image}`);
    return readFileSync(item.image);
  }
  return null;
}

function verifyLibraryChecksum(libraryPath: string, expectedSha256: string | undefined): void {
  if (!expectedSha256) return;
  const expected = expectedSha256.trim().toLowerCase();
  const actual = createHash('sha256').update(readFileSync(libraryPath)).digest('hex');
  if (actual !== expected) {
    emitFatal(
      `LiteRT-LM native library SHA-256 mismatch at ${libraryPath}: expected ${expected}, got ${actual}`,
      'runner_library_checksum',
    );
  }
}

function hasAccessibleLinuxRenderNode(): boolean {
  try {
    for (const name of readdirSync('/dev/dri')) {
      if (!name.startsWith('renderD')) continue;
      try {
        accessSync(`/dev/dri/${name}`, fsConstants.R_OK | fsConstants.W_OK);
        return true;
      } catch {
        // Permission denied or unusable node; keep checking others.
      }
    }
  } catch {
    // /dev/dri absent.
  }
  return false;
}

function createEngine(
  lib: LiteRtSymbols,
  modelPath: string,
  cacheDir: string | undefined,
  cfg: EmbedHelperConfig,
): { engine: Pointer; device: 'gpu' | 'cpu'; vision: boolean } {
  const modelBuf = cstr(modelPath);
  const cacheBuf = cacheDir ? cstr(cacheDir) : null;
  const hasCpuFallback = cfg.device_order.some((d) => d.device === 'cpu');
  // On Linux without an accessible /dev/dri/renderD* node, LiteRT-LM's GPU backend binds
  // software Vulkan (llvmpipe) during init and segfaults on the first embedding batch.
  const allowGpu =
    process.platform !== 'linux' || !hasCpuFallback || hasAccessibleLinuxRenderNode();
  for (const { device, vision } of cfg.device_order) {
    if (device === 'gpu' && !allowGpu) continue;
    const backendBuf = cstr(device);
    const es = lib.litert_lm_embedding_engine_settings_create(
      ptr(modelBuf),
      ptr(backendBuf),
      vision ? ptr(backendBuf) : null,
      null,
    ) as Pointer | null;
    if (!es) continue;
    try {
      if (cacheBuf) lib.litert_lm_embedding_engine_settings_set_cache_dir(es, ptr(cacheBuf));
      lib.litert_lm_embedding_engine_settings_set_num_threads(es, cfg.num_threads);
      lib.litert_lm_embedding_engine_settings_set_max_input_length(es, cfg.max_input_length);
      lib.litert_lm_embedding_engine_settings_set_min_input_length(es, cfg.min_input_length);
      const setAct = lib.litert_lm_embedding_engine_settings_set_activation_data_type;
      setAct(es, ACTIVATION_MODES[cfg.activation_data_type]);
      if (vision) {
        const setVis = lib.litert_lm_embedding_engine_settings_set_vision_tokens_per_image;
        setVis(es, cfg.vision_tokens_per_image);
      }
      const engine = lib.litert_lm_embedding_engine_create(es) as Pointer | null;
      keepAlive(modelBuf, cacheBuf, backendBuf);
      if (engine) return { engine, device, vision };
    } finally {
      lib.litert_lm_embedding_engine_settings_delete(es);
    }
  }
  emitFatal('LiteRT-LM failed to initialize embedding engine on any configured device');
}

export interface PreparedEmbedInput {
  readonly text: string;
  readonly imageBuf: Buffer | null;
}

const prepareQueryText = (rawText: string, cfg: EmbedHelperConfig): string =>
  `${cfg.query_prefix}${rawText}`;
const prepareDocumentText = (rawText: string, cfg: EmbedHelperConfig): string =>
  `${cfg.document_prefix}${rawText}`;

export function prepareEmbedItem(
  item: Record<string, unknown>,
  activeVision: boolean,
  cfg: EmbedHelperConfig,
): PreparedEmbedInput {
  for (const key of Object.keys(item)) {
    if (!ALLOWED_ITEM_KEYS.has(key)) throw new Error(`Unsupported embed item field: ${key}`);
  }
  if (item.id !== undefined && typeof item.id !== 'string')
    throw new Error('Embed item id must be a string');
  const label = typeof item.id === 'string' && item.id.length > 0 ? item.id : 'unnamed';
  if (item.text !== undefined && typeof item.text !== 'string')
    throw new Error(`Embed item "${label}" text must be a string`);
  if (item.task !== 'query' && item.task !== 'document') {
    throw new Error(
      item.task === undefined
        ? `Embed item "${label}" is missing required task ("query" or "document")`
        : `Unsupported embed task for "${label}": ${String(item.task)}`,
    );
  }
  const rawText = item.text ?? '';
  const imageBuf = readImageBytes(item, cfg.max_image_bytes);
  if (imageBuf && !activeVision)
    throw new Error('Image embedding requested while vision encoder is unavailable');
  if (rawText.length === 0 && !imageBuf)
    throw new Error('Embed item requires non-empty text or an image');
  const text =
    item.task === 'query' ? prepareQueryText(rawText, cfg) : prepareDocumentText(rawText, cfg);
  return { text, imageBuf };
}

function embedPreparedItem(
  lib: LiteRtSymbols,
  engine: Pointer,
  options: Pointer,
  { text, imageBuf }: PreparedEmbedInput,
  cfg: EmbedHelperConfig,
): Float32Array {
  const handles: Pointer[] = [];
  const pinned: Buffer[] = [];
  const pushInput = (kind: number, buf: Buffer, label: string): void => {
    pinned.push(buf);
    const h = lib.litert_lm_input_data_create(
      kind,
      ptr(buf),
      BigInt(buf.byteLength),
    ) as Pointer | null;
    if (!h) throw new Error(`LiteRT-LM failed to create ${label} input handle`);
    handles.push(h);
  };

  try {
    if (text.length > 0) pushInput(INPUT_TEXT, Buffer.from(text, 'utf8'), 'text');
    if (imageBuf) pushInput(INPUT_IMAGE, imageBuf, 'image');

    const partPtrs = new BigUint64Array(handles.map((h) => BigInt(h)));
    const batchPtrs = new BigUint64Array([BigInt(ptr(partPtrs))]);
    const batchCounts = new BigUint64Array([BigInt(handles.length)]);
    const responses = lib.litert_lm_embedding_engine_compute_embedding_batch(
      engine,
      ptr(batchPtrs),
      ptr(batchCounts),
      1n,
      options,
    ) as Pointer | null;
    keepAlive(pinned, partPtrs, batchPtrs, batchCounts);
    if (!responses) throw new Error('LiteRT-LM failed to compute embedding');
    try {
      const count = Number(lib.litert_lm_embedding_responses_get_size(responses));
      if (count !== 1) throw new Error(`LiteRT-LM returned ${count} responses for 1 item`);
      const response = lib.litert_lm_embedding_responses_get_at(responses, 0n) as Pointer | null;
      if (!response) throw new Error('LiteRT-LM returned null embedding response');
      const dim = Number(lib.litert_lm_embedding_response_get_size(response));
      if (dim !== cfg.dimension) {
        const err = new Error(
          `LiteRT-LM returned embedding dimension ${dim}, expected ${cfg.dimension}`,
        );
        throw Object.assign(err, {
          code: 'embed_dimension_mismatch',
          actual: dim,
          expected: cfg.dimension,
        });
      }
      const valPtr = lib.litert_lm_embedding_response_get_values(response) as Pointer | null;
      if (!valPtr) throw new Error('LiteRT-LM returned empty embedding vector');
      const rawBuf = toArrayBuffer(valPtr, 0, dim * Float32Array.BYTES_PER_ELEMENT);
      const copy = new Float32Array(new Float32Array(rawBuf));
      if (cfg.normalize) l2NormalizeInPlace(copy);
      return copy;
    } finally {
      lib.litert_lm_embedding_responses_delete(responses);
    }
  } finally {
    for (const h of handles) lib.litert_lm_input_data_delete(h);
  }
}

function loadConfig(raw: string | undefined): EmbedHelperConfig {
  if (!raw) emitFatal('Missing --config model settings from models.yaml');
  try {
    const checked = parseEmbedHelperConfig(JSON.parse(raw));
    if (typeof checked === 'string') emitFatal(checked);
    return checked;
  } catch (err) {
    emitFatal(`Invalid --config JSON: ${errMsg(err)}`);
  }
}

function requireFile(
  filePath: string | undefined,
  missingConfig: string,
  label: string,
  code?: string,
): string {
  if (!filePath) emitFatal(missingConfig, code);
  if (!existsSync(filePath)) emitFatal(`${label} not found at ${filePath}`, code);
  return filePath;
}

function main(): void {
  const args = parseEmbedHelperArgs(process.argv.slice(2));
  const libraryPath = requireFile(
    args.libraryPath,
    `LiteRT-LM native library not configured for ${process.platform}-${process.arch}`,
    'LiteRT-LM native library',
    'runner_library_missing',
  );
  const modelPath = requireFile(
    args.modelPath,
    'Embedding model weights path is not configured',
    'Embedding model weights',
  );
  const cfg = loadConfig(args.configRaw);
  verifyLibraryChecksum(libraryPath, args.librarySha256);

  let lib: LiteRtSymbols;
  try {
    lib = openLiteRtLibrary(libraryPath);
  } catch (err) {
    emitFatal(
      `Failed to load LiteRT-LM native library at ${libraryPath}: ${errMsg(err)}`,
      'runner_library_load',
    );
  }

  lib.litert_lm_set_min_log_level(cfg.min_log_level);
  if (args.cacheDir) mkdirSync(args.cacheDir, { recursive: true });
  const { engine, device, vision } = createEngine(lib, modelPath, args.cacheDir, cfg);
  const options = lib.litert_lm_embedding_options_create() as Pointer | null;
  if (!options) {
    lib.litert_lm_embedding_engine_delete(engine);
    emitFatal('LiteRT-LM failed to create embedding options');
  }
  lib.litert_lm_embedding_options_set_normalize(options, cfg.normalize);
  const setOverflow = lib.litert_lm_embedding_options_set_input_overflow_strategy;
  setOverflow(options, OVERFLOW_MODES[cfg.overflow_strategy]);

  let cleaned = false;
  const shutdown = (): void => {
    if (!cleaned) {
      cleaned = true;
      lib.litert_lm_embedding_options_delete(options);
      lib.litert_lm_embedding_engine_delete(engine);
    }
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  emitFrame({ ready: true, device, vision, supports_cancel: true });

  interface QueuedEmbedJob {
    readonly reqId: number;
    readonly prepared: readonly PreparedEmbedInput[];
    readonly vectors: Float32Array[];
    index: number;
    cancelled: boolean;
  }

  const queryQueue: QueuedEmbedJob[] = [];
  const docQueue: QueuedEmbedJob[] = [];
  const jobsById = new Map<number, QueuedEmbedJob>();
  let activeDoc: QueuedEmbedJob | null = null;
  let pumping = false;
  let stdinClosed = false;

  const emitJobError = (reqId: number, err: unknown): void => {
    const extra =
      err instanceof Error && 'code' in err
        ? {
            code: (err as { code?: unknown }).code,
            actual: (err as { actual?: unknown }).actual,
            expected: (err as { expected?: unknown }).expected,
          }
        : {};
    emitFrame({ id: reqId, error: errMsg(err), ...extra });
  };

  const emitJobSuccess = (job: QueuedEmbedJob): void => {
    const flat = new Float32Array(job.vectors.length * cfg.dimension);
    for (let i = 0; i < job.vectors.length; i += 1) flat.set(job.vectors[i]!, i * cfg.dimension);
    const b64 = Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength).toString('base64');
    emitFrame({ id: job.reqId, dimension: cfg.dimension, vectors: b64 });
  };

  const stepPump = (): void => {
    pumping = false;
    if (cleaned) return;
    // Always prioritize interactive query jobs ahead of multi-chunk document batches
    // so live search queries never stall behind background indexing.
    let job: QueuedEmbedJob | null = null;
    while (queryQueue.length > 0) {
      const next = queryQueue[0]!;
      if (next.cancelled) {
        queryQueue.shift();
        jobsById.delete(next.reqId);
        continue;
      }
      job = next;
      break;
    }
    if (!job) {
      while (!activeDoc && docQueue.length > 0) {
        const next = docQueue.shift()!;
        if (next.cancelled) {
          jobsById.delete(next.reqId);
          continue;
        }
        activeDoc = next;
      }
      if (activeDoc?.cancelled) {
        jobsById.delete(activeDoc.reqId);
        activeDoc = null;
      }
      job = activeDoc;
    }
    if (!job) {
      if (stdinClosed) shutdown();
      return;
    }
    try {
      const item = job.prepared[job.index]!;
      job.vectors.push(embedPreparedItem(lib, engine, options, item, cfg));
      job.index += 1;
      if (job.cancelled) {
        jobsById.delete(job.reqId);
        if (queryQueue[0] === job) queryQueue.shift();
        if (activeDoc === job) activeDoc = null;
      } else if (job.index >= job.prepared.length) {
        jobsById.delete(job.reqId);
        if (queryQueue[0] === job) queryQueue.shift();
        if (activeDoc === job) activeDoc = null;
        emitJobSuccess(job);
      } else if (job.prepared.length > 1) {
        emitFrame({ id: job.reqId, progress: true });
      }
    } catch (err) {
      jobsById.delete(job.reqId);
      if (queryQueue[0] === job) queryQueue.shift();
      if (activeDoc === job) activeDoc = null;
      if (!job.cancelled) emitJobError(job.reqId, err);
    }
    schedulePump();
  };

  const schedulePump = (): void => {
    if (pumping || cleaned) return;
    if (queryQueue.length === 0 && !activeDoc && docQueue.length === 0) {
      if (stdinClosed) shutdown();
      return;
    }
    pumping = true;
    setImmediate(stepPump);
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let reqId = -1;
    try {
      const req = JSON.parse(line) as {
        readonly id?: unknown;
        readonly items?: unknown;
        readonly cancel?: unknown;
      };
      if (typeof req.cancel === 'number' && req.id === undefined) {
        const target = jobsById.get(req.cancel);
        if (target) target.cancelled = true;
        return;
      }
      if (typeof req.id !== 'number' || !Array.isArray(req.items) || req.items.length === 0) {
        throw new Error('Embed request requires numeric id and non-empty items array');
      }
      reqId = req.id;
      const prepared = req.items.map((rawItem) => {
        if (!isObj(rawItem)) throw new Error('Embed item must be an object');
        return prepareEmbedItem(rawItem, vision, cfg);
      });
      const isQueryJob = req.items.every((rawItem) => isObj(rawItem) && rawItem.task === 'query');
      const job: QueuedEmbedJob = {
        reqId,
        prepared,
        vectors: [],
        index: 0,
        cancelled: false,
      };
      jobsById.set(reqId, job);
      if (isQueryJob) queryQueue.push(job);
      else docQueue.push(job);
      schedulePump();
    } catch (err) {
      emitJobError(reqId, err);
    }
  });
  rl.on('close', () => {
    stdinClosed = true;
    schedulePump();
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
