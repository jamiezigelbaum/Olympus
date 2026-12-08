// Pure RIFF/WAVE linear PCM header parsing, canonical 44-byte WAV assembly,
// ffmpeg silencedetect parsing, and overlap-aware silence chunk planning.

export const WAV_RIFF_HDR = 12; // number-ok: RIFF/WAVE outer header length
export const WAV_CHUNK_HDR = 8; // number-ok: RIFF chunk header length
export const WAV_FOURCC = 4; // number-ok: RIFF fourCC tag length
const WAV_FMT_MIN = 16; // number-ok: RIFF PCM fmt chunk size
const WAV_HEADER_BYTES = 44; // number-ok: canonical PCM WAV header size
const WAV_RIFF_BASE = 36; // number-ok: canonical RIFF size minus data length

export interface WavInfo {
  readonly audioFormat: number;
  readonly channels: number;
  readonly sampleRate: number;
  readonly bitsPerSample: number;
  readonly blockAlign: number;
  readonly byteRate: number;
  readonly dataOffset: number;
  readonly dataSize: number;
  readonly declaredDataSize: number;
  readonly truncated: boolean;
  readonly durationSeconds: number;
}

export interface SilenceInterval {
  readonly startSec: number;
  readonly endSec: number;
}

export interface AudioChunkPlan {
  readonly index: number;
  readonly startByte: number;
  readonly endByte: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly cutAtSilence: boolean;
}

export function ascii4(buf: Uint8Array, off: number): string {
  return Buffer.from(buf.buffer, buf.byteOffset + off, WAV_FOURCC).toString('ascii');
}

/** Parses a RIFF/WAVE linear PCM header and reports whether data is shorter than declared. */
export function parseWavHeader(buf: Uint8Array): WavInfo | null {
  if (
    buf.byteLength < WAV_RIFF_HDR ||
    ascii4(buf, 0) !== 'RIFF' ||
    ascii4(buf, WAV_CHUNK_HDR) !== 'WAVE'
  ) {
    return null;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let hasFmt = false;
  let dataOffset = -1;
  let dataSize = 0;
  let declaredDataSize = 0;

  for (let pos = WAV_RIFF_HDR; pos + WAV_CHUNK_HDR <= buf.byteLength; ) {
    const tag = ascii4(buf, pos);
    const size = view.getUint32(pos + WAV_FOURCC, true);
    const body = pos + WAV_CHUNK_HDR;
    if (tag === 'fmt ' && size >= WAV_FMT_MIN && body + WAV_FMT_MIN <= buf.byteLength) {
      audioFormat = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + WAV_FOURCC, true);
      byteRate = view.getUint32(body + WAV_CHUNK_HDR, true);
      blockAlign = view.getUint16(body + WAV_RIFF_HDR, true);
      bitsPerSample = view.getUint16(body + WAV_RIFF_HDR + 2, true);
      hasFmt = true;
    } else if (tag === 'data') {
      dataOffset = body;
      declaredDataSize = size;
      dataSize = Math.min(size, Math.max(0, buf.byteLength - body));
      break;
    }
    const step = WAV_CHUNK_HDR + size + (size & 1);
    if (step <= 0 || pos + step <= pos) {
      break;
    }
    pos += step;
  }

  if (
    !hasFmt ||
    dataOffset < 0 ||
    audioFormat !== 1 ||
    channels < 1 ||
    sampleRate < 1 ||
    blockAlign < 1 ||
    byteRate < 1
  ) {
    return null;
  }
  return {
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    blockAlign,
    byteRate,
    dataOffset,
    dataSize,
    declaredDataSize,
    truncated: dataSize < declaredDataSize,
    durationSeconds: dataSize / byteRate,
  };
}

