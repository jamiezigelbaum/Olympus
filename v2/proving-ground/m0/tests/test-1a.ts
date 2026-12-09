/**
 * M0 Test 1a: The embedding model beside the runtime.
 *
 * Seeded draw of 10 texts (short chats, mail, long docs, >=2 non-English)
 * and 5 photos from v1's stores (plain read-only SQL). Embeds each using
 * v1's exact text/photo preparation across 3 arms:
 *   1. bun_litert_helper  (Bun + LiteRT stdio helper)
 *   2. node_bun_helper    (Node spawning the Bun LiteRT helper as child process)
 *   3. node_native_runtime (reports not_available / no_official_runtime)
 *
 * Computes cosine similarity against the stored 768-dim float32 vectors,
 * plus load time, ms/item, items/sec, and peak RSS. Zero pass-mark assertions.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  detectArch,
  detectDataMode,
  detectPlatform,
  localLog,
  makeError,
  writeValidatedResult,
  type ErrorCode,
  type SafeError,
} from '../lib/result-writer.ts';
import { SeededRng } from '../lib/rng.ts';
import type { ITEM_KINDS_1A } from '../lib/schemas.ts';
import {
  cosineSimilarity,
  decodeFloat32Vector,
  maxVal,
  mean,
  minVal,
  nowMs,
  peakRssMb,
  percentile,
  round,
} from '../lib/stats.ts';
import {
  discoverAllStoreFiles,
  findBuiltInEmbeddingPaths,
  resolveMediaCachePhoto,
  type KnownSourceId,
} from '../lib/v1-discover.ts';
import { columnExists, openV1ReadOnly, tableExists } from '../lib/v1-sql.ts';

type ItemKind1a = (typeof ITEM_KINDS_1A)[number];

export interface SampledChunk {
  itemKind: ItemKind1a;
  source: KnownSourceId;
  prompt: string;
  imagePath?: string;
  charLen: number;
  storedVector: Float32Array;
  /** The parts of the prompt, for Test 1a-prep's variants (never written to any result). */
  prep: {
    title: string | null;
    searchText: string | null;
    mimeType: string;
    modified: string | null;
    boundedText: string;
    embeddingInputHash: string | null;
    mediaSha256: string | null;
  };
}

export function buildV1EmbeddingText(row: {
  title: string | null;
  search_text: string | null;
  mime_type: string;
  updated_at: string | null;
  authored_at: string | null;
  bounded_text: string;
}): string {
  const parts: string[] = [];
  if (row.title) parts.push(`Title: ${row.title}`);
  if (row.search_text) parts.push(`Context: ${row.search_text}`);
  if (row.mime_type) parts.push(`MIME type: ${row.mime_type}`);
  const mod = row.updated_at ?? row.authored_at;
  if (mod) parts.push(`Modified: ${mod}`);
  if (row.bounded_text) parts.push(row.bounded_text);
  return parts.join('\n');
}

export function formatV1DocumentPrompt(title: string | null, embeddingText: string): string {
  const cleanTitle = title?.replace(/\s+/g, ' ').trim() || 'none';
  return `title: ${cleanTitle} | text: ${embeddingText}`;
}

