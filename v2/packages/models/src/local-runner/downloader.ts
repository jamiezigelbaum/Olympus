// Checksummed artifact downloader: pinned URL, SHA-256, atomic rename, Range resume, progress.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Limits, ModelSpec } from '@olympus/memory-core';
import { localCancel, localErr } from './process.ts';
import { extractZipEntry } from './zip.ts';

export interface PinnedArtifact {
  readonly name: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface PinnedRuntimeArtifact extends PinnedArtifact {
  readonly archiveEntry?: string;
  readonly extractedName?: string;
  readonly extractedSha256?: string;
}

export type DownloadStatus = 'downloading' | 'verifying' | 'verified' | 'failed';

export interface DownloadProgressEvent {
  readonly model_short_name: string;
  readonly artifact_name: string;
  readonly bytes_downloaded: number;
  readonly total_bytes: number;
  readonly status: DownloadStatus;
  readonly error?: string;
}

export interface DownloadOptions {
  readonly spec: ModelSpec;
  readonly destDir: string;
  readonly limits: Limits;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: DownloadProgressEvent) => void;
  readonly fetchImpl?: typeof fetch;
}

function parsePinnedArtifact(raw: unknown): PinnedArtifact | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { name, url, bytes, sha256 } = raw as Record<string, unknown>;
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    typeof url !== 'string' ||
    !url.trim() ||
    typeof bytes !== 'number' ||
    !Number.isInteger(bytes) ||
    bytes < 0 ||
    typeof sha256 !== 'string' ||
    !sha256.trim()
  ) {
    return null;
  }
  return { name: name.trim(), url: url.trim(), bytes, sha256: sha256.trim() };
}

export function extractPinnedArtifact(spec: ModelSpec): PinnedArtifact | null {
  return parsePinnedArtifact(spec.quirks?.download);
}

export function extractPinnedRuntimeArtifact(
  spec: ModelSpec,
  platformKey: string = `${process.platform}-${process.arch}`,
): PinnedRuntimeArtifact | null {
  const map = spec.quirks?.runtime_downloads;
  if (typeof map !== 'object' || map === null || Array.isArray(map)) return null;
  const raw = (map as Record<string, unknown>)[platformKey];
  const base = parsePinnedArtifact(raw);
  if (!base) return null;
  const rec = raw as Record<string, unknown>;
  const entry = typeof rec.archive_entry === 'string' ? rec.archive_entry.trim() : '';
  const extracted = typeof rec.extracted_name === 'string' ? rec.extracted_name.trim() : '';
  const extractedSha = typeof rec.extracted_sha256 === 'string' ? rec.extracted_sha256.trim() : '';
  return {
    ...base,
    ...(entry ? { archiveEntry: entry } : {}),
    ...(extracted ? { extractedName: extracted } : {}),
    ...(extractedSha ? { extractedSha256: extractedSha } : {}),
  };
}

