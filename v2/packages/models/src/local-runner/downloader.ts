// Checksummed artifact downloader: pinned URL, SHA-256, atomic rename, Range resume, progress.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Limits, ModelSpec } from '@olympus/memory-core';
import { openOwnedDir } from '@olympus/memory-core/owned-dir';
import { errMsg, isObj } from '../err-msg.ts';
import { runnerCancel, runnerFail, unrefTimer } from './process.ts';
import { extractZipEntry } from './zip.ts';

export interface PinnedArtifact {
  readonly name: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface PinnedRuntimeArtifact extends PinnedArtifact {
  readonly archiveEntry?: string;
  readonly archiveFormat?: 'zip' | 'tar.gz';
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

const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function parsePinnedArtifact(raw: unknown): PinnedArtifact | null {
  if (!isObj(raw)) return null;
  const name = trimStr(raw.name);
  const url = trimStr(raw.url);
  const sha256 = trimStr(raw.sha256);
  const bytes = raw.bytes;
  if (
    !name ||
    !url ||
    !sha256 ||
    typeof bytes !== 'number' ||
    !Number.isInteger(bytes) ||
    bytes < 0
  )
    return null;
  return { name, url, bytes, sha256 };
}

export function extractPinnedArtifact(spec: ModelSpec): PinnedArtifact | null {
  return parsePinnedArtifact(spec.quirks?.download);
}

export function extractPinnedRuntimeArtifact(
  spec: ModelSpec,
  platformKey: string = `${process.platform}-${process.arch}`,
): PinnedRuntimeArtifact | null {
  const map = spec.quirks?.runtime_downloads;
  if (!isObj(map)) return null;
  const raw = map[platformKey];
  const base = parsePinnedArtifact(raw);
  if (!base || !isObj(raw)) return null;
  const archiveEntry = trimStr(raw.archive_entry);
  const archiveFormatRaw = trimStr(raw.archive_format);
  const archiveFormat: 'zip' | 'tar.gz' | undefined =
    archiveFormatRaw === 'tar.gz' || (!archiveFormatRaw && base.name.endsWith('.tar.gz'))
      ? 'tar.gz'
      : archiveFormatRaw === 'zip'
        ? 'zip'
        : undefined;
  const extractedName = trimStr(raw.extracted_name);
  const extractedSha256 = trimStr(raw.extracted_sha256);
  return {
    ...base,
    ...(archiveEntry ? { archiveEntry } : {}),
    ...(archiveFormat ? { archiveFormat } : {}),
    ...(extractedName ? { extractedName } : {}),
    ...(extractedSha256 ? { extractedSha256 } : {}),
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
    unrefTimer(timer);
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
    const msg = stallReason ?? errMsg(err);
    emit('failed', partial, msg);
    throw stallReason ? new Error(stallReason) : err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

const MAX_BUNDLE_SEARCH_DEPTH = 2; // number-ok: llama.cpp release tarballs nest binaries at depth 1 (e.g. llama-b11320/llama-server)

async function locateBundleFile(
  rootDir: string,
  targetName: string,
  depth = 0,
): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(rootDir);
  } catch {
    return null;
  }
  if (entries.includes(targetName)) {
    const candidate = join(rootDir, targetName);
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Fall through to subdirectories.
    }
  }
  if (depth >= MAX_BUNDLE_SEARCH_DEPTH) return null;
  for (const entry of entries) {
    const child = join(rootDir, entry);
    try {
      if (!(await stat(child)).isDirectory()) continue;
    } catch {
      continue;
    }
    const found = await locateBundleFile(child, targetName, depth + 1);
    if (found) return found;
  }
  return null;
}

function extractTarGzArchive(
  archivePath: string,
  targetDir: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Archive extraction cancelled'));
  return new Promise<void>((resolve, reject) => {
    const child = spawn('tar', ['-xzf', archivePath, '-C', targetDir], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4_000) stderr += chunk.toString('utf8'); // number-ok: cap diagnostic stderr snippet
    });
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = (): void => {
      child.kill('SIGKILL');
      finish(new Error('Archive extraction cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`Archive extraction timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    unrefTimer(timer);
    child.on('error', (err) => finish(err));
    child.on('close', (code, sig) => {
      if (code === 0) finish();
      else finish(new Error(stderr.trim() || `tar exited with ${code ?? sig ?? 'error'}`));
    });
  });
}

export async function downloadPinnedRuntimeArtifact(
  artifact: PinnedRuntimeArtifact,
  options: DownloadOptions,
): Promise<string> {
  if (artifact.archiveFormat === 'tar.gz') {
    const targetName = artifact.extractedName?.trim();
    if (!targetName) {
      throw new Error(`Pinned tar.gz runtime artifact ${artifact.name} is missing extracted_name`);
    }
    const runtimeRoot = resolve(options.destDir, 'runtime');
    const outDir = join(runtimeRoot, artifact.sha256.toLowerCase());
    const existing = await locateBundleFile(outDir, targetName);
    if (existing) return existing;
    const archivePath = await downloadPinnedArtifact(artifact, options);
    await mkdir(runtimeRoot, { recursive: true });
    const stageOwned = openOwnedDir({
      parent: runtimeRoot,
      name: 'tar-stage',
      owner: '@olympus/models',
    });
    const stageDir = stageOwned.makeLeaf('extract');
    let moved = false;
    try {
      await extractTarGzArchive(
        archivePath,
        stageDir,
        options.limits.MODEL_STREAM_STALL_MS,
        options.signal,
      );
      const stagedTarget = await locateBundleFile(stageDir, targetName);
      if (!stagedTarget) {
        throw new Error(`Archive ${artifact.name} does not contain ${targetName}`);
      }
      try {
        await rename(stageDir, outDir);
        moved = true;
      } catch (err) {
        const raced = await locateBundleFile(outDir, targetName);
        if (raced) return raced;
        throw err;
      }
      const finalTarget = await locateBundleFile(outDir, targetName);
      if (!finalTarget) {
        throw new Error(`Extracted ${artifact.name} is missing ${targetName}`);
      }
      return finalTarget;
    } finally {
      if (!moved) {
        try {
          stageOwned.removeLeafTree(stageDir);
        } catch {
          // Best-effort cleanup of failed or raced extraction leaf.
        }
      }
    }
  }
  if (!artifact.archiveEntry) return downloadPinnedArtifact(artifact, options);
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
    if ((await sha256File(outPath)) === expectedExtractedSha) return outPath;
    await unlink(outPath).catch(() => undefined);
  }
  const archivePath = await downloadPinnedArtifact(artifact, options);
  await mkdir(outDir, { recursive: true });
  const extracted = extractZipEntry(await readFile(archivePath), artifact.archiveEntry);
  if (!extracted)
    throw new Error(`Archive ${artifact.name} does not contain ${artifact.archiveEntry}`);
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
    readonly platformKey?: string;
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
  const fetchOne = async (run: () => Promise<string>): Promise<string> => {
    try {
      return await run();
    } catch {
      if (signal?.aborted) throw runnerCancel();
      throw runnerFail('did_not_start');
    }
  };
  const artifact = extractPinnedArtifact(spec);
  const modelPath =
    artifact && dlOpts
      ? await fetchOne(() => downloadPinnedArtifact(artifact, dlOpts))
      : (opts.modelPathResolver?.(spec) ?? null);
  const runtime = extractPinnedRuntimeArtifact(spec, opts.platformKey);
  const libraryPath = opts.libraryPathResolver
    ? opts.libraryPathResolver(spec)
    : runtime && dlOpts
      ? await fetchOne(() => downloadPinnedRuntimeArtifact(runtime, dlOpts))
      : modelPath && runtime?.extractedName && runtime.extractedSha256
        ? join(dirname(modelPath), runtime.extractedName)
        : null;
  const librarySha256 = runtime?.extractedSha256 ?? null;
  const cacheDir = opts.modelsDir ? join(opts.modelsDir, 'cache') : null;
  return { modelPath, libraryPath, librarySha256, cacheDir };
}
