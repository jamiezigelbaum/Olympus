/**
 * Deterministic Mulberry32 PRNG for reproducible seeded draws across runs and OSes.
 */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Returns a float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Returns an integer in [0, max). */
  int(max: number): number {
    if (max <= 0) return 0;
    return Math.floor(this.next() * max);
  }

  /** Deterministic Fisher-Yates shuffle returning a new array. */
  shuffle<T>(items: readonly T[]): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
    }
    return arr;
  }

  /** Samples up to k elements deterministically without replacement. */
  sample<T>(items: readonly T[], k: number): T[] {
    if (items.length <= k) return this.shuffle(items);
    const arr = [...items];
    const out: T[] = [];
    for (let i = 0; i < k; i++) {
      const j = i + this.int(arr.length - i);
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
      out.push(arr[i]!);
    }
    return out;
  }

  /** Standard normal via Box-Muller for synthetic unit vectors. */
  gaussian(): number {
    const u1 = Math.max(1e-12, this.next());
    const u2 = this.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
}
