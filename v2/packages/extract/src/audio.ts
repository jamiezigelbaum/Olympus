// Wall 1 & Wall 2 sandboxed media preparation via ffmpeg (audio -> 16 kHz mono WAV, image -> clean PNG).
// Magic-byte format allowlist (never playlists/concat) and raw PCM silence chunk planning; zero container parsing.

import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { normalizeMime } from './boundary.ts';
import type { ExtractErrorCode } from './boundary.ts';
import { runSandboxedChild } from './sandbox.ts';
import type { SandboxFileScope, SandboxResolution } from './sandbox.ts';

export const AUDIO_MIME_TYPES: readonly string[] =
  'audio/wav audio/x-wav audio/wave audio/ogg audio/opus audio/mpeg audio/mp3 audio/mp4 audio/m4a audio/x-m4a audio/aac audio/webm audio/flac audio/x-flac audio/amr'.split(
    ' ',
  );
export const IMAGE_MIME_TYPES: readonly string[] =
  'image/png image/jpeg image/webp image/gif image/bmp image/tiff'.split(' ');

const AUDIO_EXTS = new Set('.wav .wave .ogg .oga .opus .mp3 .m4a .aac .webm .flac .amr'.split(' '));
const IMAGE_EXTS = new Set('.png .jpg .jpeg .webp .gif .bmp .tif .tiff'.split(' '));

export interface AudioProgress {
  readonly item_id: string;
  readonly completedChunks: number;
  readonly totalChunks: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly cutAtSilence: boolean;
}

interface SilenceInterval {
  readonly startSec: number;
  readonly endSec: number;
}

interface PcmChunkPlan {
  readonly index: number;
  readonly startByte: number;
  readonly endByte: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly cutAtSilence: boolean;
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

const SNIFF_BYTES = 16; // number-ok: magic-byte prefix length for format allowlist
const FOURCC_OFFSET = 4; // number-ok: ISO BMFF ftyp box tag offset
const RIFF_TYPE_OFFSET = 8; // number-ok: RIFF/FORM subtype tag offset
const PCM_SAMPLE_RATE = 16000; // number-ok: canonical 16 kHz transcribe rate
const PCM_BLOCK_ALIGN = 2;
const PCM_BYTE_RATE = PCM_SAMPLE_RATE * PCM_BLOCK_ALIGN;
const SILENCE_FILTER = 'silencedetect=noise=-35dB:d=0.3';
const MPEG_SYNC_HI = 0xff; // number-ok: MPEG/ADTS frame sync high byte
const MPEG_SYNC_MASK = 0xe0; // number-ok: MPEG frame sync mask
const MPEG_LAYER_MASK = 0x06; // number-ok: MPEG layer bits mask
const ADTS_MASK = 0xf6; // number-ok: ADTS sync mask
const ADTS_VAL = 0xf0; // number-ok: ADTS sync value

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

export function supportsImage(mimeType: string, filename?: string): boolean {
  const norm = normalizeMime(mimeType);
  if (IMAGE_MIME_TYPES.includes(norm)) return true;
  return (
    (!norm || norm === 'application/octet-stream') &&
    Boolean(filename && IMAGE_EXTS.has(extname(filename).toLowerCase()))
  );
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
    if (kind === 'audio') {
      if (hasSig(head, SIG_FTYP, FOURCC_OFFSET)) return 'mov';
      if (head.length >= 2 && head[0] === MPEG_SYNC_HI) {
        const b1 = head[1]!;
        if ((b1 & ADTS_MASK) === ADTS_VAL) return 'aac';
        if ((b1 & MPEG_SYNC_MASK) === MPEG_SYNC_MASK && (b1 & MPEG_LAYER_MASK) !== 0) return 'mp3';
      }
    }
    return null;
  } finally {
    await fh.close();
  }
}

function parseSilenceDetect(stderr: string, durationSec: number): readonly SilenceInterval[] {
  const intervals: SilenceInterval[] = [];
  let pendingStart: number | null = null;
  for (const line of stderr.split('\n')) {
    const startMatch = /silence_start:\s*([0-9.+-]+)/.exec(line);
    if (startMatch) {
      const start = Number(startMatch[1]);
      if (Number.isFinite(start)) pendingStart = Math.max(0, start);
      continue;
    }
    const endMatch = /silence_end:\s*([0-9.+-]+)/.exec(line);
    if (endMatch) {
      const end = Number(endMatch[1]);
      const start = pendingStart ?? Math.max(0, end);
      if (Number.isFinite(end) && end >= start) {
        intervals.push({ startSec: start, endSec: Math.min(durationSec, end) });
      }
      pendingStart = null;
    }
  }
  if (pendingStart !== null && durationSec >= pendingStart) {
    intervals.push({ startSec: pendingStart, endSec: durationSec });
  }
  return intervals;
}