export function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  return new Promise<string>((resolve, reject) => {
    createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function fileSizeOrZero(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : 0;
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return 0;
    throw err;
  }
}

export async function downloadPinnedArtifact(
  artifact: PinnedArtifact,
  options: DownloadOptions,
): Promise<string> {
  if (!options.limits) throw new Error('downloadPinnedArtifact requires limits');
  const { limits } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const finalPath = join(options.destDir, artifact.name);
  const partPath = `${finalPath}.part`;
  const expectedSha = artifact.sha256.toLowerCase();
  const emit = (status: DownloadStatus, bytesDownloaded: number, error?: string): void => {
    options.onProgress?.({
      model_short_name: options.spec.short_name,
      artifact_name: artifact.name,
      bytes_downloaded: bytesDownloaded,
      total_bytes: artifact.bytes,
      status,
      ...(error !== undefined ? { error } : {}),
    });
  };

  await mkdir(options.destDir, { recursive: true });
  const existingFinal = await fileSizeOrZero(finalPath);
  if (existingFinal > 0 && (artifact.bytes === 0 || existingFinal === artifact.bytes)) {
    emit('verifying', existingFinal);
    if ((await sha256File(finalPath)) === expectedSha) {
      emit('verified', existingFinal);
      return finalPath;
    }
  }

  let resumeOffset = await fileSizeOrZero(partPath);
  if (artifact.bytes > 0 && resumeOffset >= artifact.bytes) {
    if ((await sha256File(partPath)) === expectedSha) {
      await rename(partPath, finalPath);
      emit('verified', resumeOffset);
      return finalPath;
    }
    await unlink(partPath).catch(() => undefined);
    resumeOffset = 0;
  }

  if (options.signal?.aborted) throw new Error(`Download cancelled for ${artifact.name}`);
  const controller = new AbortController();
  let stallReason: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, waitingOn: string): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      stallReason = `Download stalled waiting for ${waitingOn} (${artifact.name}) after ${ms}ms`;
      controller.abort(new Error(stallReason));
    }, ms);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
  };
  const onAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    arm(limits.MODEL_CONNECT_TIMEOUT_MS, 'connect');
    const headers: Record<string, string> =
      resumeOffset > 0 ? { Range: `bytes=${resumeOffset}-` } : {};
    const res = await fetchImpl(artifact.url, { headers, signal: controller.signal });
    if (res.status !== 200 && res.status !== 206) {
      throw new Error(`Download failed for ${artifact.name}: HTTP ${res.status}`);
    }
    const appending = res.status === 206 && resumeOffset > 0;
    let downloaded = appending ? resumeOffset : 0;
    emit('downloading', downloaded);

    const reader = res.body?.getReader();
    if (!reader) throw new Error(`Empty response body for ${artifact.name}`);
    const fh = await open(partPath, appending ? 'a' : 'w');
    try {
      while (true) {
        arm(limits.MODEL_STREAM_STALL_MS, 'download chunk');
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          await fh.write(value);
          downloaded += value.byteLength;
          emit('downloading', downloaded);
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    } finally {
      await fh.close().catch(() => undefined);
    }

    if (timer !== undefined) clearTimeout(timer);
    emit('verifying', downloaded);
    if (artifact.bytes > 0 && downloaded !== artifact.bytes) {
      await unlink(partPath).catch(() => undefined);
      throw new Error(
        `Size mismatch for ${artifact.name}: expected ${artifact.bytes} bytes, got ${downloaded}`,
      );
    }
    const actualSha = await sha256File(partPath);
    if (actualSha !== expectedSha) {
      await unlink(partPath).catch(() => undefined);
      throw new Error(
        `SHA-256 mismatch for ${artifact.name}: expected ${expectedSha}, got ${actualSha}`,
      );
    }
    await rename(partPath, finalPath);
    emit('verified', downloaded);
    return finalPath;
  } catch (err) {
    const partial = await fileSizeOrZero(partPath);
    const msg = stallReason ?? (err instanceof Error ? err.message : String(err));
    emit('failed', partial, msg);
    throw stallReason ? new Error(stallReason) : err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

export async function downloadPinnedRuntimeArtifact(
  artifact: PinnedRuntimeArtifact,
  options: DownloadOptions,
): Promise<string> {
  if (!artifact.archiveEntry) {
    return downloadPinnedArtifact(artifact, options);
  }
  const expectedExtractedSha = artifact.extractedSha256?.trim().toLowerCase();
  if (!expectedExtractedSha) {
    throw new Error(
      `Pinned runtime artifact ${artifact.name} is missing extracted_sha256 checksum for ${artifact.archiveEntry}`,
    );
  }
  const outDir = join(options.destDir, 'runtime', artifact.sha256.toLowerCase());
  const fileName = artifact.extractedName ?? basename(artifact.archiveEntry);
  const outPath = join(outDir, fileName);
  if ((await fileSizeOrZero(outPath)) > 0) {
    if ((await sha256File(outPath)) === expectedExtractedSha) {
      return outPath;
    }
    await unlink(outPath).catch(() => undefined);
  }
  const archivePath = await downloadPinnedArtifact(artifact, options);
  await mkdir(outDir, { recursive: true });
  const archiveBytes = await readFile(archivePath);
  const extracted = extractZipEntry(archiveBytes, artifact.archiveEntry);
  if (!extracted) {
    throw new Error(`Archive ${artifact.name} does not contain ${artifact.archiveEntry}`);
  }
  const actualSha = createHash('sha256').update(extracted).digest('hex');
  if (actualSha !== expectedExtractedSha) {
    throw new Error(
      `SHA-256 mismatch for extracted ${fileName}: expected ${expectedExtractedSha}, got ${actualSha}`,
    );
  }
  const partPath = `${outPath}.part`;
  await writeFile(partPath, extracted);
  await rename(partPath, outPath);
  return outPath;
}

export async function resolveModelAssets(
  spec: ModelSpec,
  opts: {
    readonly limits: Limits;
    readonly modelsDir?: string;
    readonly modelPathResolver?: (spec: ModelSpec) => string | null;
    readonly libraryPathResolver?: (spec: ModelSpec) => string | null;
    readonly fetchImpl?: typeof fetch;
    readonly onDownloadProgress?: (event: DownloadProgressEvent) => void;
  },
  signal?: AbortSignal,
): Promise<{
  readonly modelPath: string | null;
  readonly libraryPath: string | null;
  readonly librarySha256: string | null;
  readonly cacheDir: string | null;
}> {
  const dlOpts = opts.modelsDir
    ? {
        spec,
        destDir: opts.modelsDir,
        limits: opts.limits,
        signal,
        onProgress: opts.onDownloadProgress,
        fetchImpl: opts.fetchImpl,
      }
    : null;
  const fetchOne = async (label: string, run: () => Promise<string>): Promise<string> => {
    try {
      return await run();
    } catch (err) {
      if (signal?.aborted) throw localCancel(spec, signal.reason);
      const detail = err instanceof Error ? err.message : String(err);
      throw localErr(
        'unavailable',
        spec,
        true,
        `Failed to fetch pinned ${label} for "${spec.short_name}": ${detail}`,
        err,
      );
    }
  };
  const artifact = extractPinnedArtifact(spec);
  const modelPath =
    artifact && dlOpts
      ? await fetchOne('artifact', () => downloadPinnedArtifact(artifact, dlOpts))
      : (opts.modelPathResolver?.(spec) ?? null);
  const runtime = extractPinnedRuntimeArtifact(spec);
  const libraryPath = opts.libraryPathResolver
    ? opts.libraryPathResolver(spec)
    : runtime && dlOpts
      ? await fetchOne('runtime library', () => downloadPinnedRuntimeArtifact(runtime, dlOpts))
      : modelPath && runtime?.extractedName
        ? join(dirname(modelPath), runtime.extractedName)
        : null;
  const librarySha256 = runtime?.extractedSha256 ?? null;
  const cacheDir = opts.modelsDir ? join(opts.modelsDir, 'cache') : null;
  return { modelPath, libraryPath, librarySha256, cacheDir };
}
