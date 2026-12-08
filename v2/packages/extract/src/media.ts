// Binary media sanitizers and validators for the P9 pre-screen media boundary (Plan P9).
// Refuses PDFs with text layers, strips image metadata to pixels only, validates prepared WAV.

import { crc32, inflateRawSync, inflateSync } from 'node:zlib';
import { ExtractBoundaryError } from './boundary.ts';

const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_WORD = 4; // number-ok: PNG 32-bit length/type/CRC word size
const PNG_CHUNK_OVERHEAD = 12; // number-ok: PNG chunk length + type + CRC bytes
const PNG_IHDR_LEN = 13; // number-ok: PNG IHDR payload length
const PNG_BITS_PER_BYTE = 8; // number-ok: bits per byte in PNG scanline calculation
const PNG_BIT_DEPTHS = new Set([1, 2, 4, 8, 16]); // number-ok: PNG allowed bit depths
const PNG_INDEXED_TYPE = 3; // number-ok: PNG indexed color type requiring PLTE
const PNG_IHDR_FILTER_OFF = 11; // number-ok: PNG IHDR filter method byte offset
const PNG_IHDR_INTERLACE_OFF = 12; // number-ok: PNG IHDR interlace byte offset
const PNG_PIXEL_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

function pngChannelsForColorType(colorType: number): number | null {
  if (colorType === 0 || colorType === PNG_INDEXED_TYPE) {
    return 1;
  }
  if (colorType === 2) {
    return 3; // number-ok: PNG RGB color type has 3 channels
  }
  if (colorType === 4) { // number-ok: PNG gray+alpha color type
    return 2;
  }
  if (colorType === 6) { // number-ok: PNG RGBA color type
    return 4; // number-ok: PNG RGBA has 4 channels
  }
  return null;
}

function bytesStartWith(buf: Uint8Array, prefix: Uint8Array): boolean {
  if (buf.byteLength < prefix.byteLength) {
    return false;
  }
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (buf[i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

/** Strips ancillary PNG chunks (EXIF, GPS, XMP, tEXt, iTXt, zTXt, etc.) and verifies IDAT. */
export function stripPngMetadata(bytes: Uint8Array, maxInflatedBytes: number): Uint8Array | null {
  if (!bytesStartWith(bytes, PNG_SIG)) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kept: Buffer[] = [PNG_SIG];
  const idatParts: Uint8Array[] = [];
  let offset = PNG_SIG.byteLength;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawIhdr = false;
  let sawPlte = false;
  let sawIend = false;

  while (offset + PNG_CHUNK_OVERHEAD <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const typeStart = offset + PNG_WORD;
    const dataStart = typeStart + PNG_WORD;
    const crcStart = dataStart + length;
    const nextOffset = crcStart + PNG_WORD;
    if (nextOffset > bytes.byteLength) {
      return null;
    }
    const type = Buffer.from(
      bytes.buffer,
      bytes.byteOffset + typeStart,
      PNG_WORD,
    ).toString('ascii');
    const data = bytes.subarray(dataStart, crcStart);
    const expectedCrc = view.getUint32(crcStart, false);
    const payload = bytes.subarray(typeStart, crcStart);
    if ((crc32(payload) >>> 0) !== expectedCrc) {
      return null;
    }
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== PNG_IHDR_LEN) {
        return null;
      }
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + PNG_WORD, false);
      bitDepth = bytes[dataStart + PNG_WORD * 2]!;
      colorType = bytes[dataStart + PNG_WORD * 2 + 1]!;
      const compression = bytes[dataStart + PNG_WORD * 2 + 2]!;
      const filter = bytes[dataStart + PNG_IHDR_FILTER_OFF]!;
      interlace = bytes[dataStart + PNG_IHDR_INTERLACE_OFF]!;
      if (
        width < 1 ||
        height < 1 ||
        !PNG_BIT_DEPTHS.has(bitDepth) ||
        pngChannelsForColorType(colorType) === null ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return null;
      }
      sawIhdr = true;
    }
    if (type === 'PLTE') {
      sawPlte = true;
    }
    if (type === 'IDAT') {
      idatParts.push(data);
    }
    if (PNG_PIXEL_CHUNKS.has(type)) {
      kept.push(Buffer.from(bytes.subarray(offset, nextOffset)));
    }
    offset = nextOffset;
    if (type === 'IEND') {
      if (length !== 0) {
        return null;
      }
      sawIend = true;
      break;
    }
  }

  const channels = pngChannelsForColorType(colorType);
  if (!sawIhdr || !sawIend || idatParts.length === 0 || channels === null) {
    return null;
  }
  if (colorType === PNG_INDEXED_TYPE && !sawPlte) {
    return null;
  }
  try {
    const inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength: maxInflatedBytes });
    if (interlace === 0) {
      const rowBytes = 1 + Math.ceil((width * channels * bitDepth) / PNG_BITS_PER_BYTE);
      if (inflated.byteLength !== height * rowBytes) {
        return null;
      }
    } else if (inflated.byteLength === 0) {
      return null;
    }
  } catch {
    return null;
  }
  return new Uint8Array(Buffer.concat(kept));
}

