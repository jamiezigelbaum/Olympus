// Conformance and proof tests for AudioExtractor (L9, Plan 4.2, R23, P14).
// Runs under both `bun test` and `node --test` via v2/testkit.ts.

import { spawnSync } from 'node:child_process';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelJob, ModelJobInputMap, ModelRouter, ModelRunResult, TranscribeJobInput } from '@olympus/memory-core';
import { runExtractorConformance } from '@olympus/memory-core/conformance/extractor';
import { writeConnectorFixtures } from '../../../proving-ground/archive/connector-fixtures.ts';
import { makeWav } from '../../../proving-ground/archive/formats.ts';
import { PLANTED_FACTS } from '../../../proving-ground/archive/world.ts';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { buildWavBuffer, createAudioExtractor, parseWavHeader } from '../src/audio.ts';
import type { AudioProgress, WavInfo } from '../src/audio.ts';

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

/** Synthesizes a 16-bit mono 16kHz PCM WAV from alternating tone/silence segments (hz=0 for silence). */
function makeSegmentedWav(segments: readonly { readonly sec: number; readonly hz: number }[], sampleRate = 16000): Uint8Array {
  const totalSamples = segments.reduce((acc, s) => acc + Math.round(s.sec * sampleRate), 0);
  const pcm = Buffer.alloc(totalSamples * 2);
  let sampleIdx = 0;
  for (const seg of segments) {
    const count = Math.round(seg.sec * sampleRate);
    for (let i = 0; i < count; i += 1, sampleIdx += 1) {
      const val = seg.hz > 0 ? Math.round(16000 * Math.sin((2 * Math.PI * seg.hz * i) / sampleRate)) : 0;
      pcm.writeInt16LE(val, sampleIdx * 2);
    }
  }
  const info: WavInfo = {
    audioFormat: 1, channels: 1, sampleRate, bitsPerSample: 16, blockAlign: 2, byteRate: sampleRate * 2,
    dataOffset: 44, dataSize: pcm.byteLength, declaredDataSize: pcm.byteLength, truncated: false, durationSeconds: totalSamples / sampleRate,
  };
  return buildWavBuffer(info, pcm);
}

/** Measures peak absolute 16-bit amplitude in the last/first windowMs of a 16kHz mono PCM WAV. */
function boundaryPeakAmplitude(wavBytes: Uint8Array, info: WavInfo, edge: 'start' | 'end', windowMs = 40): number {
  const samples = Math.min(Math.floor((windowMs / 1000) * info.sampleRate), Math.floor(info.dataSize / 2));
  const startSample = edge === 'start' ? 0 : Math.floor(info.dataSize / 2) - samples;
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset + info.dataOffset, info.dataSize);
  let peak = 0;
  for (let i = 0; i < samples; i += 1) {
    const abs = Math.abs(view.getInt16((startSample + i) * 2, true));
    if (abs > peak) peak = abs;
  }
  return peak;
}

runExtractorConformance(
  () => ({
    extractor: createAudioExtractor({ models: makeStubRouter(() => 'Sample conformance transcript.') }),
    sampleFilename: 'sample.wav',
    sampleMimeType: 'audio/wav',
    sampleContent: makeWav(4000, 440),
  }),
  'AudioExtractor',
);

