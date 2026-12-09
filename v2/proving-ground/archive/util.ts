/**
 * Seeded Mulberry32 PRNG, float32 vector helpers, and fresh output directory helper
 * for the proving ground.
 * Standalone replacement so archive/ never imports from v2/proving-ground/m0/.
 */
import { mkdirSync } from 'node:fs';

export function createFreshOutputDir(dirPath: string, errorPrefix = 'output_dir'): string {
  try {
    mkdirSync(dirPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error(`${errorPrefix}_exists:${dirPath}`);
    if (code === 'ENOENT') throw new Error(`${errorPrefix}_parent_missing:${dirPath}`);
    throw err;
  }
  return dirPath;
}

export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0; // number-ok: Mulberry32 constant
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state); // number-ok: PRNG bitmix
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; // number-ok: PRNG bitmix
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; // number-ok: uint32 range
  }

  int(max: number): number {
    if (max <= 0) {
      return 0;
    }
    return Math.floor(this.next() * max);
  }
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i]! * vec[i]!;
  }
  const norm = Math.sqrt(normSq);
  const out = new Float32Array(vec.length);
  if (norm === 0) {
    return out;
  }
  const inv = 1 / norm;
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i]! * inv;
  }
  return out;
}

export function encodeFloat32Vector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}
