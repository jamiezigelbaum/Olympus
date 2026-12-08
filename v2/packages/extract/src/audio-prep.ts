// Sandboxed child worker for audio normalization, silence detection, and canonical WAV chunking.
// Runs only inside the no-network sandbox via `--olympus-audio-prep`.

import { spawn } from 'node:child_process';
import { open, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExtractBoundaryError, resolveAllowedFile } from './boundary.ts';
import type { ExtractErrorCode } from './boundary.ts';
import { readStdinJson, writeStdoutLine } from './sandbox.ts';
import {
  WAV_CHUNK_HDR,
  WAV_RIFF_HDR,
  ascii4,
  buildWavBuffer,
  parseSilenceDetectOutput,
  parseWavHeader,
  planAudioChunks,
} from './wav.ts';
import type { WavInfo } from './wav.ts';

export const AUDIO_PREP_FLAG = '--olympus-audio-prep';
export const AUDIO_IPC_PREFIX = '\u001eOLYMPUS_AUDIO:';
export const AUDIO_PREP_MODULE = resolve(fileURLToPath(import.meta.url));

const TARGET_SAMPLE_RATE = 16000; // number-ok: canonical 16 kHz transcribe rate
const TARGET_BITS = 16; // number-ok: canonical 16-bit pcm_s16le sample depth
const SILENCE_FILTER = 'silencedetect=noise=-35dB:d=0.3';

export interface PreparedChunk {
  readonly path: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly cutAtSilence: boolean;
}

export type PrepResult =
  | {
      readonly status: 'ok';
      readonly chunks: readonly PreparedChunk[];
      readonly partial: boolean;
      readonly partialReason?: ExtractErrorCode;
    }
  | { readonly status: 'empty'; readonly reason: ExtractErrorCode }
  | { readonly status: 'failed'; readonly error: ExtractErrorCode };

function runFfmpegInSandbox(
  ffmpegCmd: string,
  inputPath: string,
  outPath: string,
  tick: () => void,
): Promise<{ ok: boolean; silenceStderr: string }> {
  return new Promise((res) => {
    const proc = spawn(
      ffmpegCmd,
      [
        '-y',
        '-nostdin',
        '-hide_banner',
        '-i',
        inputPath,
        '-map_metadata',
        '-1',
        '-af',
        SILENCE_FILTER,
        '-ac',
        '1',
        '-ar',
        String(TARGET_SAMPLE_RATE),
        '-c:a',
        'pcm_s16le',
        '-progress',
        'pipe:1',
        outPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let silenceStderr = '';
    let errBuf = '';
    const ingest = (line: string): void => {
      if (line.includes('silence_start:') || line.includes('silence_end:')) {
        silenceStderr += `${line}\n`;
      }
    };
    proc.stdout.on('data', () => tick());
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      tick();
      errBuf += chunk;
      for (let nl = errBuf.indexOf('\n'); nl >= 0; nl = errBuf.indexOf('\n')) {
        ingest(errBuf.slice(0, nl));
        errBuf = errBuf.slice(nl + 1);
      }
    });
    proc.on('error', () => res({ ok: false, silenceStderr }));
    proc.on('close', (code) => {
      if (errBuf) {
        ingest(errBuf);
      }
      res({ ok: code === 0, silenceStderr });
    });
  });
}

async function runAudioPrepChild(): Promise<void> {
  const tick = (): void => {
    process.stdout.write(`\n${AUDIO_IPC_PREFIX}{"type":"progress"}\n`);
  };
  const send = (result: PrepResult): Promise<void> =>
    writeStdoutLine(`\n${AUDIO_IPC_PREFIX}${JSON.stringify({ type: 'prep', result })}`);
  tick();
  const payload = await readStdinJson<{
    inputPath: string;
    allowedRoot?: string;
    outDir: string;
    maxChunkSeconds: number;
    ffmpegCmd: string;
  }>();
  const checkedInput = await resolveAllowedFile(payload.inputPath, payload.allowedRoot);
  let partial = false;
  let partialReason: ExtractErrorCode | undefined;
  let inputWav: WavInfo | null = null;
  const fh = await open(checkedInput.realPath, 'r');
  try {
    const head = Buffer.alloc(WAV_RIFF_HDR);
    const { bytesRead } = await fh.read(head, 0, WAV_RIFF_HDR, 0);
    if (
      bytesRead >= WAV_RIFF_HDR &&
      ascii4(head, 0) === 'RIFF' &&
      ascii4(head, WAV_CHUNK_HDR) === 'WAVE'
    ) {
      inputWav = parseWavHeader(new Uint8Array(await readFile(checkedInput.realPath)));
    }
  } finally {
    await fh.close();
  }
  if (inputWav?.dataSize === 0) {
    if (inputWav.truncated) {
      return send({ status: 'failed', error: 'audio_truncated' });
    }
    return send({ status: 'empty', reason: 'file_empty' });
  }
  if (inputWav?.truncated) {
    partial = true;
    partialReason = 'audio_truncated';
  }
  const normalizedPath = join(payload.outDir, 'normalized.wav');
  const conv = await runFfmpegInSandbox(
    payload.ffmpegCmd,
    checkedInput.realPath,
    normalizedPath,
    tick,
  );
  if (!conv.ok) {
    return send({ status: 'failed', error: 'audio_prep_failed' });
  }
  const checkedNorm = await resolveAllowedFile(normalizedPath, payload.outDir);
  const normBytes = new Uint8Array(await readFile(checkedNorm.realPath));
  const normInfo = parseWavHeader(normBytes);
  const validFormat =
    normInfo !== null &&
    normInfo.audioFormat === 1 &&
    normInfo.channels === 1 &&
    normInfo.sampleRate === TARGET_SAMPLE_RATE &&
    normInfo.bitsPerSample === TARGET_BITS;
  if (!validFormat) {
    return send({ status: 'failed', error: 'invalid_media' });
  }
  if (normInfo.dataSize === 0) {
    return send({ status: 'empty', reason: 'file_empty' });
  }
  const silences = parseSilenceDetectOutput(conv.silenceStderr, normInfo.durationSeconds);
  const plans = planAudioChunks(normInfo, payload.maxChunkSeconds, silences);
  const chunks: PreparedChunk[] = [];
  for (const plan of plans) {
    const chunkPath = join(payload.outDir, `chunk-${plan.index}.wav`);
    const pcmSlice = normBytes.subarray(
      normInfo.dataOffset + plan.startByte,
      normInfo.dataOffset + plan.endByte,
    );
    await writeFile(chunkPath, buildWavBuffer(normInfo, pcmSlice));
    chunks.push({
      path: chunkPath,
      startSec: plan.startSec,
      endSec: plan.endSec,
      cutAtSilence: plan.cutAtSilence,
    });
    tick();
  }
  return send({
    status: 'ok',
    chunks,
    partial,
    ...(partialReason ? { partialReason } : {}),
  });
}

const isAudioPrepMain =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]!) === AUDIO_PREP_MODULE &&
  process.argv.includes(AUDIO_PREP_FLAG);

if (isAudioPrepMain) {
  runAudioPrepChild().catch((err) => {
    const code = err instanceof ExtractBoundaryError ? err.code : 'audio_prep_failed';
    process.stderr.write(`${code}\n`);
    process.exit(1);
  });
}