function looksNonEnglish(text: string): boolean {
  // Non-Latin scripts (CJK, Cyrillic, Arabic, Hebrew, Hangul, Devanagari, Greek, Thai)
  if (/[\u0400-\u04FF\u0590-\u06FF\u0900-\u097F\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(text)) {
    return true;
  }
  // Latin-script non-English heuristic (Spanish/French/German/Portuguese markers)
  const lower = text.toLowerCase();
  const hits = lower.match(/\b(hola|proyecto|equipo|informe|para|esta|bonjour|merci|avec|nicht|und|das|obrigado|voce|tambem)\b/g);
  return Boolean(hits && hits.length >= 2);
}

function classifyTextKind(source: KnownSourceId, text: string): ItemKind1a {
  if (looksNonEnglish(text)) return 'non_english';
  if (source === 'gmail.email') return 'mail';
  if ((source === 'telegram.messages' || source === 'whatsapp.personal.messages') && text.length <= 400) {
    return 'short_chat';
  }
  if (text.length > 1200) return 'long_doc';
  return 'text_other';
}

export function sampleFromV1(dataDir: string, rng: SeededRng, outDir: string, errors: SafeError[]): SampledChunk[] {
  const textBuckets: Record<Exclude<ItemKind1a, 'photo'>, SampledChunk[]> = {
    non_english: [],
    short_chat: [],
    mail: [],
    long_doc: [],
    text_other: [],
  };
  const photoPool: SampledChunk[] = [];

  for (const sf of discoverAllStoreFiles(dataDir)) {
    try {
      const db = openV1ReadOnly(sf.dbPath);
      try {
        if (!tableExists(db, 'items') || !tableExists(db, 'chunks') || !tableExists(db, 'chunk_embeddings')) continue;
        const hasMediaPath = columnExists(db, 'chunks', 'media_path');
        const hasMediaSha = columnExists(db, 'chunks', 'media_sha256');
        const hasSearchText = columnExists(db, 'items', 'search_text');

        // Cap per-store scan cleanly using deterministic order so huge stores stay fast.
        // Photo chunks get their own capped query: in a big store they can sit past the
        // first rows, and an unfiltered cap then samples no photo at all.
        const mediaFilter = hasMediaPath || hasMediaSha
          ? `AND (${[hasMediaPath ? 'c.media_path IS NOT NULL' : '', hasMediaSha ? 'c.media_sha256 IS NOT NULL' : ''].filter(Boolean).join(' OR ')})`
          : null;
        const rowsFor = (extra: string) => db
          .query(
            `SELECT i.title, ${hasSearchText ? 'i.search_text' : 'NULL AS search_text'},
                    i.mime_type, i.authored_at, i.updated_at,
                    c.bounded_text, c.embedding_input_hash,
                    ${hasMediaPath ? 'c.media_path' : 'NULL AS media_path'},
                    ${hasMediaSha ? 'c.media_sha256' : 'NULL AS media_sha256'},
                    e.embedding
             FROM chunk_embeddings e
             JOIN chunks c ON c.chunk_pk = e.chunk_pk AND c.item_pk = e.item_pk
             JOIN items i ON i.item_pk = c.item_pk
             WHERE i.tombstoned = 0
               AND (c.embedding_input_hash IS NULL OR e.content_hash = c.embedding_input_hash)
               ${extra}
             LIMIT 4000`,
          )
          .all() as Array<{
            title: string | null;
            search_text: string | null;
            mime_type: string;
            authored_at: string | null;
            updated_at: string | null;
            bounded_text: string;
            embedding_input_hash: string | null;
            media_path: string | null;
            media_sha256: string | null;
            embedding: Uint8Array;
          }>;
        const rows = rowsFor('');
        const mediaRows = mediaFilter ? rowsFor(mediaFilter) : [];

        for (const [r, fromMediaQuery] of [
          ...rows.map((row) => [row, false] as const),
          ...mediaRows.map((row) => [row, true] as const),
        ]) {
          if (!r.embedding || r.embedding.byteLength < 16) continue;
          const vec = decodeFloat32Vector(r.embedding);
          const embedText = buildV1EmbeddingText(r);
          const prompt = formatV1DocumentPrompt(r.title, embedText);
          const prep = {
            title: r.title,
            searchText: r.search_text,
            mimeType: r.mime_type,
            modified: r.updated_at ?? r.authored_at,
            boundedText: r.bounded_text,
            embeddingInputHash: r.embedding_input_hash,
            mediaSha256: r.media_sha256,
          };

          if (r.media_sha256 || r.media_path) {
            // Photos come from the photo-only query, so none is counted twice.
            if (!fromMediaQuery) continue;
            const resolved = resolveMediaCachePhoto(dataDir, r.media_sha256, r.media_path);
            if (resolved) {
              photoPool.push({
                itemKind: 'photo',
                source: sf.source,
                prompt,
                imagePath: resolved,
                charLen: r.bounded_text.length,
                storedVector: new Float32Array(vec),
                prep,
              });
            }
            continue;
          }

          if (!r.bounded_text.trim()) continue;
          const kind = classifyTextKind(sf.source, r.bounded_text) as Exclude<ItemKind1a, 'photo'>;
          textBuckets[kind].push({
            itemKind: kind,
            source: sf.source,
            prompt,
            charLen: r.bounded_text.length,
            storedVector: new Float32Array(vec),
            prep,
          });
        }
      } finally {
        db.close();
      }
    } catch (err) {
      localLog(outDir, '1a', `store scan error (${sf.source}): ${String(err)}`);
      errors.push(makeError('sqlite_query_failed', 'tests/test-1a.ts', 222));
    }
  }

  // Pick 10 texts stratified: 2 non_english, 3 short_chat, 2 mail, 3 long_doc (fill remainder from other pools)
  const pickedTexts: SampledChunk[] = [];
  const take = (pool: SampledChunk[], n: number) => {
    const chosen = rng.sample(pool, n);
    pickedTexts.push(...chosen);
  };
  take(textBuckets.non_english, 2);
  take(textBuckets.short_chat, 3);
  take(textBuckets.mail, 2);
  take(textBuckets.long_doc, 3);

  if (pickedTexts.length < 10) {
    const chosenSet = new Set(pickedTexts);
    const remaining = [
      ...textBuckets.text_other,
      ...textBuckets.short_chat,
      ...textBuckets.mail,
      ...textBuckets.long_doc,
      ...textBuckets.non_english,
    ].filter((c) => !chosenSet.has(c));
    take(remaining, 10 - pickedTexts.length);
  }

  const pickedPhotos = rng.sample(photoPool, 5);
  return [...pickedTexts.slice(0, 10), ...pickedPhotos];
}

interface ArmOutputItem {
  ok: boolean;
  embedMs: number;
  dimension?: number;
  vectorsB64?: string;
  errorCode?: ErrorCode;
}

async function runBunHelperArm(
  helperScript: string,
  settings: Record<string, unknown>,
  samples: SampledChunk[],
): Promise<{
  ok: boolean;
  device: 'cpu' | 'gpu' | 'metal' | 'unknown';
  vision: boolean;
  loadMs: number;
  peakRssMb: number;
  outputs: ArmOutputItem[];
  errorCode: ErrorCode;
}> {
  const tStart = nowMs();
  const child = spawn(process.execPath, [helperScript, JSON.stringify(settings)], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  // The native library logs to stdout too ("INFO: Loaded OpenCL library" on GPU): read only protocol lines.
  const iter = (async function* () { for await (const l of rl) if (l.startsWith('{')) yield l; })();

  const readyLine = await iter.next();
  if (readyLine.done) {
    return { ok: false, device: 'unknown', vision: false, loadMs: 0, peakRssMb: peakRssMb(), outputs: [], errorCode: 'helper_spawn_failed' };
  }
  const ready = JSON.parse(readyLine.value) as { ready?: boolean; device?: string; vision?: boolean };
  if (!ready.ready) {
    child.kill('SIGKILL');
    return { ok: false, device: 'unknown', vision: false, loadMs: 0, peakRssMb: peakRssMb(), outputs: [], errorCode: 'helper_spawn_failed' };
  }
  const loadMs = nowMs() - tStart;

  const outputs: ArmOutputItem[] = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const t0 = nowMs();
    child.stdin.write(`${JSON.stringify({ id: i + 1, items: [{ text: s.prompt, ...(s.imagePath ? { image: s.imagePath } : {}) }] })}\n`);
    const line = await iter.next();
    const dt = nowMs() - t0;
    if (line.done) {
      outputs.push({ ok: false, embedMs: dt, errorCode: 'helper_protocol_error' });
      break;
    }
    const resp = JSON.parse(line.value) as { dimension?: number; vectors?: string; error?: string };
    if (resp.error || !resp.vectors) {
      outputs.push({ ok: false, embedMs: dt, errorCode: 'helper_protocol_error' });
    } else {
      outputs.push({ ok: true, embedMs: dt, dimension: resp.dimension, vectorsB64: resp.vectors });
    }
  }
  child.stdin.end();
  await new Promise((r) => child.on('close', r));

  const dev = ready.device === 'gpu' ? 'gpu' : ready.device === 'cpu' ? 'cpu' : 'unknown';
  return {
    ok: true,
    device: dev,
    vision: Boolean(ready.vision),
    loadMs: round(loadMs, 2),
    peakRssMb: peakRssMb(),
    outputs,
    errorCode: 'none',
  };
}

async function runNodeChildHelperArm(
  nodeDriverScript: string,
  helperScript: string,
  settings: Record<string, unknown>,
  samples: SampledChunk[],
): Promise<{
  ok: boolean;
  device: 'cpu' | 'gpu' | 'metal' | 'unknown';
  vision: boolean;
  loadMs: number;
  peakRssMb: number;
  outputs: ArmOutputItem[];
  errorCode: ErrorCode;
}> {
  const payload = JSON.stringify({
    bunBin: process.execPath,
    helperScript,
    settings,
    items: samples.map((s) => ({ text: s.prompt, ...(s.imagePath ? { image: s.imagePath } : {}) })),
  });

  const child = spawn('node', [nodeDriverScript], { stdio: ['pipe', 'pipe', 'pipe'] });
  const stdoutChunks: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => stdoutChunks.push(c));
  child.stdin.write(payload);
  child.stdin.end();

  const exitCode: number = await new Promise((resolve) => child.on('close', (code) => resolve(code ?? 1)));
  if (exitCode !== 0) {
    return { ok: false, device: 'unknown', vision: false, loadMs: 0, peakRssMb: peakRssMb(), outputs: [], errorCode: 'helper_spawn_failed' };
  }
  const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString('utf8')) as {
    ok: boolean;
    device?: string;
    vision?: boolean;
    loadMs?: number;
    peakRssMb?: number;
    outputs?: ArmOutputItem[];
    errorCode?: ErrorCode;
  };
  const dev = parsed.device === 'gpu' ? 'gpu' : parsed.device === 'cpu' ? 'cpu' : 'unknown';
  return {
    ok: Boolean(parsed.ok),
    device: dev,
    vision: Boolean(parsed.vision),
    loadMs: round(parsed.loadMs ?? 0, 2),
    peakRssMb: round(parsed.peakRssMb ?? 0, 2),
    outputs: parsed.outputs ?? [],
    errorCode: parsed.errorCode ?? 'none',
  };
}

