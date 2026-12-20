// Wall 1 & Wall 2 sandboxed media preparation via ffmpeg (audio -> 16 kHz mono WAV, image -> clean PNG).
// Magic-byte format allowlist (never playlists/concat) and bounded chunk-by-chunk PCM silence cutting.

import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { normalizeMime } from './boundary.ts';
import type { ExtractErrorCode } from './boundary.ts';
import { runSandboxedChild } from './sandbox.ts';
import type { SandboxFileScope, SandboxResolution } from './sandbox.ts';

export const AUDIO_MIME_TYPES: readonly string[] =
  'audio/wav audio/x-wav audio/wave audio/ogg audio/opus audio/mpeg audio/mp3 audio/mp4 audio/m4a audio/x-m4a audio/aac audio/webm audio/flac audio/x-flac audio/amr audio/x-caf audio/caf'.split(
    ' ',
  );
export const IMAGE_MIME_TYPES: readonly string[] =
  'image/png image/jpeg image/webp image/gif image/bmp image/tiff'.split(' ');
export const HEIF_IMAGE_MIME_TYPES: readonly string[] =
  'image/heic image/heif image/heic-sequence image/heif-sequence image/avif'.split(' ');

const AUDIO_EXTS = new Set(
  '.wav .wave .ogg .oga .opus .mp3 .m4a .aac .webm .flac .amr .caf'.split(' '),
);
const IMAGE_EXTS = new Set('.png .jpg .jpeg .webp .gif .bmp .tif .tiff'.split(' '));
const HEIF_IMAGE_EXTS = new Set('.heic .heif .avif'.split(' '));
const HEIF_BRANDS = new Set(
  'heic heix hevc hevx heim heis hevm hevs mif1 msf1 avif avis'.split(' '),
);

export interface AudioProgress {
  readonly item_id: string;
  readonly completedChunks: number;
  readonly totalChunks: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly cutAtSilence: boolean;
}

interface WindowCutDecision {
  readonly cutByte: number;
  readonly cutAtSilence: boolean;
  readonly nextCarrySilenceStart: number | null;
}

export interface PreparedAudioChunk {
  readonly path: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly cutAtSilence: boolean;
}

type PrepFailure = {
  readonly ok: false;
  readonly error: ExtractErrorCode;
  readonly retryable: boolean;
};

export type AudioPrepOutcome =
  | {
      readonly ok: true;
      readonly chunks: readonly PreparedAudioChunk[];
      readonly partial: boolean;
      readonly partialReason?: ExtractErrorCode;
    }
  | PrepFailure;

export type ImagePrepOutcome =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly mimeType: 'image/png' }
  | PrepFailure;

const SNIFF_BYTES = 256; // number-ok: magic-byte prefix length (supports leading null padding on MP3)
const FOURCC_OFFSET = 4; // number-ok: ISO BMFF ftyp box tag offset
const RIFF_TYPE_OFFSET = 8; // number-ok: RIFF/FORM subtype tag offset
const LINUX_SIGNAL_EXIT_MIN = 128; // number-ok: POSIX/bwrap 128 + signal exit code lower bound
const LINUX_SIGNAL_EXIT_MAX = 192; // number-ok: POSIX/bwrap 128 + signal exit code upper bound
const PCM_SAMPLE_RATE = 16000; // number-ok: canonical 16 kHz transcribe rate
const PCM_BLOCK_ALIGN = 2;
const PCM_BYTE_RATE = PCM_SAMPLE_RATE * PCM_BLOCK_ALIGN;
const SILENCE_AMPLITUDE_THRESHOLD = 582; // number-ok: -35 dBFS threshold for signed 16-bit PCM
const SILENCE_MIN_BYTES = Math.round(0.3 * PCM_BYTE_RATE);
const MPEG_SYNC_HI = 0xff; // number-ok: MPEG/ADTS frame sync high byte
const MPEG_SYNC_MASK = 0xe0; // number-ok: MPEG frame sync mask
const MPEG_LAYER_MASK = 0x06; // number-ok: MPEG layer bits mask
const ADTS_MASK = 0xf6; // number-ok: ADTS sync mask
const ADTS_VAL = 0xf0; // number-ok: ADTS sync value
const IMAGE_PREP_MAX_DIM = 2048; // number-ok: crisp OCR/vision ceiling that avoids raw PNG blowup
const IMAGE_PREP_FALLBACK_DIM = 1280; // number-ok: secondary cap if dense 2048px PNG exceeds safe size
const IMAGE_PREP_MIN_DIM = 960; // number-ok: tertiary cap so noisy high-MP photos stay under 6 MiB PNG (~8 MiB base64)
const IMAGE_PREP_MAX_PNG_BYTES = 6 * 1024 * 1024; // number-ok: keeps base64 JSON payload <= 8 MiB (under 10 MiB router/provider limits)