/** Plans sample-aligned raw PCM chunks bounded only by AUDIO_CHUNK_MAX_SECONDS. */
function planPcmChunks(
  totalBytes: number,
  maxChunkSec: number,
  silences: readonly SilenceInterval[],
): readonly PcmChunkPlan[] {
  const durationSec = totalBytes / PCM_BYTE_RATE;
  const maxStep = Math.max(
    PCM_BLOCK_ALIGN,
    Math.floor(Math.floor(maxChunkSec * PCM_BYTE_RATE) / PCM_BLOCK_ALIGN) * PCM_BLOCK_ALIGN,
  );
  if (totalBytes <= maxStep) {
    return [
      {
        index: 0,
        startByte: 0,
        endByte: totalBytes,
        startSec: 0,
        endSec: durationSec,
        cutAtSilence: false,
      },
    ];
  }
  const sorted = [...silences].sort((a, b) => a.startSec - b.startSec);
  const plans: PcmChunkPlan[] = [];
  for (let startByte = 0, index = 0; startByte < totalBytes; index += 1) {
    if (totalBytes - startByte <= maxStep) {
      plans.push({
        index,
        startByte,
        endByte: totalBytes,
        startSec: startByte / PCM_BYTE_RATE,
        endSec: durationSec,
        cutAtSilence: false,
      });
      break;
    }
    const startSec = startByte / PCM_BYTE_RATE;
    const limitByte = startByte + maxStep;
    const limitSec = limitByte / PCM_BYTE_RATE;
    let cutByte = limitByte;
    let cutAtSilence = false;
    for (let j = sorted.length - 1; j >= 0; j -= 1) {
      const s = sorted[j]!;
      const overlapStart = Math.max(s.startSec, startSec);
      const overlapEnd = Math.min(s.endSec, limitSec);
      if (overlapEnd <= overlapStart) continue;
      const cutSec = s.startSec > startSec ? (overlapStart + overlapEnd) / 2 : overlapEnd;
      const aligned =
        Math.floor(Math.floor(cutSec * PCM_BYTE_RATE) / PCM_BLOCK_ALIGN) * PCM_BLOCK_ALIGN;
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
      endSec: cutByte / PCM_BYTE_RATE,
      cutAtSilence,
    });
    startByte = cutByte;
  }
  return plans;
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
    return {
      ok: false,
      error: failCode,
      retryable: failCode === 'audio_prep_failed' && res.signal !== null,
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
  let silenceStderr = '';
  let sawCorrupt = false;
  const decodeArgs = [
    ...'-y -nostdin -hide_banner -protocol_whitelist file -f'.split(' '),
    demuxer,
    '-i',
    opts.inputPath,
    ...FFMPEG_AUDIO_DEC_OUT,
    '-af',
    SILENCE_FILTER,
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
      if (line.includes('silence_start:') || line.includes('silence_end:')) {
        silenceStderr += `${line}\n`;
      }
      if (/packet corrupt|corrupt input packet/i.test(line)) sawCorrupt = true;
    },
  );
  if (!dec.ok) return dec;
  const st = await stat(samplesPath).catch(() => null);
  const alignedSize = st ? Math.floor(st.size / PCM_BLOCK_ALIGN) * PCM_BLOCK_ALIGN : 0;
  if (alignedSize === 0) return { ok: false, error: 'audio_truncated', retryable: false };
  const plans = planPcmChunks(
    alignedSize,
    opts.maxChunkSeconds,
    parseSilenceDetect(silenceStderr, alignedSize / PCM_BYTE_RATE),
  );
  const rawPcm = plans.length > 1 || alignedSize !== st!.size ? await readFile(samplesPath) : null;
  const chunks: PreparedAudioChunk[] = [];
  for (const plan of plans) {
    let pcmPath = samplesPath;
    if (rawPcm) {
      pcmPath = join(opts.scratchDir, `chunk-${plan.index}.s16le`);
      await writeFile(pcmPath, rawPcm.subarray(plan.startByte, plan.endByte), { flag: 'wx' });
    }
    const wavPath = join(opts.scratchDir, `chunk-${plan.index}.wav`);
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
    chunks.push({
      path: wavPath,
      startSec: plan.startSec,
      endSec: plan.endSec,
      cutAtSilence: plan.cutAtSilence,
    });
  }
  return {
    ok: true,
    chunks,
    partial: sawCorrupt,
    ...(sawCorrupt ? { partialReason: 'audio_truncated' as const } : {}),
  };
}

/** Decodes source image to raw RGBA pixels (PAM) and freshly re-encodes to clean PNG inside sandbox. */
export async function prepareImageInSandbox(
  opts: FfmpegBaseOpts & { readonly inputPath: string; readonly scratchDir: string },
): Promise<ImagePrepOutcome> {
  const demuxer = await sniffMediaDemuxer(opts.inputPath, 'image').catch(() => null);
  if (!demuxer) return { ok: false, error: 'invalid_media', retryable: false };
  const pamPath = join(opts.scratchDir, 'pixels.pam');
  const dec = await runFfmpegStep(
    opts,
    { inputPath: opts.inputPath, scratchDir: opts.scratchDir },
    [...FFMPEG_QUIET_IN, '-f', demuxer, '-i', opts.inputPath, ...FFMPEG_PAM_OUT, pamPath],
    'image-decode',
    'invalid_media',
  );
  if (!dec.ok) return dec;
  const pamStat = await stat(pamPath).catch(() => null);
  if (!pamStat || pamStat.size === 0) {
    return { ok: false, error: 'invalid_media', retryable: false };
  }
  const pngPath = join(opts.scratchDir, 'clean.png');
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
}