const JPEG_PREFIX = 0xff; // number-ok: JPEG marker prefix byte
const JPEG_SOI = 0xd8; // number-ok: JPEG Start Of Image marker
const JPEG_EOI = 0xd9; // number-ok: JPEG End Of Image marker
const JPEG_SOS = 0xda; // number-ok: JPEG Start Of Scan marker
const JPEG_DHT = 0xc4; // number-ok: JPEG Huffman Table marker
const JPEG_APP0 = 0xe0; // number-ok: JPEG APP0 metadata marker start
const JPEG_APP15 = 0xef; // number-ok: JPEG APP15 metadata marker end
const JPEG_COM = 0xfe; // number-ok: JPEG Comment marker
const JPEG_RST0 = 0xd0; // number-ok: JPEG restart marker start
const JPEG_RST7 = 0xd7; // number-ok: JPEG restart marker end
const JPEG_SOF_MIN = 0xc0; // number-ok: JPEG SOF marker range start
const JPEG_SOF_MAX = 0xcf; // number-ok: JPEG SOF marker range end
const JPEG_JPG = 0xc8; // number-ok: JPEG reserved marker excluded from SOF
const JPEG_DAC = 0xcc; // number-ok: JPEG arithmetic coding marker excluded from SOF
const JPEG_MIN_BYTES = 4; // number-ok: JPEG SOI + EOI minimum byte length
const BYTE_SHIFT = 8; // number-ok: big-endian 16-bit high-byte shift

function isSofMarker(code: number): boolean {
  return (
    code >= JPEG_SOF_MIN &&
    code <= JPEG_SOF_MAX &&
    code !== JPEG_DHT &&
    code !== JPEG_JPG &&
    code !== JPEG_DAC
  );
}

