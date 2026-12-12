// Pure deterministic stable ID hash for archive items (zero node:* imports per Rule 2).

export function hashId(prefix: string, seed: string): string {
  let h1 = 0x811c9dc5; // number-ok: FNV-1a 32-bit offset basis
  let h2 = 0x01000193; // number-ok: secondary seed for 64-bit collision resistance
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${prefix}:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}