const FFMPEG_QUIET_IN = '-v error -y -nostdin -protocol_whitelist file'.split(' ');
const FFMPEG_AUDIO_DEC_OUT =
  '-vn -sn -dn -map 0:a:0 -ac 1 -c:a pcm_s16le -f s16le -progress pipe:1'.split(' ');
const FFMPEG_WAV_OUT =
  '-map_metadata -1 -fflags +bitexact -flags:a +bitexact -c:a pcm_s16le -f wav'.split(' ');
const FFMPEG_PAM_OUT = '-frames:v 1 -map 0:v:0 -pix_fmt rgba -f image2 -vcodec pam'.split(' ');
const FFMPEG_PNG_OUT =
  '-map_metadata -1 -fflags +bitexact -frames:v 1 -flags:v +bitexact -f image2 -vcodec png'.split(
    ' ',
  );
const bAscii = (s: string): Buffer => Buffer.from(s, 'ascii');
const bHex = (s: string): Buffer => Buffer.from(s, 'hex');

const IMAGE_SIGS: readonly (readonly [string, Buffer, number?, Buffer?])[] = [
  ['png_pipe', bHex('89504e470d0a1a0a')],
  ['jpeg_pipe', bHex('ffd8ff')],
  ['webp_pipe', bAscii('RIFF'), RIFF_TYPE_OFFSET, bAscii('WEBP')],
  ['gif', bAscii('GIF87a')],
  ['gif', bAscii('GIF89a')],
  ['bmp_pipe', bAscii('BM')],
  ['tiff_pipe', bHex('49492a00')],
  ['tiff_pipe', bHex('4d4d002a')],
];
const AUDIO_SIGS: readonly (readonly [string, Buffer, number?, Buffer?])[] = [
  ['wav', bAscii('RIFF'), RIFF_TYPE_OFFSET, bAscii('WAVE')],
  ['ogg', bAscii('OggS')],
  ['flac', bAscii('fLaC')],
  ['matroska', bHex('1a45dfa3')],
  ['amr', bAscii('#!AMR')],
  ['aiff', bAscii('FORM'), RIFF_TYPE_OFFSET, bAscii('AIFF')],
  ['aiff', bAscii('FORM'), RIFF_TYPE_OFFSET, bAscii('AIFC')],
  ['caf', bAscii('caff')],
  ['mp3', bAscii('ID3')],
];
const SIG_FTYP = bAscii('ftyp');

const hasSig = (buf: Buffer, sig: Buffer, off = 0): boolean =>
  buf.length >= off + sig.length && buf.subarray(off, off + sig.length).equals(sig);

export function supportsAudio(mimeType: string, filename?: string): boolean {
  const norm = normalizeMime(mimeType);
  if (norm.startsWith('audio/')) return true;
  return (
    (!norm || norm === 'application/octet-stream') &&
    Boolean(filename && AUDIO_EXTS.has(extname(filename).toLowerCase()))
  );
}