/** Strips all JPEG APPn (EXIF/GPS/XMP/ICC/IPTC) and COM comment segments, keeping pixels only. */
export function stripJpegMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < JPEG_MIN_BYTES || bytes[0] !== JPEG_PREFIX || bytes[1] !== JPEG_SOI) {
    return null;
  }
  const out: Uint8Array[] = [bytes.subarray(0, 2)];
  let pos = 2;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;

  while (pos < bytes.byteLength) {
    if (bytes[pos] !== JPEG_PREFIX) {
      return null;
    }
    while (pos < bytes.byteLength && bytes[pos] === JPEG_PREFIX) {
      pos += 1;
    }
    if (pos >= bytes.byteLength) {
      return null;
    }
    const marker = bytes[pos]!;
    pos += 1;
    if (marker === JPEG_EOI) {
      out.push(new Uint8Array([JPEG_PREFIX, JPEG_EOI]));
      sawEoi = true;
      break;
    }
    if (marker >= JPEG_RST0 && marker <= JPEG_RST7) {
      out.push(new Uint8Array([JPEG_PREFIX, marker]));
      continue;
    }
    if (pos + 2 > bytes.byteLength) {
      return null;
    }
    const segLen = (bytes[pos]! << BYTE_SHIFT) | bytes[pos + 1]!;
    if (segLen < 2 || pos + segLen > bytes.byteLength) {
      return null;
    }
    const segStart = pos - 2;
    const segEnd = pos + segLen;
    const isMetadata = (marker >= JPEG_APP0 && marker <= JPEG_APP15) || marker === JPEG_COM;
    if (isSofMarker(marker)) {
      sawSof = true;
    }
    if (marker === JPEG_SOS) {
      sawSos = true;
      let scanPos = segEnd;
      while (scanPos < bytes.byteLength) {
        if (bytes[scanPos] !== JPEG_PREFIX) {
          scanPos += 1;
          continue;
        }
        const next = bytes[scanPos + 1];
        if (next === undefined) {
          return null;
        }
        if (next === 0 || (next >= JPEG_RST0 && next <= JPEG_RST7)) {
          scanPos += 2;
          continue;
        }
        if (next === JPEG_PREFIX) {
          scanPos += 1;
          continue;
        }
        break;
      }
      out.push(bytes.subarray(segStart, scanPos));
      pos = scanPos;
      continue;
    }
    if (!isMetadata) {
      out.push(bytes.subarray(segStart, segEnd));
    }
    pos = segEnd;
  }

  if (!sawSof || !sawSos || !sawEoi) {
    return null;
  }
  return new Uint8Array(Buffer.concat(out));
}

const PDF_SIG = Buffer.from('%PDF-');
const ASCII_SPACE = 0x20; // number-ok: ASCII space byte
const ASCII_TAB = 0x09; // number-ok: ASCII tab byte
const ASCII_LF = 0x0a; // number-ok: ASCII LF byte
const ASCII_CR = 0x0d; // number-ok: ASCII CR byte
const PDF_TEXT_OP_RE =
  /\bBT\b[\s\S]*?(?:\([^)]+\)|<[0-9a-fA-F]{2,}>)\s*(?:Tj|TJ|'|"|\])[\s\S]*?\bET\b/;

export function isPdfBytes(bytes: Uint8Array): boolean {
  let i = 0;
  while (
    i < bytes.byteLength &&
    (bytes[i] === ASCII_SPACE ||
      bytes[i] === ASCII_TAB ||
      bytes[i] === ASCII_LF ||
      bytes[i] === ASCII_CR)
  ) {
    i += 1;
  }
  return bytesStartWith(bytes.subarray(i), PDF_SIG);
}

function inflatePdfStream(raw: Uint8Array, maxBytes: number): Buffer | null {
  try {
    return inflateSync(raw, { maxOutputLength: maxBytes });
  } catch {
    try {
      return inflateRawSync(raw, { maxOutputLength: maxBytes });
    } catch {
      return null;
    }
  }
}

/**
 * Inspects PDF streams (raw and FlateDecode) for selectable text operators.
 * Fails closed (returns true) on encrypted PDFs or undecodable non-image streams.
 */
export function pdfHasTextLayer(bytes: Uint8Array, maxInflatedBytes: number): boolean {
  const latin1 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  if (/\/Encrypt\b/.test(latin1) || PDF_TEXT_OP_RE.test(latin1)) {
    return true;
  }
  const streamRe = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = streamRe.exec(latin1)) !== null) {
    const dict = match[1] ?? '';
    const dataStart = match.index + match[0].length;
    const endIdx = latin1.indexOf('endstream', dataStart);
    if (endIdx < 0) {
      return true;
    }
    if (/\/Subtype\s*\/Image\b/.test(dict)) {
      streamRe.lastIndex = endIdx;
      continue;
    }
    if (/\/Filter\b/.test(dict)) {
      if (!/\/FlateDecode\b/.test(dict)) {
        return true;
      }
      const inflated = inflatePdfStream(bytes.subarray(dataStart, endIdx), maxInflatedBytes);
      if (!inflated || PDF_TEXT_OP_RE.test(inflated.toString('latin1'))) {
        return true;
      }
    } else if (PDF_TEXT_OP_RE.test(latin1.slice(dataStart, endIdx))) {
      return true;
    }
    streamRe.lastIndex = endIdx;
  }
  return false;
}

