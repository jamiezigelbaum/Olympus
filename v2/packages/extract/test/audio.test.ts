// Conformance and proof tests for audio extraction via createExtractRunner (L9, Plan 4.2, R23, P14).

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createExtractRunner } from '@olympus/extract';
import type { AudioProgress } from '@olympus/extract';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type {
  ModelJob,
  ModelJobInputMap,
  ModelRouter,
  ModelRunResult,
  TranscribeJobInput,
} from '@olympus/memory-core';
import { runExtractorConformance } from '@olympus/memory-core/conformance/extractor';
import { makeSpeechWav } from '../../../proving-ground/archive/formats.ts';
import { generateArchive } from '../../../proving-ground/archive/generate.ts';
import { PLANTED_FACTS } from '../../../proving-ground/archive/world.ts';
import { afterAll, describe, expect, makeTempDir, test, withTempDir } from '../../../testkit.ts';
import type { TempDirHandle } from '../../../testkit.ts';
import { makeWav } from './fixtures/media-boundary.ts';

declare const Bun: {
  jest(path: string): { beforeAll(run: () => Promise<void>, timeout: number): void };
};

interface TestWavInfo {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly dataOffset: number;
  readonly dataSize: number;
  readonly durationSeconds: number;
}

/** Test-only check that an encoder-produced WAV is the exact 44-byte header + PCM samples. */
function inspectCanonicalWav(bytes: Uint8Array): TestWavInfo | null {
  if (bytes.byteLength <= 44) return null;
  const tag = (off: number) =>
    Buffer.from(bytes.buffer, bytes.byteOffset + off, 4).toString('ascii');
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ' || tag(36) !== 'data') {
    return null;
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const channels = v.getUint16(22, true);
  const sampleRate = v.getUint32(24, true);
  const byteRate = v.getUint32(28, true);
  const bitsPerSample = v.getUint16(34, true);
  const dataSize = v.getUint32(40, true);
  if (v.getUint32(4, true) !== 36 + dataSize || 44 + dataSize !== bytes.byteLength) return null;
  return {
    sampleRate,
    channels,
    bitsPerSample,
    dataOffset: 44,
    dataSize,
    durationSeconds: dataSize / byteRate,
  };
}

/** Test-only synthetic PCM WAV builder for alternating tone/silence fixtures. */
function makeSegmentedWav(
  segments: readonly { readonly sec: number; readonly hz: number }[],
  sampleRate = 16000,
): Uint8Array {
  const totalSamples = segments.reduce((acc, s) => acc + Math.round(s.sec * sampleRate), 0);
  const dataSize = totalSamples * 2;
  const out = Buffer.alloc(44 + dataSize);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVEfmt ', 8, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);
  let sampleIdx = 0;
  for (const seg of segments) {
    const count = Math.round(seg.sec * sampleRate);
    for (let i = 0; i < count; i += 1, sampleIdx += 1) {
      const val =
        seg.hz > 0 ? Math.round(16000 * Math.sin((2 * Math.PI * seg.hz * i) / sampleRate)) : 0;
      out.writeInt16LE(val, 44 + sampleIdx * 2);
    }
  }
  return out;
}

function makeStubRouter(
  handler: (input: TranscribeJobInput, callIndex: number) => Promise<string> | string,
): Pick<ModelRouter, 'run'> {
  let calls = 0;
  return {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      expect<string>(job).toBe('transcribe');
      const idx = calls;
      calls += 1;
      const text = await handler(input as TranscribeJobInput, idx);
      return {
        job,
        output: { text } as ModelRunResult<J>['output'],
        model_short_name: 'stub-transcribe',
        provider: 'stub-provider',
        latency_ms: 1,
        spend: { bucket: 'transcribe', cost_microusd: 0 },
      };
    },
  };
}

function boundaryPeakAmplitude(
  wavBytes: Uint8Array,
  info: TestWavInfo,
  edge: 'start' | 'end',
  windowMs = 40,
): number {
  const samples = Math.min(
    Math.floor((windowMs / 1000) * info.sampleRate),
    Math.floor(info.dataSize / 2),
  );
  const startSample = edge === 'start' ? 0 : Math.floor(info.dataSize / 2) - samples;
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset + info.dataOffset, info.dataSize);
  let peak = 0;
  for (let i = 0; i < samples; i += 1) {
    const abs = Math.abs(view.getInt16((startSample + i) * 2, true));
    if (abs > peak) peak = abs;
  }
  return peak;
}