export function supportsImage(
  mimeType: string,
  filename?: string,
  opts?: { readonly heif?: boolean },
): boolean {
  const norm = normalizeMime(mimeType);
  if (IMAGE_MIME_TYPES.includes(norm)) return true;
  if (opts?.heif && HEIF_IMAGE_MIME_TYPES.includes(norm)) return true;
  if (!norm || norm === 'application/octet-stream') {
    const ext = filename ? extname(filename).toLowerCase() : '';
    if (ext && IMAGE_EXTS.has(ext)) return true;
    if (opts?.heif && ext && HEIF_IMAGE_EXTS.has(ext)) return true;
  }
  return false;
}

const FTYP_BRAND_OFFSET = 8; // number-ok: ISO BMFF major_brand offset after size + 'ftyp'
const FTYP_COMPAT_OFFSET = 16; // number-ok: ISO BMFF compatible_brands list offset

function isHeifFtypHeader(head: Buffer): boolean {
  if (!hasSig(head, SIG_FTYP, FOURCC_OFFSET) || head.length < FTYP_BRAND_OFFSET + 4) return false;
  const major = head.subarray(FTYP_BRAND_OFFSET, FTYP_BRAND_OFFSET + 4).toString('ascii');
  if (HEIF_BRANDS.has(major)) return true;
  const boxSize = Math.min(head.length, head.readUInt32BE(0));
  for (let off = FTYP_COMPAT_OFFSET; off + 4 <= boxSize; off += 4) {
    const brand = head.subarray(off, off + 4).toString('ascii');
    if (HEIF_BRANDS.has(brand)) return true;
  }
  return false;
}

/** Chooses an allowlisted ffmpeg demuxer from leading magic bytes; never allows playlists/concat. */
export async function sniffMediaDemuxer(
  filePath: string,
  kind: 'audio' | 'image',
): Promise<string | null> {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0);
    const head = buf.subarray(0, bytesRead);
    for (const [demuxer, sig1, off2, sig2] of kind === 'image' ? IMAGE_SIGS : AUDIO_SIGS) {
      if (hasSig(head, sig1) && (!sig2 || hasSig(head, sig2, off2))) return demuxer;
    }
    if (kind === 'image') {
      if (isHeifFtypHeader(head)) return 'heif';
      return null;
    }
    if (kind === 'audio') {
      if (hasSig(head, SIG_FTYP, FOURCC_OFFSET)) return 'mov';
      let off = 0;
      while (off < head.length && head[off] === 0) off += 1;
      if (off + 2 <= head.length && head[off] === MPEG_SYNC_HI) {
        const b1 = head[off + 1]!;
        if ((b1 & ADTS_MASK) === ADTS_VAL) return 'aac';
        if ((b1 & MPEG_SYNC_MASK) === MPEG_SYNC_MASK && (b1 & MPEG_LAYER_MASK) !== 0) return 'mp3';
      }
    }
    return null;
  } finally {
    await fh.close();
  }
}

/**
 * Scans one PCM window (<= AUDIO_CHUNK_MAX_SECONDS) for the latest qualifying silence,
 * carrying any silence run that started before this window in O(1) state.
 */
function chooseChunkCut(
  buf: Buffer,
  windowStartByte: number,
  windowLength: number,
  carrySilenceStart: number | null,
): WindowCutDecision {
  const windowEndByte = windowStartByte + windowLength;
  let openStart = carrySilenceStart;
  let bestStart = -1;
  let bestEnd = -1;
  for (let off = 0; off < windowLength; off += PCM_BLOCK_ALIGN) {
    const silent = Math.abs(buf.readInt16LE(off)) <= SILENCE_AMPLITUDE_THRESHOLD;
    if (silent) {
      if (openStart === null) openStart = windowStartByte + off;
    } else if (openStart !== null) {
      const endByte = windowStartByte + off;
      if (endByte > windowStartByte && endByte - openStart >= SILENCE_MIN_BYTES) {
        bestStart = openStart;
        bestEnd = endByte;
      }
      openStart = null;
    }
  }
  if (openStart !== null && windowEndByte - openStart >= SILENCE_MIN_BYTES) {
    bestStart = openStart;
    bestEnd = windowEndByte;
  }
  if (bestEnd > windowStartByte) {
    const overlapStart = Math.max(bestStart, windowStartByte);
    const overlapEnd = Math.min(bestEnd, windowEndByte);
    const rawCut = bestStart > windowStartByte ? (overlapStart + overlapEnd) / 2 : overlapEnd;
    const cutByte = Math.floor(rawCut / PCM_BLOCK_ALIGN) * PCM_BLOCK_ALIGN;
    if (cutByte > windowStartByte && cutByte <= windowEndByte) {
      const nextCarrySilenceStart =
        cutByte < bestEnd || bestEnd === windowEndByte ? bestStart : null;
      return { cutByte, cutAtSilence: true, nextCarrySilenceStart };
    }
  }
  return { cutByte: windowEndByte, cutAtSilence: false, nextCarrySilenceStart: openStart };
}

