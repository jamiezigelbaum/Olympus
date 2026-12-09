// Minimal single-entry ZIP extractor for pinned Python wheels (.whl).

import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = Buffer.from('PK\x05\x06', 'latin1');
const CD_SIG = Buffer.from('PK\x01\x02', 'latin1');
const LOCAL_SIG = Buffer.from('PK\x03\x04', 'latin1');
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8; // number-ok: ZIP APPNOTE 4.4.5 deflate method ID
const U16 = Uint16Array.BYTES_PER_ELEMENT;
const U32 = Uint32Array.BYTES_PER_ELEMENT;

function need(buf: Buffer, pos: number, n: number): void {
  if (pos < 0 || n < 0 || pos + n > buf.byteLength) throw new Error('Truncated ZIP archive');
}

function expectSig(buf: Buffer, pos: number, sig: Buffer, label: string): number {
  need(buf, pos, sig.byteLength);
  if (!buf.subarray(pos, pos + sig.byteLength).equals(sig)) throw new Error(`Corrupt ZIP ${label}`);
  return pos + sig.byteLength;
}

function findCentralDirectory(buf: Buffer): { entries: number; cdOffset: number } {
  for (let end = buf.byteLength; end >= EOCD_SIG.byteLength; ) {
    const pos = buf.lastIndexOf(EOCD_SIG, end - 1);
    if (pos < 0) break;
    let p = pos + EOCD_SIG.byteLength + U16 + U16 + U16;
    if (p + U16 + U32 + U32 + U16 <= buf.byteLength) {
      const entries = buf.readUInt16LE(p);
      p += U16;
      const cdSize = buf.readUInt32LE(p);
      p += U32;
      const cdOffset = buf.readUInt32LE(p);
      p += U32;
      const commentLen = buf.readUInt16LE(p);
      p += U16;
      if (p + commentLen === buf.byteLength && cdOffset + cdSize <= pos) {
        return { entries, cdOffset };
      }
    }
    end = pos;
  }
  throw new Error('Invalid ZIP archive: end of central directory not found');
}

export function extractZipEntry(archive: Uint8Array, entryPath: string): Uint8Array | null {
  const buf = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const { entries, cdOffset } = findCentralDirectory(buf);
  let p = cdOffset;
  for (let i = 0; i < entries; i += 1) {
    p = expectSig(buf, p, CD_SIG, 'central directory header') + U16 + U16;
    need(buf, p, U16 + U16 + U16 + U16 + U32 + U32 + U32 + U16 + U16 + U16 + U16 + U16 + U32 + U32);
    const flags = buf.readUInt16LE(p);
    p += U16;
    const method = buf.readUInt16LE(p);
    p += U16 + U16 + U16 + U32;
    const compSize = buf.readUInt32LE(p);
    p += U32;
    const fullSize = buf.readUInt32LE(p);
    p += U32;
    const nameLen = buf.readUInt16LE(p);
    p += U16;
    const extraLen = buf.readUInt16LE(p);
    p += U16;
    const commentLen = buf.readUInt16LE(p);
    p += U16 + U16 + U16 + U32;
    const localOffset = buf.readUInt32LE(p);
    p += U32;
    need(buf, p, nameLen + extraLen + commentLen);
    const name = buf.subarray(p, p + nameLen).toString('utf8');
    p += nameLen + extraLen + commentLen;
    if (name !== entryPath) continue;
    if ((flags & 1) !== 0) throw new Error(`ZIP entry "${entryPath}" is encrypted`);

    let lp = expectSig(buf, localOffset, LOCAL_SIG, 'local file header');
    lp += U16 + U16 + U16 + U16 + U16 + U32 + U32 + U32;
    need(buf, lp, U16 + U16);
    const localSkip = buf.readUInt16LE(lp) + buf.readUInt16LE(lp + U16);
    lp += U16 + U16 + localSkip;
    need(buf, lp, compSize);
    const raw = buf.subarray(lp, lp + compSize);
    const out =
      method === ZIP_METHOD_STORED
        ? new Uint8Array(raw)
        : method === ZIP_METHOD_DEFLATE
          ? new Uint8Array(inflateRawSync(raw, { maxOutputLength: Math.max(1, fullSize) }))
          : null;
    if (!out) throw new Error(`Unsupported ZIP method ${method} for "${entryPath}"`);
    if (out.byteLength !== fullSize) {
      throw new Error(`ZIP "${entryPath}" size mismatch (${out.byteLength} != ${fullSize})`);
    }
    return out;
  }
  return null;
}