// The archive never searches PATH for its speech program (V1_FIXTURE.md).
const SPEECH_PROGRAM = process.platform === 'darwin' ? '/usr/bin/say' : '/usr/bin/espeak-ng';
const TEST_SEARCH_PATH = (process.env.PATH ?? '').split(':').filter((p) => p.startsWith('/'));

function makeScratchRoot(parent: string): string {
  const root = join(parent, 'extract-scratch');
  mkdirSync(root, { recursive: true });
  return root;
}

const audioConfDirs: TempDirHandle[] = [];
afterAll(async () => {
  await Promise.all(audioConfDirs.map((h) => h.cleanup()));
});

runExtractorConformance(async ({ limits }) => {
  const scratch = await makeTempDir('olympus-l9-aconf-');
  audioConfDirs.push(scratch);
  return {
    extractor: createExtractRunner({
      limits,
      scratchRoot: makeScratchRoot(scratch.dir),
      searchPath: TEST_SEARCH_PATH,
      models: makeStubRouter(() => 'Sample conformance transcript.'),
    }),
    sampleFilename: 'sample.wav',
    sampleMimeType: 'audio/wav',
    sampleContent: makeWav(4000, 440),
  };
}, 'AudioExtractor');

describe('AudioExtractor proofs (L9)', () => {
  // Under load, one macOS speech call took over 100 seconds.
  const speechTimeoutMs = 180_000; // number-ok: per-fixture speech synthesis test budget
  const { beforeAll } = Bun.jest(import.meta.filename);
  for (const [text, lang] of [
    [PLANTED_FACTS.voiceTranscript, 'en'],
    [PLANTED_FACTS.ptVoiceTranscript, 'pt'],
    [PLANTED_FACTS.selfVoiceTranscript, 'en'],
  ] as const) {
    beforeAll(async () => {
      await withTempDir('olympus-l9-speech-', (dir) => {
        makeSpeechWav(text, lang, SPEECH_PROGRAM, dir);
      });
    }, speechTimeoutMs);
  }

  test('transcribes LH connector voice-note fixtures re-encoded to 16kHz mono inside sandbox', async () => {
    await withTempDir('olympus-l9-lh-voice-', async (dir) => {
      const outDir = join(dir, 'archive');
      generateArchive({ seed: 1, outDir, scale: 'small', speechProgram: SPEECH_PROGRAM });
      const connectorsDir = join(outDir, 'connectors');
      const files = await readdir(connectorsDir);
      const transcriptFile = files.find((f) => f.endsWith('-transcripts.json'));
      expect(transcriptFile).toBeDefined();
      const map = JSON.parse(
        await readFile(join(connectorsDir, transcriptFile!), 'utf8'),
      ) as Record<string, string | { readonly transcript: string }>;
      const entries = Object.entries(map).map(
        ([rel, val]) => [rel, typeof val === 'string' ? val : val.transcript] as const,
      );
      expect(entries.length).toBeGreaterThan(0);

      const seenCalls: TranscribeJobInput[] = [];
      let currentExpected = '';
      const extractor = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: makeStubRouter(async (input) => {
          seenCalls.push(input);
          const info = inspectCanonicalWav(new Uint8Array(await readFile(input.audio_path)));
          expect(info).not.toBeNull();
          expect(info?.sampleRate).toBe(16000);
          expect(info?.channels).toBe(1);
          expect(info?.bitsPerSample).toBe(16);
          return currentExpected;
        }),
      });

      const returnedTexts: string[] = [];
      for (const [relPath, expectedTranscript] of entries) {
        currentExpected = expectedTranscript;
        const audioPath = join(connectorsDir, relPath);
        const st = await stat(audioPath);
        const res = await extractor.extract({
          item_id: `voice-${relPath}`,
          file_path: audioPath,
          mime_type: 'audio/wav',
          filename: relPath,
          size_bytes: st.size,
        });
        expect(res.status).toBe('ready');
        if (res.status === 'ready') {
          expect(res.text).toBe(expectedTranscript);
          returnedTexts.push(res.text);
          expect(res.partial).toBe(false);
          expect(res.model_used).toBe('stub-transcribe');
        }
      }
      expect(returnedTexts).toContain(PLANTED_FACTS.voiceTranscript);
      expect(seenCalls.length).toBe(entries.length);
      expect(seenCalls[0]!.mime_type).toBe('audio/wav');
    });
  });

  test('prepares compressed Opus/OGG audio into 16kHz mono PCM WAV inside sandbox', async () => {
    const ffCheck = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    expect(ffCheck.status).toBe(0);

    await withTempDir('olympus-l9-ogg-', async (dir) => {
      const wavPath = join(dir, 'src.wav');
      const oggPath = join(dir, 'voice.ogg');
      await writeFile(wavPath, makeWav(8000, 440));
      const enc = spawnSync('ffmpeg', ['-y', '-i', wavPath, '-c:a', 'libopus', oggPath], {
        stdio: 'pipe',
      });
      expect(enc.status).toBe(0);

      let inspectedRate = 0;
      let inspectedChannels = 0;
      let inspectedBits = 0;
      const extractor = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: makeStubRouter(async (input) => {
          const info = inspectCanonicalWav(new Uint8Array(await readFile(input.audio_path)));
          expect(info).not.toBeNull();
          if (info) {
            inspectedRate = info.sampleRate;
            inspectedChannels = info.channels;
            inspectedBits = info.bitsPerSample;
          }
          return PLANTED_FACTS.voiceTranscript;
        }),
      });

      const st = await stat(oggPath);
      const res = await extractor.extract({
        item_id: 'ogg-1',
        file_path: oggPath,
        mime_type: 'audio/ogg',
        filename: 'voice.ogg',
        size_bytes: st.size,
      });
      expect(res.status).toBe('ready');
      if (res.status === 'ready') {
        expect(res.text).toBe(PLANTED_FACTS.voiceTranscript);
        expect(res.partial).toBe(false);
      }
      expect(inspectedRate).toBe(16000);
      expect(inspectedChannels).toBe(1);
      expect(inspectedBits).toBe(16);
    });
  });

  test('cuts long audio with silences at silences under AUDIO_CHUNK_MAX_SECONDS and reports progress per chunk', async () => {
    await withTempDir('olympus-l9-silence-cut-', async (dir) => {
      const wavPath = join(dir, 'long-with-silences.wav');
      const wav = makeSegmentedWav(
        [
          { sec: 3.0, hz: 440 },
          { sec: 0.6, hz: 0 },
          { sec: 3.4, hz: 520 },
          { sec: 0.6, hz: 0 },
          { sec: 3.4, hz: 660 },
        ],
        22050,
      );
      await writeFile(wavPath, wav);
      const st = await stat(wavPath);

      const inspected: { duration: number; endPeak: number; startPeak: number }[] = [];
      const progressEvents: AudioProgress[] = [];
      const extractor = createExtractRunner({
        limits: { ...DEFAULT_LIMITS, AUDIO_CHUNK_MAX_SECONDS: 5 },
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        onProgress: (p) => progressEvents.push(p),
        models: makeStubRouter(async (input, idx) => {
          const bytes = new Uint8Array(await readFile(input.audio_path));
          const info = inspectCanonicalWav(bytes);
          expect(info).not.toBeNull();
          expect(info?.sampleRate).toBe(16000);
          expect(info?.channels).toBe(1);
          expect(info?.bitsPerSample).toBe(16);
          if (info) {
            inspected.push({
              duration: info.durationSeconds,
              startPeak: boundaryPeakAmplitude(bytes, info, 'start'),
              endPeak: boundaryPeakAmplitude(bytes, info, 'end'),
            });
          }
          return `phrase-${idx + 1}`;
        }),
      });

      const res = await extractor.extract({
        item_id: 'sil-1',
        file_path: wavPath,
        mime_type: 'audio/wav',
        size_bytes: st.size,
      });
      expect(res.status).toBe('ready');
      expect(inspected.length).toBe(3);
      for (const c of inspected) expect(c.duration).toBeLessThanOrEqual(5.01);
      expect(inspected[0]!.duration).toBeGreaterThan(3.0);
      expect(inspected[0]!.duration).toBeLessThan(3.6);
      expect(inspected[0]!.duration + inspected[1]!.duration).toBeGreaterThan(7.0);
      expect(inspected[0]!.duration + inspected[1]!.duration).toBeLessThan(7.6);
      expect(inspected[0]!.endPeak).toBeLessThan(500);
      expect(inspected[1]!.startPeak).toBeLessThan(500);
      expect(inspected[1]!.endPeak).toBeLessThan(500);
      expect(inspected[2]!.startPeak).toBeLessThan(500);

      expect(progressEvents.length).toBe(3);
      expect(progressEvents.map((p) => p.completedChunks)).toEqual([1, 2, 3]);
      expect(progressEvents.every((p) => p.totalChunks === 3 && p.item_id === 'sil-1')).toBe(true);
      expect(progressEvents[0]!.cutAtSilence).toBe(true);
      expect(progressEvents[1]!.cutAtSilence).toBe(true);
      expect(progressEvents[2]!.cutAtSilence).toBe(false);

      if (res.status === 'ready') {
        expect(res.partial).toBe(false);
        expect(res.text).toBe('phrase-1\nphrase-2\nphrase-3');
        expect(res.sections).toBeUndefined();
      }
    });
  });

  test('falls back to AUDIO_CHUNK_MAX_SECONDS hard cuts when audio has no silence and counts progress per chunk', async () => {
    await withTempDir('olympus-l9-nosilence-', async (dir) => {
      const wavPath = join(dir, 'continuous.wav');
      await writeFile(wavPath, makeSegmentedWav([{ sec: 7.0, hz: 440 }]));
      const st = await stat(wavPath);

      const durations: number[] = [];
      const progressEvents: AudioProgress[] = [];
      const fullExtractor = createExtractRunner({
        limits: { ...DEFAULT_LIMITS, AUDIO_CHUNK_MAX_SECONDS: 3 },
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        onProgress: (p) => progressEvents.push(p),
        models: makeStubRouter(async (input, idx) => {
          const info = inspectCanonicalWav(new Uint8Array(await readFile(input.audio_path)));
          expect(info).not.toBeNull();
          expect(info?.sampleRate).toBe(16000);
          expect(info?.channels).toBe(1);
          if (info) durations.push(info.durationSeconds);
          return `segment-${idx + 1}`;
        }),
      });

      const fullRes = await fullExtractor.extract({
        item_id: 'nosil-1',
        file_path: wavPath,
        mime_type: 'audio/wav',
        size_bytes: st.size,
      });
      expect(fullRes.status).toBe('ready');
      expect(durations.length).toBe(3);
      expect(durations[0]!).toBeCloseTo(3, 1);
      expect(durations[1]!).toBeCloseTo(3, 1);
      expect(durations[2]!).toBeCloseTo(1, 1);
      expect(progressEvents.length).toBe(3);
      expect(progressEvents.map((p) => p.completedChunks)).toEqual([1, 2, 3]);
      expect(progressEvents.every((p) => p.cutAtSilence === false)).toBe(true);
      if (fullRes.status === 'ready') {
        expect(fullRes.partial).toBe(false);
        expect(fullRes.text).toBe('segment-1\nsegment-2\nsegment-3');
        expect(fullRes.sections).toBeUndefined();
      }
    });
  });

  test('reports partial read and completed-chunk progress when a later chunk fails transcription (P14)', async () => {
    await withTempDir('olympus-l9-partial-chunk-', async (dir) => {
      const wavPath = join(dir, 'continuous.wav');
      await writeFile(wavPath, makeSegmentedWav([{ sec: 7.0, hz: 440 }]));
      const st = await stat(wavPath);

      const partialProgress: number[] = [];
      const partialExtractor = createExtractRunner({
        limits: { ...DEFAULT_LIMITS, AUDIO_CHUNK_MAX_SECONDS: 3 },
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        onProgress: (p) => partialProgress.push(p.completedChunks),
        models: makeStubRouter((_input, idx) => {
          if (idx === 2) throw new Error('transcribe service interrupted');
          return `part-${idx + 1}`;
        }),
      });
      const partialRes = await partialExtractor.extract({
        item_id: 'nosil-partial',
        file_path: wavPath,
        mime_type: 'audio/wav',
        size_bytes: st.size,
      });
      expect(partialRes.status).toBe('ready');
      expect(partialProgress).toEqual([1, 2]);
      if (partialRes.status === 'ready') {
        expect(partialRes.partial).toBe(true);
        expect(partialRes.partial_reason).toBe('audio_chunk_failed');
        expect(partialRes.partial_reason).not.toContain('transcribe service interrupted');
        expect(partialRes.text).toBe('part-1\npart-2');
      }
    });
  });

  test('reports a WAV whose data is shorter than declared as partial (and fails if zero data bytes survive)', async () => {
    await withTempDir('olympus-l9-trunc-wav-', async (dir) => {
      const fullWav = makeWav(24000, 440);
      const truncPath = join(dir, 'truncated-100.wav');
      await writeFile(truncPath, fullWav.subarray(0, 100));

      const extractor = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: makeStubRouter(async (input) => {
          const info = inspectCanonicalWav(new Uint8Array(await readFile(input.audio_path)));
          expect(info?.sampleRate).toBe(16000);
          expect(info?.channels).toBe(1);
          return 'partial wav transcript';
        }),
      });

      const res = await extractor.extract({
        item_id: 'trunc-1',
        file_path: truncPath,
        mime_type: 'audio/wav',
        size_bytes: 100,
      });
      expect(res.status).toBe('ready');
      if (res.status === 'ready') {
        expect(res.partial).toBe(true);
        expect(res.partial_reason).toBe('audio_truncated');
        expect(res.text).toBe('partial wav transcript');
      }

      const headerOnlyPath = join(dir, 'truncated-header.wav');
      await writeFile(headerOnlyPath, fullWav.subarray(0, 44));
      const emptyTruncRes = await extractor.extract({
        item_id: 'trunc-0',
        file_path: headerOnlyPath,
        mime_type: 'audio/wav',
        size_bytes: 44,
      });
      expect(emptyTruncRes.status).toBe('failed');
      if (emptyTruncRes.status === 'failed') expect(emptyTruncRes.error).toBe('audio_truncated');
    });
  });

  test('refuses oversized, empty, and unsandboxed audio (including valid PCM WAV) without calling transcribe', async () => {
    await withTempDir('olympus-l9-audio-limits-', async (dir) => {
      let called = 0;
      const extractor = createExtractRunner({
        limits: { ...DEFAULT_LIMITS, EXTRACT_MAX_FILE_BYTES: 1024 },
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: makeStubRouter(() => {
          called += 1;
          return 'never';
        }),
      });

      const bigPath = join(dir, 'big.wav');
      await writeFile(bigPath, makeWav(4000, 440));
      const bigRes = await extractor.extract({
        item_id: 'big',
        file_path: bigPath,
        mime_type: 'audio/wav',
        size_bytes: 4044,
      });
      expect(bigRes.status).toBe('skipped');
      if (bigRes.status === 'skipped') expect(bigRes.reason).toBe('file_too_large');

      const emptyPath = join(dir, 'empty.wav');
      await writeFile(emptyPath, new Uint8Array());
      const emptyRes = await extractor.extract({
        item_id: 'empty',
        file_path: emptyPath,
        mime_type: 'audio/wav',
        size_bytes: 0,
      });
      expect(emptyRes.status).toBe('skipped');

      const validWavPath = join(dir, 'valid.wav');
      const validWav = makeWav(4000, 440);
      await writeFile(validWavPath, validWav);
      const noSandboxAudio = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        sandbox: () => ({ ok: false, reason: 'sandbox unavailable for test' }),
        models: makeStubRouter(() => {
          called += 1;
          return 'never';
        }),
      });
      const nsWavRes = await noSandboxAudio.extract({
        item_id: 'ns-wav',
        file_path: validWavPath,
        mime_type: 'audio/wav',
        size_bytes: validWav.byteLength,
      });
      expect(nsWavRes.status).toBe('failed');
      if (nsWavRes.status === 'failed') {
        expect(nsWavRes.error).toBe('sandbox_unavailable');
        expect(nsWavRes.retryable).toBe(false);
      }

      const fakeOgg = join(dir, 'clip.ogg');
      await writeFile(fakeOgg, Buffer.from('OggS-placeholder'));
      const nsOggRes = await noSandboxAudio.extract({
        item_id: 'ns-ogg',
        file_path: fakeOgg,
        mime_type: 'audio/ogg',
        size_bytes: 16,
      });
      expect(nsOggRes.status).toBe('failed');
      if (nsOggRes.status === 'failed') expect(nsOggRes.error).toBe('sandbox_unavailable');
      expect(called).toBe(0);
    });
  });
});