async function readPcmWindow(
  fh: Awaited<ReturnType<typeof open>>,
  buf: Buffer,
  length: number,
  position: number,
): Promise<number> {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buf, total, length - total, position + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return Math.floor(total / PCM_BLOCK_ALIGN) * PCM_BLOCK_ALIGN;
}

interface FfmpegBaseOpts {
  readonly sandbox: SandboxResolution;
  readonly stallMs: number;
  readonly ffmpegCmd: string;
  readonly signal?: AbortSignal;
}

async function runFfmpegStep(
  base: FfmpegBaseOpts,
  scope: SandboxFileScope,
  args: readonly string[],
  label: string,
  failCode: ExtractErrorCode,
  onStderrLine?: (line: string) => void,
): Promise<{ readonly ok: true } | PrepFailure> {
  const res = await runSandboxedChild({
    sandbox: base.sandbox,
    scope,
    command: base.ffmpegCmd,
    args,
    stallMs: base.stallMs,
    label,
    signal: base.signal,
    onStderrLine,
  });
  if (res.aborted) return { ok: false, error: 'aborted', retryable: true };
  if (res.stalled) return { ok: false, error: 'child_stalled', retryable: true };
  if (!res.ok) {
    const signalKilled =
      res.signal !== null ||
      (res.exitCode !== null &&
        res.exitCode >= LINUX_SIGNAL_EXIT_MIN &&
        res.exitCode <= LINUX_SIGNAL_EXIT_MAX);
    return {
      ok: false,
      error: failCode,
      retryable: failCode === 'audio_prep_failed' && signalKilled,
    };
  }
  return { ok: true };
}

