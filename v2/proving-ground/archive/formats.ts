/**
 * Zero-dependency deterministic binary, document, spoken-audio, and vector builders.
 * Uses hand-written PDF 1.4, STORE ZIP, baseline JPEG, TTS speech WAV, and v1 vector blobs.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fixtureConfig from './fixture-config.json' with { type: 'json' };
import { encodeFloat32Vector, l2Normalize } from './util.ts';

export const FIXTURE_CFG = fixtureConfig;
export const V1_FORMAT = {
  vectorDim: FIXTURE_CFG.vectorDim, digestDim: FIXTURE_CFG.digestDim,
  chunkChars: FIXTURE_CFG.chunkChars, windowChars: FIXTURE_CFG.windowChars,
  defaultEmbedModel: FIXTURE_CFG.embedModelId, anchorEpochMs: Date.parse(FIXTURE_CFG.anchorIso),
} as const;
export const sha256Hex = (input: string | Uint8Array): string =>
  createHash('sha256').update(input).digest('hex');
export const subjectKey = (p: string, a: string, c: string, id: string): string =>
  sha256Hex(JSON.stringify([p, a, c, id]));
export const isoOffset = (min: number): string =>
  new Date(V1_FORMAT.anchorEpochMs + min * 60_000).toISOString(); // number-ok: ms per min

export function buildVectorPair(tag: string): { f32: Uint8Array; digest: Uint8Array } {
  let s = createHash('sha256').update(tag, 'utf8').digest().readUInt32LE(0);
  const raw = new Float32Array(V1_FORMAT.vectorDim);
  for (let i = 0; i < raw.length; i++) {
    s = (s + 0x6d2b79f5) >>> 0; // number-ok: mulberry32
    let t = Math.imul(s ^ (s >>> 15), 1 | s); // number-ok: mulberry32
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; // number-ok: mulberry32
    raw[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1; // number-ok: mulberry32
  }
  const vec = l2Normalize(raw);
  const dims = Math.min(V1_FORMAT.digestDim, vec.length);
  let normSq = 0;
  for (let i = 0; i < dims; i++) {
    normSq += vec[i]! * vec[i]!;
  }
  const norm = Math.sqrt(normSq) || 1;
  let maxAbs = 0;
  const sub = Float32Array.from({ length: dims }, (_, i) => {
    const v = vec[i]! / norm;
    maxAbs = Math.max(maxAbs, Math.abs(v));
    return v;
  });
  const digest = new Uint8Array(4 + dims); // number-ok: float32 header
  new DataView(digest.buffer).setFloat32(0, maxAbs > 0 ? maxAbs / 127 : 1, true); // number-ok: i8
  for (let i = 0; i < dims; i++) {
    const scaled = maxAbs > 0 ? Math.round((sub[i]! / maxAbs) * 127) : 0; // number-ok: i8
    const q = Math.max(-127, Math.min(127, scaled)); // number-ok: i8 clamp
    digest[4 + i] = q & 0xff; // number-ok: header offset
  }
  return { f32: encodeFloat32Vector(vec), digest };
}

function finalizePdf(objs: string[], enc: BufferEncoding = 'utf8'): Uint8Array {
  let body = '%PDF-1.4\n';
  const offs = objs.map((o) => {
    const off = Buffer.byteLength(body, enc);
    body += o;
    return off;
  });
  const xrefOff = Buffer.byteLength(body, enc);
  const rows = offs
    .map((o) => `${String(o).padStart(10, '0')} 00000 n \n`) // number-ok: xref pad
    .join('');
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${rows}`;
  const tail =
    `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefOff}\n%%EOF\n`;
  return Buffer.from(`${body}${xref}${tail}`, enc);
}

export function makeMultiPagePdf(pages: readonly (readonly string[])[]): Uint8Array {
  const esc = (s: string) => s.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, '\\$&');
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', '',
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  const pids: number[] = [];
  for (const lines of pages) {
    const pid = objs.length + 1;
    pids.push(pid);
    const ops =
      lines
        .map((l, i) => `BT /F1 11 Tf 54 ${748 - i * 16} Td (${esc(l)}) Tj ET`) // number-ok: PDF
        .join('\n') + '\n';
    const opsLen = Buffer.byteLength(ops, 'utf8');
    objs.push(
      `${pid} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
        `/Contents ${pid + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`,
      `${pid + 1} 0 obj\n<< /Length ${opsLen} >>\nstream\n${ops}endstream\nendobj\n`,
    );
  }
  const kids = pids.map((id) => `${id} 0 R`).join(' ');
  objs[1] = `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pids.length} >>\nendobj\n`;
  return finalizePdf(objs, 'utf8');
}

export function makeScanPdf(): Uint8Array {
  const bmp = Buffer.alloc(64, 0xd0).toString('latin1'); // number-ok: 8x8 bitmap
  return finalizePdf([
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R ' +
      '/Resources << /XObject << /Im0 5 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Length 26 >>\nstream\nq 200 0 0 200 100 500 cm /Im0 Do Q\nendstream\nendobj\n',
    '5 0 obj\n<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray ' +
      `/BitsPerComponent 8 /Length 64 >>\nstream\n${bmp}\nendstream\nendobj\n`,
  ], 'latin1');
}

const CRC = Uint32Array.from({ length: 256 }, (_, i) => { // number-ok: CRC32
  let c = i;
  for (let k = 0; k < 8; k++) { // number-ok: CRC32 bits
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; // number-ok: CRC32 poly
  }
  return c >>> 0;
});

function zipHdr(central: boolean, crc: number, len: number, nLen: number, off: number) {
  const b = Buffer.alloc(central ? 46 : 30); // number-ok: ZIP header
  const d = central ? 2 : 0;
  b.writeUInt32LE(central ? 0x02014b50 : 0x04034b50, 0); // number-ok: ZIP sig
  b.writeUInt16LE(20, 4); // number-ok: ZIP ver
  if (central) {
    b.writeUInt16LE(20, 6); // number-ok: ZIP ver
  }
  b.writeUInt32LE(crc, 14 + d); // number-ok: ZIP field
  b.writeUInt32LE(len, 18 + d); // number-ok: ZIP field
  b.writeUInt32LE(len, 22 + d); // number-ok: ZIP field
  b.writeUInt16LE(nLen, 26 + d); // number-ok: ZIP field
  if (central) {
    b.writeUInt32LE(off, 42); // number-ok: ZIP field
  }
  return b;
}

export function makeZip(entries: Record<string, Uint8Array | string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let off = 0;
  const keys = Object.keys(entries).sort();
  for (const name of keys) {
    const raw = entries[name]!;
    const data = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw);
    const nb = Buffer.from(name, 'utf8');
    let crc = 0xffffffff; // number-ok: CRC32
    for (let i = 0; i < data.length; i++) {
      crc = CRC[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8); // number-ok: CRC32
    }
    crc = (crc ^ 0xffffffff) >>> 0; // number-ok: CRC32
    locals.push(zipHdr(false, crc, data.length, nb.length, off), nb, data);
    centrals.push(zipHdr(true, crc, data.length, nb.length, off), nb);
    off += 30 + nb.length + data.length; // number-ok: ZIP local hdr
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22); // number-ok: ZIP EOCD
  eocd.writeUInt32LE(0x06054b50, 0); // number-ok: EOCD sig
  eocd.writeUInt16LE(keys.length, 8); // number-ok: EOCD field
  eocd.writeUInt16LE(keys.length, 10); // number-ok: EOCD field
  eocd.writeUInt32LE(cd.length, 12); // number-ok: EOCD field
  eocd.writeUInt32LE(off, 16); // number-ok: EOCD field
  return Buffer.concat([...locals, cd, eocd]);
}

const MIN_JPEG =
  'ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c19' +
  '12130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b08' +
  '0001000101011100ffc40014000100000000000000000000000000000009ffc4001410010000000000000000000000' +
  '0000000000ffda0008010100003f00d2cf20ffd9';

export function makeJpeg(tag: string): Uint8Array {
  const base = Buffer.from(MIN_JPEG, 'hex');
  const com = Buffer.from(tag, 'utf8');
  const hdr = Buffer.from([
    0xff, 0xfe, (com.length + 2) >> 8, (com.length + 2) & 0xff, // number-ok: JPEG COM
  ]);
  return Buffer.concat([base.subarray(0, 2), hdr, com, base.subarray(2)]);
}

export interface SpeechAudio { bytes: Uint8Array; durationSec: number; engine: string; }
const speechCache = new Map<string, SpeechAudio>();

export function hasNonZeroPcm(wav: Uint8Array): boolean {
  for (let i = 44; i + 1 < wav.length; i += 2) { // number-ok: WAV hdr
    if (wav[i] !== 0 || wav[i + 1] !== 0) {
      return true;
    }
  }
  return false;
}

export function makeSpeechWav(
  text: string, lang: 'en' | 'pt' | 'es',
  cmdsOverride?: ReadonlyArray<readonly [string, readonly string[], string]>,
): SpeechAudio {
  const key = `${lang}:${text}`;
  if (!cmdsOverride && speechCache.has(key)) {
    return speechCache.get(key)!;
  }
  const dir = mkdtempSync(join(tmpdir(), 'olympus-tts-'));
  const out = join(dir, 'clip.wav');
  try {
    const sayArgs = [
      '-v', FIXTURE_CFG.voices[lang], '-o', out, '--data-format=LEI16@16000', '--', text,
    ];
    const cmds =
      cmdsOverride ??
      (process.platform === 'darwin'
        ? [['/usr/bin/say', sayArgs, 'say']]
        : [
            ['espeak-ng', ['-v', lang, '-w', out, '--', text], 'espeak-ng'],
            ['espeak', ['-v', lang, '-w', out, '--', text], 'espeak'],
          ]);
    for (const [bin, args, engine] of cmds) {
      if (spawnSync(bin, [...args], { stdio: 'ignore' }).status !== 0 || !existsSync(out)) {
        continue;
      }
      const bytes = new Uint8Array(readFileSync(out));
      if (!hasNonZeroPcm(bytes)) {
        continue;
      }
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const br = bytes.length >= 44 ? dv.getUint32(28, true) || 32000 : 32000; // number-ok: WAV
      const durationSec = Math.max(1, Math.round((bytes.length - 44) / br)); // number-ok: WAV
      const res = { bytes, durationSec, engine };
      if (!cmdsOverride) {
        speechCache.set(key, res);
      }
      return res;
    }
    throw new Error(
      `no_tts_binary_for_speech_wav:platform=${process.platform}` +
        `:lang=${lang}:install_espeak_ng_or_espeak`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const relXml = (rel: string, target: string) =>
  FIXTURE_CFG.ooxml.rels.replace('{{rel}}', rel).replace('{{target}}', target);
const ctXml = (overrides: string) => FIXTURE_CFG.ooxml.ct.replace('{{overrides}}', overrides);

export function makeDocx(paras: readonly string[]): Uint8Array {
  const body = paras.map((p) => `<w:p><w:r><w:t>${xmlEsc(p)}</w:t></w:r></w:p>`).join('');
  return makeZip({
    '[Content_Types].xml': ctXml(FIXTURE_CFG.ooxml.docxOverride),
    '_rels/.rels': relXml('officeDocument', 'word/document.xml'),
    'word/document.xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${body}</w:body></w:document>`,
  });
}

export function makeXlsx(rows: readonly (readonly (string | number)[])[]): Uint8Array {
  const sheetRows = rows.map((r, ri) => {
    const cells = r.map((v, ci) => {
      const ref = `${String.fromCharCode(65 + ci)}${ri + 1}`; // number-ok: ASCII A col
      return typeof v === 'number'
        ? `<c r="${ref}"><v>${v}</v></c>`
        : `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(v)}</t></is></c>`;
    }).join('');
    return `<row r="${ri + 1}">${cells}</row>`;
  }).join('');
  return makeZip({
    '[Content_Types].xml': ctXml(FIXTURE_CFG.ooxml.xlsxOverride),
    '_rels/.rels': relXml('officeDocument', 'xl/workbook.xml'),
    'xl/workbook.xml': FIXTURE_CFG.ooxml.workbook,
    'xl/_rels/workbook.xml.rels': relXml('worksheet', 'worksheets/sheet1.xml'),
    'xl/worksheets/sheet1.xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      `<sheetData>${sheetRows}</sheetData></worksheet>`,
  });
}
