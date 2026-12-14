// Pure deterministic binary/document/media fixture generators for the ingestion format torture suite.
// Zero external downloads, zero env reads, zero store imports, zero private data.

import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import {
  makeDocx,
  makeJpeg,
  makeMultiPagePdf,
  makeScanPdf,
  makeXlsx,
  makeZip,
} from '../archive/formats.ts';

export { makeDocx, makeJpeg, makeMultiPagePdf, makeScanPdf, makeXlsx, makeZip };

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  // number-ok: IEEE 802.3 CRC32 table
  let c = i;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; // number-ok: CRC32 poly
  return c >>> 0;
});

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff; // number-ok: CRC32 init
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8); // number-ok: CRC32 byte step
  }
  return (c ^ 0xffffffff) >>> 0; // number-ok: CRC32 finalize
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4); // number-ok: PNG chunk length field
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const body = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4); // number-ok: PNG chunk CRC32 field
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

/** Builds a valid 8x8 RGBA PNG with proper IHDR/IDAT/IEND chunks. */
export function makeValidPng(width = 8, height = 8): Uint8Array {
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = Buffer.alloc(13); // number-ok: PNG IHDR length
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // number-ok: 8-bit depth
  ihdr[9] = 6; // number-ok: RGBA color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const base = y * rowBytes;
    raw[base] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const off = base + 1 + x * 4;
      raw[off] = (x * 31) & 0xff;
      raw[off + 1] = (y * 31) & 0xff;
      raw[off + 2] = 180; // number-ok: deterministic test pixel
      raw[off + 3] = 255; // number-ok: opaque alpha
    }
  }
  const idat = deflateSync(raw);
  return new Uint8Array(
    Buffer.concat([
      sig,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', idat),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

/** Builds a valid minimal 2x2 24-bit BMP image. */
export function makeValidBmp(): Uint8Array {
  const pixelOffset = 54; // number-ok: 14-byte file header + 40-byte DIB header
  const rowStride = 8; // 2 pixels * 3 bytes = 6, padded to 4-byte boundary = 8
  const pixelBytes = rowStride * 2;
  const buf = Buffer.alloc(pixelOffset + pixelBytes);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(pixelOffset, 10);
  buf.writeUInt32LE(40, 14); // number-ok: BITMAPINFOHEADER size
  buf.writeInt32LE(2, 18); // width
  buf.writeInt32LE(2, 22); // height
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // number-ok: 24-bit BGR
  buf.writeUInt32LE(pixelBytes, 34);
  buf.fill(0x7f, pixelOffset);
  return new Uint8Array(buf);
}

/** Builds a valid minimal 1x1 GIF89a image. */
export function makeValidGif(): Uint8Array {
  return new Uint8Array(
    Buffer.from('47494638396101000100800000ffffff0000002c00000000010001000002024401003b', 'hex'),
  );
}

/** Builds a deterministic 16 kHz mono 16-bit PCM WAV with audible sine tone and optional mid-clip silence. */
export function makeValidWav(
  durationSec = 1,
  opts: { readonly silenceMid?: boolean; readonly freqHz?: number } = {},
): Uint8Array {
  const sampleRate = 16_000; // number-ok: 16 kHz canonical transcribe sample rate
  const numSamples = Math.max(160, Math.round(durationSec * sampleRate)); // number-ok: >=10ms audio
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes); // number-ok: 44-byte RIFF PCM WAV header
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4); // number-ok: RIFF chunk size
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16); // number-ok: PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // number-ok: 16-bit samples
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  const freq = opts.freqHz ?? 440; // number-ok: A4 sine test tone
  const silStart = opts.silenceMid ? Math.floor(numSamples * 0.4) : -1;
  const silEnd = opts.silenceMid ? Math.floor(numSamples * 0.65) : -1;
  for (let i = 0; i < numSamples; i += 1) {
    const sample =
      i >= silStart && i < silEnd
        ? 0
        : Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 12_000); // number-ok: 16-bit PCM amplitude
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return new Uint8Array(buf);
}

/** Builds a valid OOXML `.pptx` with slide text and optional speaker notes. */
export function makePptx(
  slides: readonly { readonly body: string; readonly notes?: string }[],
): Uint8Array {
  const entries: Record<string, string> = {
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '</Types>',
  };
  for (let i = 0; i < slides.length; i += 1) {
    const s = slides[i]!;
    const idx = i + 1;
    entries[`ppt/slides/slide${idx}.xml`] =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${xmlEsc(s.body)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    if (s.notes) {
      entries[`ppt/notesSlides/notesSlide${idx}.xml`] =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
        `<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${xmlEsc(s.notes)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
    }
  }
  return makeZip(entries);
}

/** Builds a valid OOXML `.xlsx` using `xl/sharedStrings.xml`. */
export function makeXlsxSharedStrings(strings: readonly string[]): Uint8Array {
  const sis = strings.map((s) => `<si><t>${xmlEsc(s)}</t></si>`).join('');
  return makeZip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '</Types>',
    'xl/sharedStrings.xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sis}</sst>`,
    'xl/worksheets/sheet1.xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
  });
}

export function makeCorruptBytes(label: string): Uint8Array {
  return new Uint8Array(Buffer.from(`NOT_A_VALID_FORMAT:${label}\x00\xff\xfe`, 'utf8'));
}

export function makeFakeMp4(): Uint8Array {
  const b = Buffer.alloc(32); // number-ok: minimal ISO BMFF ftyp box
  b.writeUInt32BE(32, 0);
  b.write('ftypisom', 4, 'ascii');
  b.write('isommp42', 16, 'ascii');
  return new Uint8Array(b);
}

export function makeSvgImage(): Uint8Array {
  return new Uint8Array(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
      'utf8',
    ),
  );
}

export function makeHeifStub(): Uint8Array {
  const b = Buffer.alloc(24); // number-ok: minimal HEIF ftyp header
  b.writeUInt32BE(24, 0);
  b.write('ftypheic', 4, 'ascii');
  b.write('mif1heic', 16, 'ascii');
  return new Uint8Array(b);
}

/** Transcodes a synthetic WAV file into real OGG/Opus, MP3, or M4A via ffmpeg for audio torture tests. */
export function transcodeAudioWithFfmpeg(
  ffmpegPath: string,
  wavPath: string,
  outPath: string,
  format: 'ogg' | 'mp3' | 'm4a',
): boolean {
  const codecArgs =
    format === 'ogg'
      ? ['-c:a', 'libopus', '-f', 'ogg']
      : format === 'mp3'
        ? ['-c:a', 'libmp3lame', '-f', 'mp3']
        : ['-c:a', 'aac', '-f', 'ipod'];
  const res = spawnSync(
    ffmpegPath,
    ['-nostdin', '-v', 'error', '-y', '-i', wavPath, ...codecArgs, outPath],
    {
      stdio: 'pipe',
    },
  );
  return !res.error && res.status === 0;
}
