/**
 * M0 Test 1a-prep: which preparation step moves a re-embedded vector off the stored one.
 *
 * Same seeded sample as Test 1a (10 texts, 5 photos). Each item is embedded again under
 * variants that change one step at a time from v1's preparation, and every vector is compared
 * with the stored one (cosine). Results are numbers only.
 *
 * Steps and their variants (v1 at the v1-archive tag; these settings have not changed since
 * EmbeddingGemma 2 landed, so earlier rules are the pre-EG2 prompt shape):
 *   - device and threads:  device_cpu, cpu_threads_4 (base is the device Test 1a used)
 *   - where a long text is cut: max_tokens_512, max_tokens_1024, max_tokens_8192 (v1: 2,048,
 *     longer inputs read in pieces and averaged; 8,192 runs on the CPU, the only device that takes it)
 *   - what is prepended:   no_doc_prefix (no "title: … | text: "), title_newline (the pre-EG2
 *     shape, title then newline), no_meta_header (chunk text only), no_context_line,
 *     no_modified_line
 *   - photos:              image_only, text_only, vision_tokens_70
 *     (280 tokens a picture starts no image encoder in LiteRT 0.18, so it is left out; v1 reads the prepared copy in media-cache; whether those bytes are the ones v1 embedded
 *     is checked directly, photo_bytes_match, so resizing, resampling, orientation and JPEG
 *     quality are settled by that check rather than re-made here)
 * Also per item: whether v1's input hash (sha256 of the embedding text, and of the picture's
 * digest for a photo) matches the text this test builds (input_hash_match).
 *
 * Order and early stop: device_cpu runs first, then max_tokens_8192. If the device alone brings
 * every photo to the stored vector (cosine >= M0_1AP_EXPLAINED_COS, default 0.999) and every
 * text item reaches it under device_cpu or the 8,192 cut, the remaining variants are not run
 * (stopped_early). M0_1AP_ALL=1 runs every variant regardless. The threshold only decides
 * whether to keep measuring; it is recorded, and it is not a pass mark.
 *
 * Made-up proof: on synthetic data with M0_1AP_PLANT=<variant>, the stored vectors are replaced
 * by the stub embedding of that variant's input, and the result says whether the best variant
 * for every item is the planted one.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  detectArch,
  detectDataMode,
  detectPlatform,
  localLog,
  makeError,
  writeValidatedResult,
  type SafeError,
} from '../lib/result-writer.ts';
import { SeededRng } from '../lib/rng.ts';
import type { VARIANTS_1AP } from '../lib/schemas.ts';
import { cosineSimilarity, decodeFloat32Vector, maxVal, minVal, nowMs, percentile, round } from '../lib/stats.ts';
import { findBuiltInEmbeddingPaths } from '../lib/v1-discover.ts';
import { buildV1EmbeddingText, formatV1DocumentPrompt, sampleFromV1, type SampledChunk } from './test-1a.ts';

type Variant = (typeof VARIANTS_1AP)[number];
type Applies = 'text' | 'photo' | 'both';

interface EngineSettings {
  device?: 'auto' | 'cpu' | 'gpu';
  threads?: number;
  maxInputTokens?: number;
  visionTokensPerImage?: number;
}

interface VariantDef {
  variant: Variant;
  applies: Applies;
  engine: EngineSettings;
  /** The helper input for one item; null when the variant does not apply to it. */
  input: (s: SampledChunk) => { text: string; image?: string } | null;
  /** The text v1 would have hashed for this variant's input, when that text is the embedding text. */
  hashedText?: (s: SampledChunk) => string;
}

const sha256 = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');

function embedText(s: SampledChunk, drop: { meta?: boolean; context?: boolean; modified?: boolean } = {}): string {
  const p = s.prep;
  if (drop.meta) return p.boundedText;
  return buildV1EmbeddingText({
    title: p.title,
    search_text: drop.context ? null : p.searchText,
    mime_type: p.mimeType,
    updated_at: drop.modified ? null : p.modified,
    authored_at: null,
    bounded_text: p.boundedText,
  });
}

const withImage = (s: SampledChunk, text: string) => ({ text, ...(s.imagePath ? { image: s.imagePath } : {}) });

