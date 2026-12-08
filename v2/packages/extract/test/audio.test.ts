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
import { createAudioExtractor, parseWavHeader } from '../src/audio.ts';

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
  test('transcribes LH connector voice-note fixtures through stub ModelRouter', async () => {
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
      const extractor = createAudioExtractor({
        models: makeStubRouter((input) => {
          seenCalls.push(input);
          for (const [relPath, transcript] of entries) {
            if (input.audio_path.endsWith(relPath)) return transcript;
          }
          throw new Error(`Unexpected audio_path: ${input.audio_path}`);
        }),
      });

      for (const [relPath, expectedTranscript] of entries) {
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

  test('prepares compressed Opus/OGG audio into 16kHz mono PCM WAV inside no-network sandbox', async () => {
    const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
    if (!hasFfmpeg) return;

    await withTempDir('olympus-l9-ogg-', async (dir) => {
      const wavPath = join(dir, 'src.wav');
      const oggPath = join(dir, 'voice.ogg');
      await writeFile(wavPath, makeWav(8000, 440));
      const enc = spawnSync('ffmpeg', ['-y', '-i', wavPath, '-c:a', 'libopus', oggPath], { stdio: 'pipe' });
      expect(enc.status).toBe(0);

      let inspectedRate = 0;
      let inspectedChannels = 0;
      let inspectedBits = 0;
      const extractor = createAudioExtractor({
        models: makeStubRouter(async (input) => {
          const bytes = new Uint8Array(await readFile(input.audio_path));
          const info = parseWavHeader(bytes);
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

  test('chunks long PCM WAV on frame boundaries and reports partial read on mid-stream failure (P14)', async () => {
    await withTempDir('olympus-l9-chunk-', async (dir) => {
      const wavPath = join(dir, 'three-sec.wav');
      // makeWav uses 8000 Hz 8-bit mono -> 24000 samples = 3.0 seconds
      await writeFile(wavPath, makeWav(24000, 440));
      const st = await stat(wavPath);

      const durations: number[] = [];
      const fullExtractor = createAudioExtractor({
        chunkMaxSeconds: 1,
        models: makeStubRouter(async (input, idx) => {
          const info = parseWavHeader(new Uint8Array(await readFile(input.audio_path)));
          expect(info).not.toBeNull();
          if (info) durations.push(info.durationSeconds);
          return `segment-${idx + 1}`;
        }),
      });

      const fullRes = await fullExtractor.extract({
        item_id: 'chunk-full',
        file_path: wavPath,
        mime_type: 'audio/wav',
        size_bytes: st.size,
      });
      expect(fullRes.status).toBe('ready');
      expect(durations.length).toBe(3);
      for (const d of durations) expect(d).toBeCloseTo(1, 2);
      if (fullRes.status === 'ready') {
        expect(fullRes.partial).toBe(false);
        expect(fullRes.text).toBe('segment-1\nsegment-2\nsegment-3');
        expect(fullRes.sections?.length).toBe(3);
        expect(fullRes.sections?.[1]?.start_char).toBe(10);
        expect(fullRes.sections?.[1]?.end_char).toBe(19);
      }

      // Partial failure on chunk 3 of 3
      const partialExtractor = createAudioExtractor({
        chunkMaxSeconds: 1,
        models: makeStubRouter((_input, idx) => {
          if (idx === 2) throw new Error('transcribe service interrupted');
          return `part-${idx + 1}`;
        }),
      });
      const partialRes = await partialExtractor.extract({
        item_id: 'chunk-partial',
        file_path: wavPath,
        mime_type: 'audio/wav',
        size_bytes: st.size,
      });
      expect(partialRes.status).toBe('ready');
      if (partialRes.status === 'ready') {
        expect(partialRes.partial).toBe(true);
        expect(partialRes.partial_reason).toContain('Transcribed 2 of 3');
        expect(partialRes.text).toBe('part-1\npart-2');
      }
    });
  });

  test('refuses oversized and empty audio files cleanly without calling transcribe', async () => {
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
      expect(called).toBe(0);

      // Non-WAV audio refuses cleanly if no no-network sandbox is available
      const fakeOgg = join(dir, 'clip.ogg');
      await writeFile(fakeOgg, Buffer.from('OggS-placeholder'));
      const noSandboxAudio = createAudioExtractor({
        sandbox: () => ({ ok: false, reason: 'sandbox unavailable for test' }),
        models: makeStubRouter(() => { called += 1; return 'never'; }),
      });
      const nsRes = await noSandboxAudio.extract({ item_id: 'ns', file_path: fakeOgg, mime_type: 'audio/ogg', size_bytes: 16 });
      expect(nsRes.status).toBe('failed');
      if (nsRes.status === 'failed') expect(nsRes.error).toContain('sandbox unavailable');
      expect(called).toBe(0);
    });
  });
});