function summarizeArm(
  arm: 'bun_litert_helper' | 'node_bun_helper' | 'node_native_runtime',
  run: {
    ok: boolean;
    device: 'cpu' | 'gpu' | 'metal' | 'unknown';
    vision: boolean;
    loadMs: number;
    peakRssMb: number;
    outputs: ArmOutputItem[];
    errorCode: ErrorCode;
  },
  samples: SampledChunk[],
) {
  if (!run.ok) {
    return {
      arm,
      status: run.errorCode === 'no_official_runtime' ? ('not_available' as const) : ('failed' as const),
      reason_code: run.errorCode,
      device: run.device,
      vision_enabled: run.vision,
      load_ms: null,
      text_count: 0,
      photo_count: 0,
      text_ms_per_item: null,
      photo_ms_per_item: null,
      items_per_sec: null,
      peak_rss_mb: run.peakRssMb || null,
      text_cosine_min: null,
      text_cosine_p50: null,
      text_cosine_max: null,
      photo_cosine_min: null,
      photo_cosine_p50: null,
      photo_cosine_max: null,
      samples: [],
    };
  }

  const textCos: number[] = [];
  const photoCos: number[] = [];
  const textTimes: number[] = [];
  const photoTimes: number[] = [];
  const allTimes: number[] = [];
  const sampleResults = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const out = run.outputs[i];
    if (!out || !out.ok || !out.vectorsB64) {
      sampleResults.push({
        index: i,
        item_kind: s.itemKind,
        source: s.source,
        char_len: s.charLen,
        cosine: null,
        embed_ms: out ? round(out.embedMs, 3) : null,
        error_code: out?.errorCode ?? ('helper_protocol_error' as const),
      });
      continue;
    }
    const bytes = Buffer.from(out.vectorsB64, 'base64');
    const vec = decodeFloat32Vector(bytes);
    const cos = round(cosineSimilarity(vec, s.storedVector), 6);
    allTimes.push(out.embedMs);
    if (s.itemKind === 'photo') {
      photoCos.push(cos);
      photoTimes.push(out.embedMs);
    } else {
      textCos.push(cos);
      textTimes.push(out.embedMs);
    }
    sampleResults.push({
      index: i,
      item_kind: s.itemKind,
      source: s.source,
      char_len: s.charLen,
      cosine: cos,
      embed_ms: round(out.embedMs, 3),
      error_code: 'none' as const,
    });
  }

  const totalMs = allTimes.reduce((a, b) => a + b, 0);
  const itemsPerSec = totalMs > 0 ? round((allTimes.length / totalMs) * 1000, 2) : null;

  return {
    arm,
    status: 'ok' as const,
    reason_code: 'none' as const,
    device: run.device,
    vision_enabled: run.vision,
    load_ms: run.loadMs,
    text_count: textCos.length,
    photo_count: photoCos.length,
    text_ms_per_item: mean(textTimes) !== null ? round(mean(textTimes)!, 3) : null,
    photo_ms_per_item: mean(photoTimes) !== null ? round(mean(photoTimes)!, 3) : null,
    items_per_sec: itemsPerSec,
    peak_rss_mb: run.peakRssMb,
    text_cosine_min: minVal(textCos),
    text_cosine_p50: percentile(textCos, 50),
    text_cosine_max: maxVal(textCos),
    photo_cosine_min: minVal(photoCos),
    photo_cosine_p50: percentile(photoCos, 50),
    photo_cosine_max: maxVal(photoCos),
    samples: sampleResults,
  };
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-1a.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const rng = new SeededRng(seed);
  const dataMode = detectDataMode(dataDir);
  const errors: SafeError[] = [];

  const samples = sampleFromV1(dataDir, rng, outDir, errors);
  const sampledTexts = samples.filter((s) => s.itemKind !== 'photo').length;
  const sampledPhotos = samples.filter((s) => s.itemKind === 'photo').length;
  const sampledNonEnglish = samples.filter((s) => s.itemKind === 'non_english').length;
  const vectorDim = samples[0]?.storedVector.length ?? 768;

  const modelPaths = findBuiltInEmbeddingPaths(dataDir);
  const hasRealLiteRt = Boolean(modelPaths.modelPath && modelPaths.libraryPath);

  const scriptRoot = dirname(import.meta.dir);
  const helperScript = join(scriptRoot, 'lib', 'litert-stdio-helper.ts');
  const nodeDriverScript = join(import.meta.dir, 'test-1a-node.mjs');

  let modelMode: 'real_litert' | 'synthetic_stub' | 'none' = 'none';
  let helperSettings: Record<string, unknown> | null = null;

  if (hasRealLiteRt) {
    modelMode = 'real_litert';
    const linuxHeadless = process.platform === 'linux' && !existsSync('/dev/dri/renderD128');
    helperSettings = {
      mode: 'litert',
      library: modelPaths.libraryPath,
      model: modelPaths.modelPath,
      cacheDir: modelPaths.cacheDir,
      threads: 2,
      device: linuxHeadless ? 'cpu' : 'auto',
      vision: true,
      visionTokensPerImage: 140,
      dim: vectorDim,
    };
  } else if (dataMode === 'synthetic') {
    modelMode = 'synthetic_stub';
    helperSettings = { mode: 'synthetic_stub', dim: vectorDim };
  }

  const arms: ReturnType<typeof summarizeArm>[] = [];
  const write = (final: boolean) =>
    writeValidatedResult(outDir, '1a', {
      test_id: '1a' as const,
      status: !final
        ? ('partial' as const)
        : helperSettings && errors.length === 0
          ? ('ok' as const)
          : helperSettings
            ? ('partial' as const)
            : ('model_missing' as const),
      data_mode: dataMode,
      platform: detectPlatform(),
      arch: detectArch(),
      seed,
      elapsed_ms: round(nowMs() - t0, 2),
      errors,
      model_mode: modelMode,
      vector_dim: vectorDim,
      sampled_texts: sampledTexts,
      sampled_photos: sampledPhotos,
      sampled_non_english: sampledNonEnglish,
      arms,
    });
  // Each finished arm is written at once, so a kill loses only the running arm.
  const addArm = (a: ReturnType<typeof summarizeArm>) => {
    arms.push(a);
    write(false);
  };
  if (helperSettings) {
    const bunRun = await runBunHelperArm(helperScript, helperSettings, samples);
    addArm(summarizeArm('bun_litert_helper', bunRun, samples));

    const nodeRun = await runNodeChildHelperArm(nodeDriverScript, helperScript, helperSettings, samples);
    addArm(summarizeArm('node_bun_helper', nodeRun, samples));
  } else {
    errors.push(makeError('model_missing', 'tests/test-1a.ts', 569));
    const missing = {
      ok: false,
      device: 'unknown' as const,
      vision: false,
      loadMs: 0,
      peakRssMb: peakRssMb(),
      outputs: [],
      errorCode: 'model_missing' as const,
    };
    addArm(summarizeArm('bun_litert_helper', missing, samples));
    addArm(summarizeArm('node_bun_helper', missing, samples));
  }

  // Arm 3: Node native runtime check (Google provides no official Node native addon for LiteRT-LM)
  addArm(
    summarizeArm(
      'node_native_runtime',
      {
        ok: false,
        device: 'unknown',
        vision: false,
        loadMs: 0,
        peakRssMb: 0,
        outputs: [],
        errorCode: 'no_official_runtime',
      },
      samples,
    ),
  );

  write(true);
  console.log(
    `Test 1a complete (${modelMode}): ${sampledTexts} texts (${sampledNonEnglish} non-EN), ${sampledPhotos} photos; ` +
      arms.map((a) => `${a.arm}=${a.status}(text_min=${a.text_cosine_min},photo_min=${a.photo_cosine_min})`).join(' '),
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