function variantDefs(): VariantDef[] {
  const doc = (s: SampledChunk, t: string) => formatV1DocumentPrompt(s.prep.title, t);
  return [
    { variant: 'base', applies: 'both', engine: {}, input: (s) => withImage(s, s.prompt), hashedText: (s) => embedText(s) },
    { variant: 'device_cpu', applies: 'both', engine: { device: 'cpu' }, input: (s) => withImage(s, s.prompt) },
    { variant: 'cpu_threads_4', applies: 'both', engine: { device: 'cpu', threads: 4 }, input: (s) => withImage(s, s.prompt) },
    { variant: 'max_tokens_512', applies: 'text', engine: { maxInputTokens: 512 }, input: (s) => withImage(s, s.prompt) },
    { variant: 'max_tokens_1024', applies: 'text', engine: { maxInputTokens: 1024 }, input: (s) => withImage(s, s.prompt) },
    // LiteRT 0.18 runs inputs past 2,048 tokens on the CPU only; compare this one with device_cpu.
    { variant: 'max_tokens_8192', applies: 'text', engine: { device: 'cpu', maxInputTokens: 8192 }, input: (s) => withImage(s, s.prompt) },
    { variant: 'no_doc_prefix', applies: 'both', engine: {}, input: (s) => withImage(s, embedText(s)) },
    {
      variant: 'title_newline',
      applies: 'both',
      engine: {},
      input: (s) => withImage(s, `${s.prep.title ? `${s.prep.title}\n` : ''}${embedText(s)}`),
    },
    {
      variant: 'no_meta_header',
      applies: 'both',
      engine: {},
      input: (s) => withImage(s, doc(s, embedText(s, { meta: true }))),
      hashedText: (s) => embedText(s, { meta: true }),
    },
    {
      variant: 'no_context_line',
      applies: 'both',
      engine: {},
      input: (s) => (s.prep.searchText ? withImage(s, doc(s, embedText(s, { context: true }))) : null),
      hashedText: (s) => embedText(s, { context: true }),
    },
    {
      variant: 'no_modified_line',
      applies: 'both',
      engine: {},
      input: (s) => (s.prep.modified ? withImage(s, doc(s, embedText(s, { modified: true }))) : null),
      hashedText: (s) => embedText(s, { modified: true }),
    },
    { variant: 'image_only', applies: 'photo', engine: {}, input: (s) => (s.imagePath ? { text: '', image: s.imagePath } : null) },
    { variant: 'text_only', applies: 'photo', engine: {}, input: (s) => ({ text: s.prompt }) },
    { variant: 'vision_tokens_70', applies: 'photo', engine: { visionTokensPerImage: 70 }, input: (s) => withImage(s, s.prompt) },
  ];
}

function applies(def: VariantDef, s: SampledChunk): boolean {
  const isPhoto = s.itemKind === 'photo';
  return def.applies === 'both' || (def.applies === 'photo') === isPhoto;
}

function inputHashMatches(s: SampledChunk, text: string): boolean | null {
  if (!s.prep.embeddingInputHash) return null;
  const hashed = s.prep.mediaSha256 ? `${text}\n\u0000image:sha256:${s.prep.mediaSha256}` : text;
  return sha256(hashed) === s.prep.embeddingInputHash;
}