/** Builds a standalone 44-byte-header PCM WAV buffer from format metadata and raw PCM bytes. */
export function buildWavBuffer(info: WavInfo, pcm: Uint8Array): Uint8Array {
  const out = Buffer.alloc(WAV_HEADER_BYTES + pcm.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, WAV_HEADER_BYTES);
  let pos = 0;
  const writeAscii = (s: string): void => {
    out.write(s, pos, 'ascii');
    pos += s.length;
  };
  const write32 = (n: number): void => {
    view.setUint32(pos, n, true);
    pos += WAV_FOURCC;
  };
  const write16 = (n: number): void => {
    view.setUint16(pos, n, true);
    pos += 2;
  };
  writeAscii('RIFF');
  write32(WAV_RIFF_BASE + pcm.byteLength);
  writeAscii('WAVEfmt ');
  write32(WAV_FMT_MIN);
  write16(1);
  write16(info.channels);
  write32(info.sampleRate);
  write32(info.byteRate);
  write16(info.blockAlign);
  write16(info.bitsPerSample);
  writeAscii('data');
  write32(pcm.byteLength);
  out.set(pcm, WAV_HEADER_BYTES);
  return out;
}

/** Extracts silence intervals reported by ffmpeg's silencedetect filter. */
export function parseSilenceDetectOutput(
  stderr: string,
  durationSeconds: number,
): readonly SilenceInterval[] {
  const intervals: SilenceInterval[] = [];
  let pendingStart: number | null = null;
  for (const line of stderr.split('\n')) {
    const startMatch = /silence_start:\s*([0-9.+-]+)/.exec(line);
    if (startMatch) {
      const start = Number(startMatch[1]);
      if (Number.isFinite(start)) {
        pendingStart = Math.max(0, start);
      }
      continue;
    }
    const endMatch = /silence_end:\s*([0-9.+-]+)/.exec(line);
    if (endMatch) {
      const end = Number(endMatch[1]);
      const start = pendingStart ?? Math.max(0, end);
      if (Number.isFinite(end) && end >= start) {
        intervals.push({ startSec: start, endSec: Math.min(durationSeconds, end) });
      }
      pendingStart = null;
    }
  }
  if (pendingStart !== null && durationSeconds >= pendingStart) {
    intervals.push({ startSec: pendingStart, endSec: durationSeconds });
  }
  return intervals;
}

/**
 * Plans frame-aligned chunks capped only by AUDIO_CHUNK_MAX_SECONDS.
 * Cuts within the latest overlapping silence in the chunk window (including silences
 * that started before the current chunk), falling back to a hard cut when none overlaps.
 */
export function planAudioChunks(
  info: WavInfo,
  maxChunkSeconds: number,
  silences: readonly SilenceInterval[] = [],
): readonly AudioChunkPlan[] {
  const maxStep = Math.max(
    info.blockAlign,
    Math.floor(Math.floor(maxChunkSeconds * info.byteRate) / info.blockAlign) * info.blockAlign,
  );
  if (info.dataSize <= maxStep) {
    return [
      {
        index: 0,
        startByte: 0,
        endByte: info.dataSize,
        startSec: 0,
        endSec: info.durationSeconds,
        cutAtSilence: false,
      },
    ];
  }
  const sorted = [...silences].sort((a, b) => a.startSec - b.startSec);
  const plans: AudioChunkPlan[] = [];
  for (let startByte = 0, index = 0; startByte < info.dataSize; index += 1) {
    if (info.dataSize - startByte <= maxStep) {
      plans.push({
        index,
        startByte,
        endByte: info.dataSize,
        startSec: startByte / info.byteRate,
        endSec: info.durationSeconds,
        cutAtSilence: false,
      });
      break;
    }
    const startSec = startByte / info.byteRate;
    const limitByte = startByte + maxStep;
    const limitSec = limitByte / info.byteRate;
    let cutByte = limitByte;
    let cutAtSilence = false;
    for (let j = sorted.length - 1; j >= 0; j -= 1) {
      const s = sorted[j]!;
      const overlapStart = Math.max(s.startSec, startSec);
      const overlapEnd = Math.min(s.endSec, limitSec);
      if (overlapEnd <= overlapStart) {
        continue;
      }
      const cutSec = s.startSec > startSec ? (overlapStart + overlapEnd) / 2 : overlapEnd;
      const aligned =
        Math.floor(Math.floor(cutSec * info.byteRate) / info.blockAlign) * info.blockAlign;
      if (aligned > startByte && aligned <= limitByte) {
        cutByte = aligned;
        cutAtSilence = true;
        break;
      }
    }
    plans.push({
      index,
      startByte,
      endByte: cutByte,
      startSec,
      endSec: cutByte / info.byteRate,
      cutAtSilence,
    });
    startByte = cutByte;
  }
  return plans;
}
