/**
 * Zero-dependency deterministic binary, document, audio, and vector builders.
 * Uses hand-written PDF 1.4 bytes, uncompressed STORE ZIP bytes, baseline JPEG,
 * PCM WAV, and v1 float32/int8 vector blobs so equal seeds are byte-identical.
 */
import { createHash } from 'node:crypto';
import { encodeFloat32Vector, l2Normalize } from '../m0/lib/stats.ts';

export const V1_FORMAT = {
  vectorDim: 768,
  digestDim: 256,
  chunkChars: 4000,
  windowChars: 1200,
  defaultEmbedModel: 'v1-local-embed-768',
  anchorEpochMs: Date.parse('2026-12-08T12:00:00.000Z'),
} as const;

export const sha256Hex = (input: string | Uint8Array): string => createHash('sha256').update(input).digest('hex');
export const subjectKey = (p: string, a: string, c: string, id: string): string => sha256Hex(JSON.stringify([p, a, c, id]));
export const isoOffset = (min: number): string => new Date(V1_FORMAT.anchorEpochMs + min * 60_000).toISOString();

export function buildVectorPair(tag: string): { f32: Uint8Array; digest: Uint8Array } {
  let s = createHash('sha256').update(tag, 'utf8').digest().readUInt32LE(0);
  const raw = new Float32Array(V1_FORMAT.vectorDim);
  for (let i = 0; i < raw.length; i++) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    raw[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  }
  const vec = l2Normalize(raw);
  const dims = Math.min(V1_FORMAT.digestDim, vec.length);
  let normSq = 0;
  for (let i = 0; i < dims; i++) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq) || 1;
  let maxAbs = 0;
  const sub = new Float32Array(dims);
  for (let i = 0; i < dims; i++) {
    sub[i] = vec[i]! / norm;
    maxAbs = Math.max(maxAbs, Math.abs(sub[i]!));
  }
  const digest = new Uint8Array(4 + dims);
  new DataView(digest.buffer).setFloat32(0, maxAbs > 0 ? maxAbs / 127 : 1, true);
  for (let i = 0; i < dims; i++) {
    digest[4 + i] = (maxAbs > 0 ? Math.max(-127, Math.min(127, Math.round((sub[i]! / maxAbs) * 127))) : 0) & 0xff;
  }
  return { f32: encodeFloat32Vector(vec), digest };
}

function finalizePdf(objs: string[], enc: BufferEncoding = 'utf8'): Uint8Array {
  let body = '%PDF-1.4\n';
  const offsets = objs.map((o) => {
    const off = Buffer.byteLength(body, enc);
    body += o;
    return off;
  });
  const xrefOff = Buffer.byteLength(body, enc);
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  return Buffer.from(`${body}${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`, enc);
}

/** Hand-written multi-page PDF 1.4 with extractable Helvetica text per page. */
export function makeMultiPagePdf(pages: readonly (readonly string[])[]): Uint8Array {
  const esc = (s: string) => s.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, '\\$&');
  const objs = ['1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', '', '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'];
  const pageIds: number[] = [];
  for (const lines of pages) {
    const pid = objs.length + 1;
    pageIds.push(pid);
    const ops = lines.map((l, i) => `BT /F1 11 Tf 54 ${748 - i * 16} Td (${esc(l)}) Tj ET`).join('\n') + '\n';
    objs.push(`${pid} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pid + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`);
    objs.push(`${pid + 1} 0 obj\n<< /Length ${Buffer.byteLength(ops, 'utf8')} >>\nstream\n${ops}endstream\nendobj\n`);
  }
  objs[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>\nendobj\n`;
  return finalizePdf(objs, 'utf8');
}

/** Hand-written image-only PDF 1.4 (no text layer, represents a scanned page). */
export function makeScanPdf(): Uint8Array {
  return finalizePdf([
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Length 26 >>\nstream\nq 200 0 0 200 100 500 cm /Im0 Do Q\nendstream\nendobj\n',
    `5 0 obj\n<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 64 >>\nstream\n${Buffer.alloc(64, 0xd0).toString('latin1')}\nendstream\nendobj\n`,
  ], 'latin1');
}

const CRC = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** Deterministic uncompressed STORE ZIP (fixed DOS timestamp) for DOCX/XLSX/Pages/Keynote. */
export function makeZip(entries: Record<string, Uint8Array | string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let off = 0;
  const keys = Object.keys(entries).sort();
  for (const name of keys) {
    const raw = entries[name]!;
    const data = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw);
    const nb = Buffer.from(name, 'utf8');
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i++) crc = CRC[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
    crc = (crc ^ 0xffffffff) >>> 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    locals.push(lh, nb, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    centrals.push(ch, nb);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(keys.length, 8); eocd.writeUInt16LE(keys.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

export function makeJpeg(tag: string): Uint8Array {
  const base = Buffer.from('ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9', 'hex');
  const com = Buffer.from(tag, 'utf8');
  const hdr = Buffer.from([0xff, 0xfe, (com.length + 2) >> 8, (com.length + 2) & 0xff]);
  return Buffer.concat([base.subarray(0, 2), hdr, com, base.subarray(2)]);
}

export function makeWav(samples: number, toneHz: number): Uint8Array {
  const rate = 8000;
  const buf = Buffer.alloc(44 + samples);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate, 28); buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34);
  buf.write('data', 36); buf.writeUInt32LE(samples, 40);
  for (let i = 0; i < samples; i++) buf[44 + i] = Math.round(128 + 48 * Math.sin((2 * Math.PI * toneHz * i) / rate));
  return buf;
}

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function makeDocx(paras: readonly string[]): Uint8Array {
  const body = paras.map((p) => `<w:p><w:r><w:t>${xmlEsc(p)}</w:t></w:r></w:p>`).join('');
  return makeZip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  });
}

export function makeXlsx(rows: readonly (readonly (string | number)[])[]): Uint8Array {
  const rowXml = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => typeof v === 'number' ? `<c r="${String.fromCharCode(65 + ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${String.fromCharCode(65 + ci)}${ri + 1}" t="inlineStr"><is><t>${xmlEsc(v)}</t></is></c>`).join('')}</row>`).join('');
  return makeZip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`,
  });
}