/** One helper process per engine setting; returns a vector (or null) per request, in order. */
async function embedAll(
  helperScript: string,
  settings: Record<string, unknown>,
  items: Array<{ text: string; image?: string }>,
  outDir: string,
): Promise<{ device: 'cpu' | 'gpu' | 'unknown'; vectors: Array<Float32Array | null> }> {
  const child = spawn(process.execPath, [helperScript, JSON.stringify(settings)], { stdio: ['pipe', 'pipe', 'ignore'] });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  // The native library writes log lines to stdout too: read only protocol lines.
  const iter = (async function* () {
    for await (const l of rl) if (l.startsWith('{')) yield l;
  })();
  const vectors: Array<Float32Array | null> = [];
  let device: 'cpu' | 'gpu' | 'unknown' = 'unknown';
  try {
    const first = await iter.next();
    const ready = first.done ? null : (JSON.parse(first.value) as { ready?: boolean; device?: string });
    if (!ready?.ready) {
      localLog(outDir, '1a-prep', 'helper did not start');
      return { device, vectors: items.map(() => null) };
    }
    device = ready.device === 'gpu' ? 'gpu' : ready.device === 'cpu' ? 'cpu' : 'unknown';
    for (let i = 0; i < items.length; i++) {
      child.stdin.write(`${JSON.stringify({ id: i + 1, items: [items[i]] })}\n`);
      const line = await iter.next();
      if (line.done) {
        while (vectors.length < items.length) vectors.push(null);
        break;
      }
      const resp = JSON.parse(line.value) as { vectors?: string; error?: string };
      if (resp.error) localLog(outDir, '1a-prep', `item ${i}: ${resp.error}`);
      vectors.push(resp.vectors ? decodeFloat32Vector(Buffer.from(resp.vectors, 'base64')) : null);
    }
  } finally {
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
  }
  return { device, vectors };
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-1a-prep.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const rng = new SeededRng(seed);
  const dataMode = detectDataMode(dataDir);
  const errors: SafeError[] = [];
  const samples = sampleFromV1(dataDir, rng, outDir, errors);
  const vectorDim = samples[0]?.storedVector.length ?? 768;

  const helperScript = join(dirname(import.meta.dir), 'lib', 'litert-stdio-helper.ts');
  const paths = findBuiltInEmbeddingPaths(dataDir);
  const real = Boolean(paths.modelPath && paths.libraryPath);
  const linuxHeadless = process.platform === 'linux' && !existsSync('/dev/dri/renderD128');
  // The same engine settings Test 1a uses; each variant changes one of them.
  const baseSettings: Record<string, unknown> | null = real
    ? {
        mode: 'litert',
        library: paths.libraryPath,
        model: paths.modelPath,
        cacheDir: paths.cacheDir,
        threads: 2,
        device: linuxHeadless ? 'cpu' : 'auto',
        vision: true,
        visionTokensPerImage: 140,
        maxInputTokens: 2048,
        dim: vectorDim,
      }
    : dataMode === 'synthetic'
      ? { mode: 'synthetic_stub', dim: vectorDim }
      : null;

  const defs = variantDefs();
  const explainedCos = Number(process.env.M0_1AP_EXPLAINED_COS ?? '0.999');
  const runAll = process.env.M0_1AP_ALL === '1';
  let photosExplained: boolean | null = null;
  let textsExplained: boolean | null = null;
  let stoppedEarly = false;
  let variantsNotRun = 0;
  const plantName = process.env.M0_1AP_PLANT as Variant | undefined;
  const plant = dataMode === 'synthetic' && plantName ? defs.find((d) => d.variant === plantName) : undefined;
  if (plant && baseSettings) {
    // Made-up proof: the stored vector becomes the stub's vector for the planted variant's input.
    const plantItems = samples.map((s) => (applies(plant, s) ? plant.input(s) : null) ?? { text: s.prompt });
    const planted = await embedAll(helperScript, { mode: 'synthetic_stub', dim: vectorDim }, plantItems, outDir);
    samples.forEach((s, i) => {
      if (planted.vectors[i]) s.storedVector = planted.vectors[i]!;
    });
  }

  // cosines[variant][index]
  const cos = new Map<Variant, Array<number | null>>();
  const deviceOf = new Map<Variant, 'cpu' | 'gpu' | 'unknown'>();
  const variantsOut: unknown[] = [];
  const cells: unknown[] = [];
  const write = (final: boolean) =>
    writeValidatedResult(outDir, '1a-prep', {
      test_id: '1a-prep' as const,
      status: !final ? ('partial' as const) : baseSettings ? ('ok' as const) : ('model_missing' as const),
      data_mode: dataMode,
      platform: detectPlatform(),
      arch: detectArch(),
      seed,
      elapsed_ms: round(nowMs() - t0, 2),
      errors,
      model_mode: real ? ('real_litert' as const) : baseSettings ? ('synthetic_stub' as const) : ('none' as const),
      vector_dim: vectorDim,
      sampled_texts: samples.filter((s) => s.itemKind !== 'photo').length,
      sampled_photos: samples.filter((s) => s.itemKind === 'photo').length,
      planted_variant: plant ? plant.variant : null,
      // Over the items the planted variant applies to (the others keep v1's input).
      planted_found:
        plant && final
          ? itemsSummary().every((it, i) => !applies(plant, samples[i]!) || !plant.input(samples[i]!) || it.best_variant === plant.variant)
          : null,
      explained_cos_threshold: explainedCos,
      photos_explained_by_device: photosExplained,
      texts_explained_by_device_or_8192: textsExplained,
      stopped_early: stoppedEarly,
      variants_not_run: variantsNotRun,
      items: final ? itemsSummary() : [],
      variants: variantsOut,
      cells,
    });

  const itemsSummary = () =>
    samples.map((s, i) => {
      let best: Variant | null = null;
      let bestCos: number | null = null;
      for (const [v, arr] of cos) {
        const c = arr[i];
        if (typeof c === 'number' && (bestCos === null || c > bestCos)) {
          bestCos = c;
          best = v;
        }
      }
      let bytesMatch: boolean | null = null;
      if (s.imagePath && s.prep.mediaSha256) {
        try {
          bytesMatch = sha256(readFileSync(s.imagePath)) === s.prep.mediaSha256;
        } catch {
          bytesMatch = false;
        }
      }
      return {
        index: i,
        item_kind: s.itemKind,
        source: s.source,
        char_len: s.charLen,
        base_input_hash_match: inputHashMatches(s, embedText(s)),
        photo_bytes_match: bytesMatch,
        best_variant: best,
        best_cosine: bestCos,
      };
    });

  if (!baseSettings) {
    errors.push(makeError('model_missing', 'tests/test-1a-prep.ts', 308));
    write(true);
    return;
  }

  // Group variants by engine settings: one helper process per group. The device group runs
  // first and the 8,192 cut second; if they explain every item, the rest is not run.
  const groups = new Map<string, VariantDef[]>();
  const firstKeys = ['device_cpu', 'max_tokens_8192'].map((v) => JSON.stringify(defs.find((d) => d.variant === v)!.engine));
  for (const k of firstKeys) groups.set(k, []);
  for (const d of defs) {
    const key = JSON.stringify(d.engine);
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  const explained = (variants: Variant[], pick: (s: SampledChunk) => boolean): boolean | null => {
    const idx = samples.map((s, i) => (pick(s) ? i : -1)).filter((i) => i >= 0);
    if (idx.length === 0) return null;
    return idx.every((i) => variants.some((v) => {
      const c = cos.get(v)?.[i];
      return typeof c === 'number' && c >= explainedCos;
    }));
  };
  let groupsDone = 0;
  for (const [key, groupDefs] of groups) {
    if (groupsDone === firstKeys.length) {
      photosExplained = explained(['device_cpu'], (s) => s.itemKind === 'photo');
      textsExplained = explained(['device_cpu', 'max_tokens_8192'], (s) => s.itemKind !== 'photo');
      if (!runAll && photosExplained !== false && textsExplained !== false && (photosExplained || textsExplained)) {
        stoppedEarly = true;
        variantsNotRun = defs.length - cos.size;
        localLog(outDir, '1a-prep', `stopped after device_cpu and max_tokens_8192: ${variantsNotRun} variants not run`);
        break;
      }
    }
    groupsDone++;
    const settings = { ...baseSettings, ...JSON.parse(key) };
    const reqs: Array<{ variant: Variant; index: number; input: { text: string; image?: string } }> = [];
    for (const d of groupDefs) {
      samples.forEach((s, i) => {
        if (!applies(d, s)) return;
        const input = d.input(s);
        if (input) reqs.push({ variant: d.variant, index: i, input });
      });
    }
    const out = await embedAll(helperScript, settings, reqs.map((r) => r.input), outDir);
    for (const d of groupDefs) {
      const arr: Array<number | null> = samples.map(() => null);
      reqs.forEach((r, k) => {
        if (r.variant !== d.variant) return;
        const v = out.vectors[k];
        arr[r.index] = v ? round(cosineSimilarity(v, samples[r.index]!.storedVector), 6) : null;
      });
      cos.set(d.variant, arr);
      deviceOf.set(d.variant, out.device);
      const vals = arr.filter((c): c is number => typeof c === 'number');
      const wanted = samples.filter((s) => applies(d, s) && d.input(s)).length;
      variantsOut.push({
        variant: d.variant,
        applies_to: d.applies,
        status: vals.length === 0 ? (wanted === 0 ? 'skipped' : 'failed') : vals.length < wanted ? 'partial' : 'ok',
        device: out.device,
        item_count: vals.length,
        cosine_min: minVal(vals),
        cosine_p50: percentile(vals, 50),
        cosine_max: maxVal(vals),
      });
      if (vals.length < wanted) errors.push(makeError('helper_protocol_error', 'tests/test-1a-prep.ts', 374));
      samples.forEach((s, i) => {
        if (!applies(d, s) || !d.input(s)) return;
        cells.push({
          index: i,
          variant: d.variant,
          cosine: arr[i],
          input_hash_match: d.hashedText ? inputHashMatches(s, d.hashedText(s)) : null,
        });
      });
    }
    write(false);
  }
  write(true);
  console.log(
    `Test 1a-prep complete (${real ? 'real_litert' : 'synthetic_stub'}): ` +
      (variantsOut as Array<{ variant: string; cosine_min: number | null; cosine_p50: number | null }>)
        .map((v) => `${v.variant}=${v.cosine_min}/${v.cosine_p50}`)
        .join(' ') +
      (plant ? ` planted=${plant.variant}` : ''),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
