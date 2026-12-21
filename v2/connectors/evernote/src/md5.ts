// Compact RFC 1321 MD5 digest for verifying Evernote attachment hashes without node:* imports.

const SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
  20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
  10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]; // number-ok: RFC 1321 MD5 per-round shift amounts

const TABLE = Array.from(
  { length: 64 }, // number-ok: RFC 1321 64-step sine table
  (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x1_0000_0000) >>> 0, // number-ok: RFC 1321 2^32 scale
);

function rotl(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0; // number-ok: 32-bit left rotation
}

function toHexLE(word: number): string {
  let out = '';
  for (let i = 0; i < 4; i += 1) {
    out += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0'); // number-ok: 8-bit byte extraction
  }
  return out;
}

export function md5Hex(input: Uint8Array): string {
  const bitLen = input.length * 8; // number-ok: bits per byte
  const paddedLen = (((input.length + 8) >> 6) + 1) << 6; // number-ok: 64-byte MD5 block alignment
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[input.length] = 0x80; // number-ok: RFC 1321 padding sentinel
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true); // number-ok: low 32 bits of length
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x1_0000_0000) >>> 0, true); // number-ok: high 32 bits

  let a0 = 0x67452301; // number-ok: RFC 1321 initial state A
  let b0 = 0xefcdab89; // number-ok: RFC 1321 initial state B
  let c0 = 0x98badcfe; // number-ok: RFC 1321 initial state C
  let d0 = 0x10325476; // number-ok: RFC 1321 initial state D
  const m = new Uint32Array(16); // number-ok: 16 32-bit words per block

  for (let offset = 0; offset < paddedLen; offset += 64) {
    // number-ok: 64-byte block stride
    for (let j = 0; j < 16; j += 1) {
      // number-ok: 16 words per block
      m[j] = view.getUint32(offset + j * 4, true);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i += 1) {
      // number-ok: 64 rounds
      let f: number;
      let g: number;
      if (i < 16) {
        // number-ok: round 1 boundary
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        // number-ok: round 2 boundary
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15; // number-ok: RFC 1321 round 2 index
      } else if (i < 48) {
        // number-ok: round 3 boundary
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15; // number-ok: RFC 1321 round 3 index
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15; // number-ok: RFC 1321 round 4 index
      }
      const sum = (a + f + TABLE[i]! + m[g]!) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(sum, SHIFT[i]!)) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  return toHexLE(a0) + toHexLE(b0) + toHexLE(c0) + toHexLE(d0);
}