export interface SanitizedImage {
  readonly bytes: Uint8Array;
  readonly mimeType: 'image/png' | 'image/jpeg';
}

/** Validates image pixels, refuses any PDF text layer or raw PDF, and strips all image metadata. */
export function sanitizeImageForSee(bytes: Uint8Array, maxBytes: number): SanitizedImage {
  if (isPdfBytes(bytes)) {
    if (pdfHasTextLayer(bytes, maxBytes)) {
      throw new ExtractBoundaryError('text_layer_present');
    }
    throw new ExtractBoundaryError('invalid_media');
  }
  const cleanPng = stripPngMetadata(bytes, maxBytes);
  if (cleanPng) {
    return { bytes: cleanPng, mimeType: 'image/png' };
  }
  const cleanJpeg = stripJpegMetadata(bytes);
  if (cleanJpeg) {
    return { bytes: cleanJpeg, mimeType: 'image/jpeg' };
  }
  throw new ExtractBoundaryError('invalid_media');
}

const WAV_HEADER_LEN = 44; // number-ok: canonical RIFF/WAVE header length
const WAV_FMT_SIZE = 16; // number-ok: PCM fmt chunk payload size
const WAV_SAMPLE_RATE = 16000; // number-ok: required 16 kHz sample rate for transcribe
const WAV_BYTE_RATE = 32000; // number-ok: 16 kHz * 1 ch * 16-bit byte rate
const WAV_BITS_PER_SAMPLE = 16; // number-ok: pcm_s16le bit depth
const WAV_FOURCC_LEN = 4; // number-ok: RIFF fourCC tag byte length

/**
 * Verifies exact prepared-audio format handed to transcribe:
 * canonical 44-byte RIFF/WAVE header, 16 kHz mono 16-bit signed little-endian PCM, zero metadata.
 */
export function isCanonicalPreparedWav(bytes: Uint8Array): boolean {
  if (bytes.byteLength <= WAV_HEADER_LEN) {
    return false;
  }
  const tag = (off: number): string =>
    Buffer.from(bytes.buffer, bytes.byteOffset + off, WAV_FOURCC_LEN).toString('ascii');
  if (
    tag(0) !== 'RIFF' ||
    tag(8) !== 'WAVE' || // number-ok: RIFF WAVE offset
    tag(12) !== 'fmt ' || // number-ok: RIFF fmt offset
    tag(36) !== 'data' // number-ok: RIFF data offset
  ) {
    return false;
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dataSize = v.getUint32(40, true); // number-ok: RIFF data size offset
  return (
    v.getUint32(16, true) === WAV_FMT_SIZE && // number-ok: fmt size offset
    v.getUint16(20, true) === 1 && // number-ok: audioFormat offset
    v.getUint16(22, true) === 1 && // number-ok: channels offset
    v.getUint32(24, true) === WAV_SAMPLE_RATE && // number-ok: sampleRate offset
    v.getUint32(28, true) === WAV_BYTE_RATE && // number-ok: byteRate offset
    v.getUint16(32, true) === 2 && // number-ok: blockAlign offset
    v.getUint16(34, true) === WAV_BITS_PER_SAMPLE && // number-ok: bitsPerSample offset
    dataSize > 0 &&
    dataSize % 2 === 0 &&
    WAV_HEADER_LEN + dataSize === bytes.byteLength
  );
}
