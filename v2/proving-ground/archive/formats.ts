/**
 * Zero-dependency deterministic binary, document, spoken-audio, and vector builders.
 * Uses hand-written PDF 1.4, STORE ZIP, baseline JPEG, TTS speech WAV, and v1 vector blobs.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFloat32Vector, l2Normalize } from '../m0/lib/stats.ts';
import fixtureConfig from './fixture-config.json' with { type: 'json' };

export const FIXTURE_CFG = fixtureConfig;
export const V1_FORMAT = { vectorDim: FIXTURE_CFG.vectorDim, digestDim: FIXTURE_CFG.digestDim, chunkChars: FIXTURE_CFG.chunkChars, windowChars: FIXTURE_CFG.windowChars, defaultEmbedModel: FIXTURE_CFG.embedModelId, anchorEpochMs: Date.parse(FIXTURE_CFG.anchorIso) } as const;
export const sha256Hex = (input: string | Uint8Array): string => createHash('sha256').update(input).digest('hex');
export const subjectKey = (p: string, a: string, c: string, id: string): string => sha256Hex(JSON.stringify([p, a, c, id]));
export const isoOffset = (min: number): string => new Date(V1_FORMAT.anchorEpochMs + min * 60_000).toISOString(); // number-ok: ms per minute

export function buildVectorPair(tag: string): { f32: Uint8Array; digest: Uint8Array } {
  let s = createHash('sha256').update(tag, 'utf8').digest().readUInt32LE(0); const raw = new Float32Array(V1_FORMAT.vectorDim);
  for (let i = 0; i < raw.length; i++) { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; raw[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1; } // number-ok: mulberry32 PRNG
  const vec = l2Normalize(raw); const dims = Math.min(V1_FORMAT.digestDim, vec.length);
  let normSq = 0; for (let i = 0; i < dims; i++) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq) || 1; let maxAbs = 0;
  const sub = Float32Array.from({ length: dims }, (_, i) => { const v = vec[i]! / norm; maxAbs = Math.max(maxAbs, Math.abs(v)); return v; });
  const digest = new Uint8Array(4 + dims); new DataView(digest.buffer).setFloat32(0, maxAbs > 0 ? maxAbs / 127 : 1, true); // number-ok: int8 scale header
  for (let i = 0; i < dims; i++) digest[4 + i] = (maxAbs > 0 ? Math.max(-127, Math.min(127, Math.round((sub[i]! / maxAbs) * 127))) : 0) & 0xff; // number-ok: int8 quantization
  return { f32: encodeFloat32Vector(vec), digest };
}
function finalizePdf(objs: string[], enc: BufferEncoding = 'utf8'): Uint8Array {
  let body = '%PDF-1.4\n'; const offs = objs.map((o) => { const off = Buffer.byteLength(body, enc); body += o; return off; });
  const xrefOff = Buffer.byteLength(body, enc); const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join(''); // number-ok: PDF xref pad
  return Buffer.from(`${body}${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`, enc);
}
export function makeMultiPagePdf(pages: readonly (readonly string[])[]): Uint8Array {
  const esc = (s: string) => s.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, '\\$&');
  const objs = ['1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', '', '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n']; const pids: number[] = [];
  for (const lines of pages) { const pid = objs.length + 1; pids.push(pid); const ops = lines.map((l, i) => `BT /F1 11 Tf 54 ${748 - i * 16} Td (${esc(l)}) Tj ET`).join('\n') + '\n'; objs.push(`${pid} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pid + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`, `${pid + 1} 0 obj\n<< /Length ${Buffer.byteLength(ops, 'utf8')} >>\nstream\n${ops}endstream\nendobj\n`); } // number-ok: PDF geometry
  objs[1] = `2 0 obj\n<< /Type /Pages /Kids [${pids.map((id) => `${id} 0 R`).join(' ')}] /Count ${pids.length} >>\nendobj\n`;
  return finalizePdf(objs, 'utf8');
}
export const makeScanPdf = (): Uint8Array => finalizePdf(['1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>\nendobj\n', '4 0 obj\n<< /Length 26 >>\nstream\nq 200 0 0 200 100 500 cm /Im0 Do Q\nendstream\nendobj\n', `5 0 obj\n<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 64 >>\nstream\n${Buffer.alloc(64, 0xd0).toString('latin1')}\nendstream\nendobj\n`], 'latin1'); // number-ok: 8x8 bitmap

const CRC = Uint32Array.from({ length: 256 }, (_, i) => { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; }); // number-ok: CRC32 table
export function makeZip(entries: Record<string, Uint8Array | string>): Uint8Array {
  const locals: Buffer[] = []; const centrals: Buffer[] = []; let off = 0; const keys = Object.keys(entries).sort();
  for (const name of keys) {
    const raw = entries[name]!; const data = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw); const nb = Buffer.from(name, 'utf8');
    let crc = 0xffffffff; for (let i = 0; i < data.length; i++) crc = CRC[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8); crc = (crc ^ 0xffffffff) >>> 0; // number-ok: CRC32
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26); // number-ok: ZIP local header
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42); // number-ok: ZIP central header
    locals.push(lh, nb, data); centrals.push(ch, nb); off += 30 + nb.length + data.length; // number-ok: ZIP local header size
  }
  const cd = Buffer.concat(centrals); const eocd = Buffer.alloc(22); // number-ok: ZIP EOCD
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(keys.length, 8); eocd.writeUInt16LE(keys.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16); // number-ok: ZIP EOCD fields
  return Buffer.concat([...locals, cd, eocd]);
}
export function makeJpeg(tag: string): Uint8Array {
  const base = Buffer.from('ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9', 'hex');
  const com = Buffer.from(tag, 'utf8');
  return Buffer.concat([base.subarray(0, 2), Buffer.from([0xff, 0xfe, (com.length + 2) >> 8, (com.length + 2) & 0xff]), com, base.subarray(2)]); // number-ok: JPEG COM marker
}

export interface SpeechAudio { bytes: Uint8Array; durationSec: number; engine: string; }
const speechCache = new Map<string, SpeechAudio>();
export function makeSpeechWav(text: string, lang: 'en' | 'pt' | 'es'): SpeechAudio {
  const key = `${lang}:${text}`; const hit = speechCache.get(key); if (hit) return hit;
  const dir = mkdtempSync(join(tmpdir(), 'olympus-tts-')); const out = join(dir, 'clip.wav');
  try {
    const cmds: Array<[string, string[], string]> = process.platform === 'darwin'
      ? [['/usr/bin/say', ['-v', FIXTURE_CFG.voices[lang], '-o', out, '--data-format=LEI16@16000', '--', text], 'say']]
      : [['espeak-ng', ['-v', lang, '-w', out, '--', text], 'espeak-ng'], ['espeak', ['-v', lang, '-w', out, '--', text], 'espeak']];
    for (const [bin, args, engine] of cmds) {
      if (spawnSync(bin, args, { stdio: 'ignore' }).status === 0 && existsSync(out)) {
        const bytes = new Uint8Array(readFileSync(out));
        const br = bytes.length >= 44 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(28, true) || 32000 : 32000; // number-ok: WAV header offsets
        const res = { bytes, durationSec: Math.max(1, Math.round((bytes.length - 44) / br)), engine }; speechCache.set(key, res); return res; // number-ok: WAV header size
      }
    }
    if (process.platform === 'darwin') throw new Error(`no_local_tts_engine_for_speech_wav:${lang}`);
    const durSec = Math.max(2, Math.ceil(text.split(/\s+/).length / 3)); const n = durSec * 16000; const buf = Buffer.alloc(44 + n * 2); // number-ok: 16kHz 16-bit WAV fallback
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40); // number-ok: WAV PCM header
    const res = { bytes: new Uint8Array(buf), durationSec: durSec, engine: 'pcm-fallback-no-tts' }; speechCache.set(key, res); return res;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const XML_HDR = '<?xml version="1.0" encoding="UTF-8"?>';
export const makeDocx = (paras: readonly string[]): Uint8Array => makeZip({ '[Content_Types].xml': `${XML_HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`, '_rels/.rels': `${XML_HDR}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`, 'word/document.xml': `${XML_HDR}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras.map((p) => `<w:p><w:r><w:t>${xmlEsc(p)}</w:t></w:r></w:p>`).join('')}</w:body></w:document>` });
export const makeXlsx = (rows: readonly (readonly (string | number)[])[]): Uint8Array => makeZip({ '[Content_Types].xml': `${XML_HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`, '_rels/.rels': `${XML_HDR}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`, 'xl/workbook.xml': `${XML_HDR}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets></workbook>`, 'xl/_rels/workbook.xml.rels': `${XML_HDR}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`, 'xl/worksheets/sheet1.xml': `${XML_HDR}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => typeof v === 'number' ? `<c r="${String.fromCharCode(65 + ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${String.fromCharCode(65 + ci)}${ri + 1}" t="inlineStr"><is><t>${xmlEsc(v)}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>` }); // number-ok: ASCII A col