describe('AudioExtractor proofs (L9)', () => {
  test('transcribes LH connector voice-note fixtures re-encoded to 16kHz mono inside sandbox', async () => {
    await withTempDir('olympus-l9-lh-voice-', async (dir) => {
      writeConnectorFixtures(dir);
      const connectorsDir = join(dir, 'connectors');
      const files = await readdir(connectorsDir);
      const transcriptFile = files.find((f) => f.endsWith('-transcripts.json'));
      expect(transcriptFile).toBeDefined();
      const map = JSON.parse(await readFile(join(connectorsDir, transcriptFile!), 'utf8')) as Record<string, string>;
      const entries = Object.entries(map);
      expect(entries.length).toBeGreaterThan(0);

      const seenCalls: TranscribeJobInput[] = [];
      let currentExpected = '';
      const extractor = createAudioExtractor({
        models: makeStubRouter(async (input) => {
          seenCalls.push(input);
          const info = parseWavHeader(new Uint8Array(await readFile(input.audio_path)));
          expect(info).not.toBeNull();
          expect(info?.sampleRate).toBe(16000);
          expect(info?.channels).toBe(1);
          expect(info?.bitsPerSample).toBe(16);
          return currentExpected;
        }),
      });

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
          expect(res.text).toBe(PLANTED_FACTS.voiceTranscript);
          expect(res.partial).toBe(false);
          expect(res.model_used).toBe('stub-transcribe');
        }
      }
      expect(seenCalls.length).toBe(entries.length);
      expect(seenCalls[0]!.mime_type).toBe('audio/wav');
    });
  });

  test('prepares compressed Opus/OGG audio into 16kHz mono PCM WAV inside no-network sandbox (requires ffmpeg)', async () => {
    const ffCheck = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    expect(ffCheck.status).toBe(0);

    await withTempDir('olympus-l9-ogg-', async (dir) => {
      const wavPath = join(dir, 'src.wav');
      const oggPath = join(dir, 'voice.ogg');
      await writeFile(wavPath, makeWav(8000, 440));
      const enc = spawnSync('ffmpeg', ['-y', '-i', wavPath, '-c:a', 'libopus', oggPath], { stdio: 'pipe' });
      expect(enc.status).toBe(0);

      let inspectedRate = 0, inspectedChannels = 0, inspectedBits = 0;
      const extractor = createAudioExtractor({
        models: makeStubRouter(async (input) => {
          const info = parseWavHeader(new Uint8Array(await readFile(input.audio_path)));
          expect(info).not.toBeNull();
          if (info) { inspectedRate = info.sampleRate; inspectedChannels = info.channels; inspectedBits = info.bitsPerSample; }
          return PLANTED_FACTS.voiceTranscript;
        }),
      });

      const st = await stat(oggPath);
      const res = await extractor.extract({
        item_id: 'ogg-1', file_path: oggPath, mime_type: 'audio/ogg', filename: 'voice.ogg', size_bytes: st.size,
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
      // 11.0s total: tone [0..3.0], silence [3.0..3.6], tone [3.6..7.0], silence [7.0..7.6], tone [7.6..11.0]
      // With AUDIO_CHUNK_MAX_SECONDS = 5, cuts must land inside the two silences (~3.3s and ~7.3s), never at 5.0s / 10.0s.
      const wav = makeSegmentedWav([
        { sec: 3.0, hz: 440 },
        { sec: 0.6, hz: 0 },
        { sec: 3.4, hz: 520 },
        { sec: 0.6, hz: 0 },
        { sec: 3.4, hz: 660 },
      ], 22050); // 22.05 kHz source proves re-encoding to 16 kHz mono too
      await writeFile(wavPath, wav);
      const st = await stat(wavPath);

      const inspected: { duration: number; endPeak: number; startPeak: number }[] = [];
      const progressEvents: AudioProgress[] = [];
      const extractor = createAudioExtractor({
        limits: { AUDIO_CHUNK_MAX_SECONDS: 5 },
        onProgress: (p) => progressEvents.push(p),
        models: makeStubRouter(async (input, idx) => {
          const bytes = new Uint8Array(await readFile(input.audio_path));
          const info = parseWavHeader(bytes);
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

      const res = await extractor.extract({ item_id: 'sil-1', file_path: wavPath, mime_type: 'audio/wav', size_bytes: st.size });
      expect(res.status).toBe('ready');
      expect(inspected.length).toBe(3);
      for (const c of inspected) expect(c.duration).toBeLessThanOrEqual(5.01);
      // Cut 1 landed inside [3.0, 3.6] (~3.3s), Cut 2 landed inside [7.0, 7.6] (~4.0s chunk 2)
      expect(inspected[0]!.duration).toBeGreaterThan(3.0);
      expect(inspected[0]!.duration).toBeLessThan(3.6);
      expect(inspected[0]!.duration + inspected[1]!.duration).toBeGreaterThan(7.0);
      expect(inspected[0]!.duration + inspected[1]!.duration).toBeLessThan(7.6);
      // Boundaries around the two internal cuts are silent (not mid-tone)
      expect(inspected[0]!.endPeak).toBeLessThan(500);
      expect(inspected[1]!.startPeak).toBeLessThan(500);
      expect(inspected[1]!.endPeak).toBeLessThan(500);
      expect(inspected[2]!.startPeak).toBeLessThan(500);

      // Progress reported once after each chunk
      expect(progressEvents.length).toBe(3);
      expect(progressEvents.map((p) => p.completedChunks)).toEqual([1, 2, 3]);
      expect(progressEvents.every((p) => p.totalChunks === 3 && p.item_id === 'sil-1')).toBe(true);
      expect(progressEvents[0]!.cutAtSilence).toBe(true);
      expect(progressEvents[1]!.cutAtSilence).toBe(true);
      expect(progressEvents[2]!.cutAtSilence).toBe(false);

      if (res.status === 'ready') {
        expect(res.partial).toBe(false);
        expect(res.text).toBe('phrase-1\nphrase-2\nphrase-3');
        expect(res.sections?.length).toBe(3);
      }
    });
  });

  test('falls back to AUDIO_CHUNK_MAX_SECONDS hard cuts when audio has no silence and counts progress per chunk', async () => {
    await withTempDir('olympus-l9-nosilence-', async (dir) => {
      const wavPath = join(dir, 'continuous.wav');
      // 7.0s continuous tone with zero silence; AUDIO_CHUNK_MAX_SECONDS = 3 -> 3s + 3s + 1s
      await writeFile(wavPath, makeSegmentedWav([{ sec: 7.0, hz: 440 }]));
      const st = await stat(wavPath);

      const durations: number[] = [];
      const progressEvents: AudioProgress[] = [];
      const fullExtractor = createAudioExtractor({
        limits: { AUDIO_CHUNK_MAX_SECONDS: 3 },
        onProgress: (p) => progressEvents.push(p),
        models: makeStubRouter(async (input, idx) => {
          const info = parseWavHeader(new Uint8Array(await readFile(input.audio_path)));
          expect(info).not.toBeNull();
          expect(info?.sampleRate).toBe(16000);
          expect(info?.channels).toBe(1);
          if (info) durations.push(info.durationSeconds);
          return `segment-${idx + 1}`;
        }),
      });

      const fullRes = await fullExtractor.extract({ item_id: 'nosil-1', file_path: wavPath, mime_type: 'audio/wav', size_bytes: st.size });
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
        expect(fullRes.sections?.[1]?.start_char).toBe(10);
        expect(fullRes.sections?.[1]?.end_char).toBe(19);
      }
    });
  });

  test('reports partial read and completed-chunk progress when a later chunk fails transcription (P14)', async () => {
    await withTempDir('olympus-l9-partial-chunk-', async (dir) => {
      const wavPath = join(dir, 'continuous.wav');
      await writeFile(wavPath, makeSegmentedWav([{ sec: 7.0, hz: 440 }]));
      const st = await stat(wavPath);

      const partialProgress: number[] = [];
      const partialExtractor = createAudioExtractor({
        limits: { AUDIO_CHUNK_MAX_SECONDS: 3 },
        onProgress: (p) => partialProgress.push(p.completedChunks),
        models: makeStubRouter((_input, idx) => {
          if (idx === 2) throw new Error('transcribe service interrupted');
          return `part-${idx + 1}`;
        }),
      });
      const partialRes = await partialExtractor.extract({ item_id: 'nosil-partial', file_path: wavPath, mime_type: 'audio/wav', size_bytes: st.size });
      expect(partialRes.status).toBe('ready');
      expect(partialProgress).toEqual([1, 2]);
      if (partialRes.status === 'ready') {
        expect(partialRes.partial).toBe(true);
        expect(partialRes.partial_reason).toContain('Transcribed 2 of 3');
        expect(partialRes.text).toBe('part-1\npart-2');
      }
    });
  });

  test('reports a WAV whose data is shorter than declared as partial (and fails if zero data bytes survive)', async () => {
    await withTempDir('olympus-l9-trunc-wav-', async (dir) => {
      const fullWav = makeWav(24000, 440); // declares 24,000 bytes of sample data
      const truncPath = join(dir, 'truncated-100.wav');
      await writeFile(truncPath, fullWav.subarray(0, 100)); // only 56 data bytes present

      const extractor = createAudioExtractor({
        models: makeStubRouter(async (input) => {
          const info = parseWavHeader(new Uint8Array(await readFile(input.audio_path)));
          expect(info?.sampleRate).toBe(16000);
          expect(info?.channels).toBe(1);
          return 'partial wav transcript';
        }),
      });

      const res = await extractor.extract({ item_id: 'trunc-1', file_path: truncPath, mime_type: 'audio/wav', size_bytes: 100 });
      expect(res.status).toBe('ready');
      if (res.status === 'ready') {
        expect(res.partial).toBe(true);
        expect(res.partial_reason).toContain('56 of 24000');
        expect(res.text).toBe('partial wav transcript');
      }

      // Header-only truncated WAV (0 data bytes of 24,000 declared) fails cleanly
      const headerOnlyPath = join(dir, 'truncated-header.wav');
      await writeFile(headerOnlyPath, fullWav.subarray(0, 44));
      const emptyTruncRes = await extractor.extract({ item_id: 'trunc-0', file_path: headerOnlyPath, mime_type: 'audio/wav', size_bytes: 44 });
      expect(emptyTruncRes.status).toBe('failed');
      if (emptyTruncRes.status === 'failed') expect(emptyTruncRes.error).toContain('0 of 24000');
    });
  });

  test('refuses oversized, empty, and unsandboxed audio (including valid PCM WAV) without calling transcribe', async () => {
    await withTempDir('olympus-l9-audio-limits-', async (dir) => {
      let called = 0;
      const extractor = createAudioExtractor({
        limits: { EXTRACT_MAX_FILE_BYTES: 1024 },
        models: makeStubRouter(() => { called += 1; return 'never'; }),
      });

      const bigPath = join(dir, 'big.wav');
      await writeFile(bigPath, makeWav(4000, 440));
      const bigRes = await extractor.extract({ item_id: 'big', file_path: bigPath, mime_type: 'audio/wav', size_bytes: 4044 });
      expect(bigRes.status).toBe('skipped');
      if (bigRes.status === 'skipped') expect(bigRes.reason).toContain('EXTRACT_MAX_FILE_BYTES');

      const emptyPath = join(dir, 'empty.wav');
      await writeFile(emptyPath, new Uint8Array());
      const emptyRes = await extractor.extract({ item_id: 'empty', file_path: emptyPath, mime_type: 'audio/wav', size_bytes: 0 });
      expect(emptyRes.status).toBe('skipped');

      // Valid PCM WAV MUST be refused when no no-network sandbox is available (never parsed in caller)
      const validWavPath = join(dir, 'valid.wav');
      const validWav = makeWav(4000, 440);
      await writeFile(validWavPath, validWav);
      const noSandboxAudio = createAudioExtractor({
        sandbox: () => ({ ok: false, reason: 'sandbox unavailable for test' }),
        models: makeStubRouter(() => { called += 1; return 'never'; }),
      });
      const nsWavRes = await noSandboxAudio.extract({ item_id: 'ns-wav', file_path: validWavPath, mime_type: 'audio/wav', size_bytes: validWav.byteLength });
      expect(nsWavRes.status).toBe('failed');
      if (nsWavRes.status === 'failed') {
        expect(nsWavRes.error).toContain('sandbox unavailable');
        expect(nsWavRes.retryable).toBe(false);
      }

      const fakeOgg = join(dir, 'clip.ogg');
      await writeFile(fakeOgg, Buffer.from('OggS-placeholder'));
      const nsOggRes = await noSandboxAudio.extract({ item_id: 'ns-ogg', file_path: fakeOgg, mime_type: 'audio/ogg', size_bytes: 16 });
      expect(nsOggRes.status).toBe('failed');
      if (nsOggRes.status === 'failed') expect(nsOggRes.error).toContain('sandbox unavailable');
      expect(called).toBe(0);
    });
  });
});