/** Decodes source audio to raw 16 kHz mono PCM and encodes bitexact WAV chunks inside the sandbox. */
export async function prepareAudioInSandbox(
  opts: FfmpegBaseOpts & {
    readonly inputPath: string;
    readonly scratchDir: string;
    readonly maxChunkSeconds: number;
  },
): Promise<AudioPrepOutcome> {
  const demuxer = await sniffMediaDemuxer(opts.inputPath, 'audio').catch(() => null);
  if (!demuxer) return { ok: false, error: 'invalid_media', retryable: false };
  const samplesPath = join(opts.scratchDir, 'samples.s16le');
  let sawCorrupt = false;
  const decodeArgs = [
    ...'-y -nostdin -hide_banner -protocol_whitelist file -f'.split(' '),
    demuxer,
    '-i',
    opts.inputPath,
    ...FFMPEG_AUDIO_DEC_OUT,
    '-ar',
    String(PCM_SAMPLE_RATE),
    samplesPath,
  ];
  const dec = await runFfmpegStep(
    opts,
    { inputPath: opts.inputPath, scratchDir: opts.scratchDir },
    decodeArgs,
    'audio-decode',
    'audio_prep_failed',
    (line) => {
      if (/packet corrupt|corrupt input packet/i.test(line)) sawCorrupt = true;
    },
  );
  if (!dec.ok) return dec;
  const st = await stat(samplesPath).catch(() => null);
  const alignedSize = st ? Math.floor(st.size / PCM_BLOCK_ALIGN) * PCM_BLOCK_ALIGN : 0;
  if (alignedSize === 0) return { ok: false, error: 'audio_truncated', retryable: false };
  const maxStep = Math.max(
    PCM_BLOCK_ALIGN,
    Math.floor(Math.floor(opts.maxChunkSeconds * PCM_BYTE_RATE) / PCM_BLOCK_ALIGN) *
      PCM_BLOCK_ALIGN,
  );
  const chunks: PreparedAudioChunk[] = [];
  const encodeChunk = async (
    pcmPath: string,
    index: number,
    startSec: number,
    endSec: number,
    cutAtSilence: boolean,
  ): Promise<PrepFailure | null> => {
    const wavPath = join(opts.scratchDir, `chunk-${index}.wav`);
    const encArgs = [
      ...FFMPEG_QUIET_IN,
      ...'-f s16le -ac 1 -ar'.split(' '),
      String(PCM_SAMPLE_RATE),
      '-i',
      pcmPath,
      ...FFMPEG_WAV_OUT,
      wavPath,
    ];
    const enc = await runFfmpegStep(
      opts,
      { scratchDir: opts.scratchDir },
      encArgs,
      'audio-encode',
      'audio_prep_failed',
    );
    if (!enc.ok) return enc;
    chunks.push({ path: wavPath, startSec, endSec, cutAtSilence });
    return null;
  };
  if (alignedSize <= maxStep && alignedSize === st!.size) {
    const fail = await encodeChunk(samplesPath, 0, 0, alignedSize / PCM_BYTE_RATE, false);
    if (fail) return fail;
  } else {
    const fh = await open(samplesPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.min(alignedSize, maxStep));
      let startByte = 0;
      let carrySilenceStart: number | null = null;
      for (let index = 0; startByte < alignedSize; index += 1) {
        const want = Math.min(maxStep, alignedSize - startByte);
        const readLen = await readPcmWindow(fh, buf, want, startByte);
        if (readLen === 0) break;
        const isFinalWindow = startByte + readLen >= alignedSize;
        const decision: WindowCutDecision = isFinalWindow
          ? { cutByte: startByte + readLen, cutAtSilence: false, nextCarrySilenceStart: null }
          : chooseChunkCut(buf, startByte, readLen, carrySilenceStart);
        const pcmPath = join(opts.scratchDir, `chunk-${index}.s16le`);
        await writeFile(pcmPath, buf.subarray(0, decision.cutByte - startByte), { flag: 'wx' });
        const fail = await encodeChunk(
          pcmPath,
          index,
          startByte / PCM_BYTE_RATE,
          decision.cutByte / PCM_BYTE_RATE,
          decision.cutAtSilence,
        );
        if (fail) return fail;
        startByte = decision.cutByte;
        carrySilenceStart = decision.nextCarrySilenceStart;
      }
    } finally {
      await fh.close();
    }
  }
  if (chunks.length === 0) return { ok: false, error: 'audio_truncated', retryable: false };
  return {
    ok: true,
    chunks,
    partial: sawCorrupt,
    ...(sawCorrupt ? { partialReason: 'audio_truncated' as const } : {}),
  };
}

