// Checksummed artifact downloader: pinned URL, SHA-256, atomic rename, Range resume, progress events (Plan 11.1).

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS, type Limits, type ModelSpec } from '@olympus/memory-core';

export interface PinnedArtifact { readonly name: string; readonly url: string; readonly bytes: number; readonly sha256: string; }
export type DownloadStatus = 'downloading' | 'verifying' | 'verified' | 'failed';
export interface DownloadProgressEvent {
  readonly model_short_name: string; readonly artifact_name: string; readonly bytes_downloaded: number;
  readonly total_bytes: number; readonly status: DownloadStatus; readonly error?: string;
}
export interface DownloadOptions {
  readonly spec: ModelSpec; readonly destDir: string; readonly signal?: AbortSignal;
  readonly onProgress?: (event: DownloadProgressEvent) => void; readonly fetchImpl?: typeof fetch; readonly limits?: Limits;
}

export function extractPinnedArtifact(spec: ModelSpec): PinnedArtifact | null {
  const raw = spec.quirks?.download;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.name !== 'string' || !rec.name.trim() ||
    typeof rec.url !== 'string' || !rec.url.trim() ||
    typeof rec.bytes !== 'number' || !Number.isInteger(rec.bytes) || rec.bytes < 0 ||
    typeof rec.sha256 !== 'string' || !rec.sha256.trim()
  ) return null;
  return { name: rec.name.trim(), url: rec.url.trim(), bytes: rec.bytes, sha256: rec.sha256.trim() };
}

export function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  return new Promise<string>((resolve, reject) => {
    createReadStream(filePath).on('data', (c) => hash.update(c)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

async function fileSizeOrZero(filePath: string): Promise<number> {
  try { const info = await stat(filePath); return info.isFile() ? info.size : 0; }
  catch (err) { if ((err as { code?: unknown } | null)?.code === 'ENOENT') return 0; throw err; }
}

export async function downloadPinnedArtifact(artifact: PinnedArtifact, options: DownloadOptions): Promise<string> {
  const limits = options.limits ?? DEFAULT_LIMITS, fetchImpl = options.fetchImpl ?? fetch;
  const finalPath = join(options.destDir, artifact.name), partPath = `${finalPath}.part`, expectedSha = artifact.sha256.toLowerCase();
  const emit = (status: DownloadStatus, bytesDownloaded: number, error?: string): void => {
    options.onProgress?.({ model_short_name: options.spec.short_name, artifact_name: artifact.name, bytes_downloaded: bytesDownloaded, total_bytes: artifact.bytes, status, ...(error !== undefined ? { error } : {}) });
  };
  await mkdir(options.destDir, { recursive: true });
  const existingFinal = await fileSizeOrZero(finalPath);
  if (existingFinal > 0 && (artifact.bytes === 0 || existingFinal === artifact.bytes)) {
    emit('verifying', existingFinal);
    if ((await sha256File(finalPath)) === expectedSha) { emit('verified', existingFinal); return finalPath; }
  }
  let resumeOffset = await fileSizeOrZero(partPath);
  if (artifact.bytes > 0 && resumeOffset >= artifact.bytes) {
    if ((await sha256File(partPath)) === expectedSha) { await rename(partPath, finalPath); emit('verified', resumeOffset); return finalPath; }
    await unlink(partPath).catch(() => undefined);
    resumeOffset = 0;
  }
  if (options.signal?.aborted) throw new Error(`Download cancelled for ${artifact.name}`);

  const ac = new AbortController();
  let stallReason: string | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, waitingOn: string): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => { stallReason = `Download stalled waiting for ${waitingOn} (${artifact.name}) after ${ms}ms`; ac.abort(new Error(stallReason)); }, ms);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
  };
  const onAbort = (): void => ac.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    arm(limits.MODEL_CONNECT_TIMEOUT_MS, 'connect');
    const res = await fetchImpl(artifact.url, { headers: resumeOffset > 0 ? { Range: `bytes=${resumeOffset}-` } : {}, signal: ac.signal });
    if (res.status !== 200 && res.status !== 206) throw new Error(`Download failed for ${artifact.name}: HTTP ${res.status}`);
    const appending = res.status === 206 && resumeOffset > 0;
    let downloaded = appending ? resumeOffset : 0;
    emit('downloading', downloaded);
    const reader = res.body?.getReader();
    if (!reader) throw new Error(`Empty response body for ${artifact.name}`);
    const out = createWriteStream(partPath, { flags: appending ? 'a' : 'w' });
    try {
      while (true) {
        arm(limits.MODEL_STREAM_STALL_MS, 'download chunk');
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          await new Promise<void>((r, j) => out.write(value, (e) => (e ? j(e) : r())));
          downloaded += value.byteLength;
          emit('downloading', downloaded);
        }
      }
      await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
    } catch (err) { out.destroy(); throw err; }
    if (timer !== undefined) clearTimeout(timer);
    emit('verifying', downloaded);
    if (artifact.bytes > 0 && downloaded !== artifact.bytes) {
      await unlink(partPath).catch(() => undefined);
      throw new Error(`Size mismatch for ${artifact.name}: expected ${artifact.bytes} bytes, got ${downloaded}`);
    }
    const actualSha = await sha256File(partPath);
    if (actualSha !== expectedSha) {
      await unlink(partPath).catch(() => undefined);
      throw new Error(`SHA-256 mismatch for ${artifact.name}: expected ${expectedSha}, got ${actualSha}`);
    }
    await rename(partPath, finalPath);
    emit('verified', downloaded);
    return finalPath;
  } catch (err) {
    emit('failed', await fileSizeOrZero(partPath), stallReason ?? (err instanceof Error ? err.message : String(err)));
    throw stallReason ? new Error(stallReason) : err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}
