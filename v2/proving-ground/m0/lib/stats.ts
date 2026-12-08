/**
 * Cross-platform timing, percentile, cosine, and RSS measurement helpers.
 */
import { readFileSync } from 'node:fs';

export function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

export function round(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round(sorted[idx]!, 4);
}

export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return round(sum / values.length, 6);
}

export function minVal(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let m = values[0]!;
  for (let i = 1; i < values.length; i++) if (values[i]! < m) m = values[i]!;
  return round(m, 6);
}

export function maxVal(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let m = values[0]!;
  for (let i = 1; i < values.length; i++) if (values[i]! > m) m = values[i]!;
  return round(m, 6);
}

export function currentRssMb(): number {
  if (process.platform === 'linux') {
    try {
      const status = readFileSync('/proc/self/status', 'utf8');
      const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      if (m) return round(Number(m[1]) / 1024, 2);
    } catch {
      // fall through
    }
  }
  return round(process.memoryUsage().rss / (1024 * 1024), 2);
}

export function peakRssMb(): number {
  if (process.platform === 'linux') {
    try {
      const status = readFileSync('/proc/self/status', 'utf8');
      const m = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
      if (m) return round(Number(m[1]) / 1024, 2);
    } catch {
      // fall through
    }
  }
  // Both Node (libuv) and Bun report process.resourceUsage().maxRSS in KiB on macOS & Linux.
  const ruMb = process.resourceUsage().maxRSS / 1024;
  return round(Math.max(currentRssMb(), ruMb), 2);
}

export function decodeFloat32Vector(blob: Uint8Array): Float32Array {
  const len = Math.floor(blob.byteLength / 4);
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, len);
  }
  const copy = new Uint8Array(len * 4);
  copy.set(blob.subarray(0, len * 4));
  return new Float32Array(copy.buffer);
}

export function encodeFloat32Vector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq);
  const out = new Float32Array(vec.length);
  if (norm === 0) return out;
  const inv = 1 / norm;
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! * inv;
  return out;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

export function wordSet(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  return new Set(tokens);
}

/** Symmetric Jaccard shared-word rate between two texts (0..1). */
export function sharedWordRate(a: string, b: string): number {
  const sa = wordSet(a);
  const sb = wordSet(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 1 : inter / union;
}