/** Decodes source image to raw RGBA pixels (PAM) and freshly re-encodes to clean PNG inside sandbox. */
export async function prepareImageInSandbox(
  opts: FfmpegBaseOpts & {
    readonly inputPath: string;
    readonly scratchDir: string;
    readonly heifConvertCmd?: string | null;
    readonly ffmpegHeifCapable?: boolean;
  },
): Promise<ImagePrepOutcome> {
  const sniffed = await sniffMediaDemuxer(opts.inputPath, 'image').catch(() => null);
  if (!sniffed) return { ok: false, error: 'invalid_media', retryable: false };
  let sourcePath = opts.inputPath;
  let sourceDemuxer = sniffed;
  let decodeScope: SandboxFileScope = { inputPath: opts.inputPath, scratchDir: opts.scratchDir };

  if (sniffed === 'heif') {
    if (opts.heifConvertCmd) {
      const heifOut = join(opts.scratchDir, 'heif-src.png');
      const conv = await runSandboxedChild({
        sandbox: opts.sandbox,
        scope: { inputPath: opts.inputPath, scratchDir: opts.scratchDir },
        command: opts.heifConvertCmd,
        args: [opts.inputPath, heifOut],
        stallMs: opts.stallMs,
        label: 'heif-convert',
        signal: opts.signal,
      });
      if (conv.aborted) return { ok: false, error: 'aborted', retryable: true };
      if (conv.stalled) return { ok: false, error: 'child_stalled', retryable: true };
      if (!conv.ok) {
        const retryable =
          conv.signal !== null ||
          (conv.exitCode !== null &&
            conv.exitCode >= LINUX_SIGNAL_EXIT_MIN &&
            conv.exitCode <= LINUX_SIGNAL_EXIT_MAX);
        return { ok: false, error: 'invalid_media', retryable };
      }
      // heif-convert writes <out>.png for single images and <out>-1.png / <out>-0.png for multi-image containers.
      let decodedPng: string | null = null;
      for (const candidate of [
        heifOut,
        join(opts.scratchDir, 'heif-src-1.png'),
        join(opts.scratchDir, 'heif-src-0.png'),
      ]) {
        const st = await stat(candidate).catch(() => null);
        if (st && st.size > 0) {
          decodedPng = candidate;
          break;
        }
      }
      if (!decodedPng) return { ok: false, error: 'invalid_media', retryable: false };
      sourcePath = decodedPng;
      sourceDemuxer = 'png_pipe';
      decodeScope = { scratchDir: opts.scratchDir };
    } else if (opts.ffmpegHeifCapable) {
      sourceDemuxer = 'mov';
    } else {
      return { ok: false, error: 'unsupported_mime', retryable: false };
    }
  }

  const encodeAtMaxDim = async (maxDim: number, suffix: string): Promise<ImagePrepOutcome> => {
    const pamPath = join(opts.scratchDir, `pixels${suffix}.pam`);
    const scaleFilter = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`;
    const dec = await runFfmpegStep(
      opts,
      decodeScope,
      [
        ...FFMPEG_QUIET_IN,
        '-f',
        sourceDemuxer,
        '-i',
        sourcePath,
        '-vf',
        scaleFilter,
        ...FFMPEG_PAM_OUT,
        pamPath,
      ],
      'image-decode',
      'invalid_media',
    );
    if (!dec.ok) return dec;
    const pamStat = await stat(pamPath).catch(() => null);
    if (!pamStat || pamStat.size === 0) {
      return { ok: false, error: 'invalid_media', retryable: false };
    }
    const pngPath = join(opts.scratchDir, `clean${suffix}.png`);
    const enc = await runFfmpegStep(
      opts,
      { scratchDir: opts.scratchDir },
      [...FFMPEG_QUIET_IN, '-f', 'pam_pipe', '-i', pamPath, ...FFMPEG_PNG_OUT, pngPath],
      'image-encode',
      'invalid_media',
    );
    if (!enc.ok) return enc;
    const bytes = new Uint8Array(await readFile(pngPath));
    if (bytes.byteLength === 0) return { ok: false, error: 'invalid_media', retryable: false };
    return { ok: true, bytes, mimeType: 'image/png' };
  };

  const first = await encodeAtMaxDim(IMAGE_PREP_MAX_DIM, '');
  if (!first.ok || first.bytes.byteLength <= IMAGE_PREP_MAX_PNG_BYTES) return first;
  const second = await encodeAtMaxDim(IMAGE_PREP_FALLBACK_DIM, '-sm');
  if (!second.ok || second.bytes.byteLength <= IMAGE_PREP_MAX_PNG_BYTES) return second;
  return encodeAtMaxDim(IMAGE_PREP_MIN_DIM, '-xs');
}
