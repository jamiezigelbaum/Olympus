// Must-hold tests for the P9 named exception (Plan P9, Fable 8 Dec 18:51Z & 20:09Z).
// Proves all five bounds in v2/packages/extract/ with real media fixtures and closed error codes.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ExtractRequest,
  ExtractResult,
  ModelCallOptions,
  ModelJob,
  ModelJobAssignment,
  ModelJobInputMap,
  ModelRouter,
  ModelRunResult,
  ModelSpec,
  ModelTrustKind,
  SecretScreenInput,
  SeeJobInput,
  TranscribeJobInput,
} from '@olympus/memory-core';
import { makeWav } from '../../../proving-ground/archive/formats.ts';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { buildWavBuffer, createAudioExtractor } from '../src/audio.ts';
import type { AudioProgress, WavInfo } from '../src/audio.ts';
import {
  PRE_SCREEN_ALLOWED_JOBS,
  PRE_SCREEN_SEE_INSTRUCTION,
  createExtractRunner,
  runPreScreenMediaModel,
  toRecordExtractResultInput,
} from '../src/runner.ts';
import type { PreScreenMediaCall } from '../src/runner.ts';
import { canary, taggedPng } from './fixtures/media-boundary.ts';

const FIXTURES_MODULE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'readers.ts');

function makePrepared16kWav(seconds = 0.25): Uint8Array {
  const sampleRate = 16000;
  const count = Math.round(seconds * sampleRate);
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i += 1) {
    const val = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    pcm.writeInt16LE(val, i * 2);
  }
  const info: WavInfo = {
    audioFormat: 1,
    channels: 1,
    sampleRate,
    bitsPerSample: 16,
    blockAlign: 2,
    byteRate: sampleRate * 2,
    dataOffset: 44,
    dataSize: pcm.byteLength,
    declaredDataSize: pcm.byteLength,
    truncated: false,
    durationSeconds: seconds,
  };
  return buildWavBuffer(info, pcm);
}

interface RecordedModelCall {
  readonly job: ModelJob;
  readonly input: unknown;
  readonly options: ModelCallOptions | undefined;
}

function makeInspectingRouter(opts: {
  readonly trustKind?: ModelTrustKind;
  readonly onRun?: (
    job: ModelJob,
    input: unknown,
    callOpts?: ModelCallOptions,
  ) => Promise<ModelRunResult<ModelJob>['output']> | ModelRunResult<ModelJob>['output'];
} = {}): {
  readonly router: ModelRouter;
  readonly calls: RecordedModelCall[];
  getActiveModelCalls(): number;
  listAssignmentsCalls(): number;
} {
  const trustKind = opts.trustKind ?? 'local';
  const calls: RecordedModelCall[] = [];
  let activeCalls = 0;
  let listCalls = 0;
  const spec: ModelSpec = {
    short_name: `stub-${trustKind}`,
    provider: 'stub-provider',
    provider_model_id: `stub-model-${trustKind}`,
    trust_kind: trustKind,
    trust_label: `Stub (${trustKind})`,
    capabilities: { vision: true },
  };
  const router: ModelRouter = {
    async run<J extends ModelJob>(
      job: J,
      input: ModelJobInputMap[J],
      callOpts?: ModelCallOptions,
    ): Promise<ModelRunResult<J>> {
      calls.push({ job, input, options: callOpts });
      const output = opts.onRun
        ? await opts.onRun(job, input, callOpts)
        : ({ text: `ok-${job}-${trustKind}` } as ModelRunResult<J>['output']);
      return {
        job,
        output: output as ModelRunResult<J>['output'],
        model_short_name: spec.short_name,
        provider: spec.provider,
        latency_ms: 1,
        spend: { bucket: job, cost_microusd: 0 },
      };
    },
    getActiveModel(): ModelSpec | null {
      activeCalls += 1;
      return spec;
    },
    listJobAssignments(): readonly ModelJobAssignment[] {
      listCalls += 1;
      return [{ job: 'transcribe', chain: [spec], active: spec, reason: 'test' }];
    },
  };
  return {
    router,
    calls,
    getActiveModelCalls: () => activeCalls,
    listAssignmentsCalls: () => listCalls,
  };
}

async function expectRejectsCode(fn: () => Promise<unknown>, code: string): Promise<void> {
  let caught: unknown = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).not.toBeNull();
  const msg = caught instanceof Error ? caught.message : String(caught);
  expect(msg).toBe(code);
}

describe('P9 pre-screen media exception — five must-hold bounds (L9)', () => {
  test('Bound 1: only transcribe and see meet textless media; text layers refused', async () => {
    expect([...PRE_SCREEN_ALLOWED_JOBS]).toEqual(['transcribe', 'see']);
    await withTempDir('olympus-p9-b1-', async (dir) => {
      const spy = makeInspectingRouter();
      const wavPath = join(dir, 'prepared.wav');
      const pngBytes = new Uint8Array(taggedPng());
      const txtPath = join(dir, 'doc.txt');
      const fakeWavPath = join(dir, 'masquerade.wav');
      await writeFile(wavPath, makePrepared16kWav());
      await writeFile(txtPath, 'Plain text document with a text layer.');
      await writeFile(fakeWavPath, 'This is plain text pretending to be a WAV file.');

      for (const disallowedJob of ['sort', 'answer', 'embed', 'rerank'] as const) {
        await expectRejectsCode(
          () =>
            runPreScreenMediaModel(spy.router, {
              job: disallowedJob as unknown as 'see',
              image_bytes: pngBytes,
              mime_type: 'image/png',
              hasTextLayer: false,
            }),
          'disallowed_job',
        );
      }

      await expectRejectsCode(
        () =>
          runPreScreenMediaModel(spy.router, {
            job: 'see',
            image_bytes: pngBytes,
            mime_type: 'application/pdf',
            hasTextLayer: true as unknown as false,
            scannedPage: true,
          }),
        'text_layer_present',
      );
      await expectRejectsCode(
        () =>
          runPreScreenMediaModel(spy.router, {
            job: 'transcribe',
            audio_path: wavPath,
            mime_type: 'audio/wav',
            hasTextLayer: true as unknown as false,
          }),
        'text_layer_present',
      );

      for (const badMime of [
        'text/plain',
        'text/html',
        'text/markdown',
        'application/json',
        'application/pdf',
      ]) {
        await expectRejectsCode(
          () =>
            runPreScreenMediaModel(spy.router, {
              job: 'see',
              image_bytes: pngBytes,
              mime_type: badMime,
              hasTextLayer: false,
            }),
          'unsupported_mime',
        );
      }
      await expectRejectsCode(
        () =>
          runPreScreenMediaModel(spy.router, {
            job: 'transcribe',
            audio_path: wavPath,
            mime_type: 'image/png',
            hasTextLayer: false,
          }),
        'unsupported_mime',
      );

      const audio = createAudioExtractor({ models: spy.router });
      const txtStat = await stat(txtPath);
      const skippedText = await audio.extract({
        item_id: 'txt-1',
        file_path: txtPath,
        mime_type: 'text/plain',
        filename: 'doc.txt',
        size_bytes: txtStat.size,
      });
      expect(skippedText.status).toBe('skipped');
      const fakeStat = await stat(fakeWavPath);
      const fakeRes = await audio.extract({
        item_id: 'fake-wav-1',
        file_path: fakeWavPath,
        mime_type: 'audio/wav',
        filename: 'masquerade.wav',
        size_bytes: fakeStat.size,
      });
      expect(fakeRes.status).toBe('failed');
      expect(spy.calls.length).toBe(0);

      const runner = createExtractRunner({
        readers: [
          {
            name: 'good-text',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'goodReader',
          },
        ],
      });
      const textExtracted = await runner.extract({
        item_id: 'txt-runner-1',
        file_path: txtPath,
        mime_type: 'text/plain',
        filename: 'doc.txt',
        size_bytes: txtStat.size,
      });
      expect(textExtracted.status).toBe('ready');
      if (textExtracted.status === 'ready') {
        expect(textExtracted.text).toBe('Plain text document with a text layer.');
        expect(textExtracted.model_used).toBeUndefined();
      }
      expect(spy.calls.length).toBe(0);

      const audioOk = await runPreScreenMediaModel(spy.router, {
        job: 'transcribe',
        audio_path: wavPath,
        mime_type: 'audio/wav',
        hasTextLayer: false,
      });
      expect(audioOk.text).toBe('ok-transcribe-local');
      const imgOk = await runPreScreenMediaModel(spy.router, {
        job: 'see',
        image_bytes: pngBytes,
        mime_type: 'image/png',
        hasTextLayer: false,
      });
      expect(imgOk.text).toBe('ok-see-local');
      const scanOk = await runPreScreenMediaModel(spy.router, {
        job: 'see',
        image_bytes: pngBytes,
        mime_type: 'application/pdf',
        hasTextLayer: false,
        scannedPage: true,
      });
      expect(scanOk.text).toBe('ok-see-local');
      expect(spy.calls.map((c) => c.job)).toEqual(['transcribe', 'see', 'see']);
    });
  });

  test('Bound 2: runs on configured job model across all trust kinds', async () => {
    await withTempDir('olympus-p9-b2-', async (dir) => {
      const wavPath = join(dir, 'voice.wav');
      await writeFile(wavPath, makeWav(4000, 440));
      const st = await stat(wavPath);
      const pngBytes = new Uint8Array(taggedPng());

      for (const trustKind of ['local', 'sealed_hardware', 'provider_promise'] as const) {
        const spy = makeInspectingRouter({ trustKind });
        const audio = createAudioExtractor({ models: spy.router });
        const audioRes = await audio.extract({
          item_id: `tk-${trustKind}`,
          file_path: wavPath,
          mime_type: 'audio/wav',
          filename: 'voice.wav',
          size_bytes: st.size,
        });
        expect(audioRes.status).toBe('ready');
        if (audioRes.status === 'ready') {
          expect(audioRes.model_used).toBe(`stub-${trustKind}`);
        }
        const seeRes = await runPreScreenMediaModel(spy.router, {
          job: 'see',
          image_bytes: pngBytes,
          mime_type: 'image/png',
          hasTextLayer: false,
        });
        expect(seeRes.model_used).toBe(`stub-${trustKind}`);
        expect(spy.getActiveModelCalls()).toBe(0);
        expect(spy.listAssignmentsCalls()).toBe(0);
        expect(spy.calls.length).toBe(2);
        for (const call of spy.calls) {
          const inputKeys = Object.keys(call.input as Record<string, unknown>);
          const optKeys = Object.keys((call.options ?? {}) as Record<string, unknown>);
          const forbidden = [
            'model',
            'model_short_name',
            'provider',
            'provider_model_id',
            'trust_kind',
          ];
          for (const bad of forbidden) {
            expect(inputKeys).not.toContain(bad);
            expect(optKeys).not.toContain(bad);
          }
        }
      }
    });
  });

  test('Bound 3: model receives only clean media and fixed prompt; zero metadata', async () => {
    await withTempDir('olympus-p9-b3-', async (dir) => {
      const metaMarkers = [
        'Alice',
        'Vance',
        'Executive',
        'Board',
        'Payroll',
        'Q4_Tax',
        'msg-meta-rich',
      ];
      const metaDir = join(dir, 'Alice_Vance_Executive_Board_Chat');
      await mkdir(metaDir, { recursive: true });
      const rawWavPath = join(dir, 'raw.wav');
      const taggedWavPath = join(metaDir, 'Q4_Tax_Payroll_From_Alice_Vance.wav');
      await writeFile(rawWavPath, makeWav(8000, 440));
      const tagRes = spawnSync(
        'ffmpeg',
        ['-y', '-i', rawWavPath, '-metadata', 'artist=Alice Vance', '-c:a', 'copy', taggedWavPath],
        { stdio: 'pipe' },
      );
      expect(tagRes.status).toBe(0);

      const seenAudio: { input: TranscribeJobInput; wavLatin1: string }[] = [];
      const audioSpy = makeInspectingRouter({
        onRun: async (_job, input) => {
          const tInput = input as TranscribeJobInput;
          const wavLatin1 = Buffer.from(await readFile(tInput.audio_path)).toString('latin1');
          seenAudio.push({ input: tInput, wavLatin1 });
          return { text: 'clean transcript' };
        },
      });
      const audio = createAudioExtractor({ models: audioSpy.router });
      const taggedStat = await stat(taggedWavPath);
      const richAudioReq = {
        item_id: 'msg-meta-rich-99',
        file_path: taggedWavPath,
        mime_type: 'audio/wav',
        filename: 'Q4_Tax_Payroll_From_Alice_Vance.wav',
        size_bytes: taggedStat.size,
        title: 'Q4_Tax Payroll Voice Note',
        sender: 'Alice Vance',
        chat_name: 'Executive Board Chat',
      } as ExtractRequest;
      const audioOut = await audio.extract(richAudioReq);
      expect(audioOut.status).toBe('ready');
      expect(seenAudio.length).toBe(1);
      expect(Object.keys(seenAudio[0]!.input).sort()).toEqual(['audio_path', 'mime_type']);
      for (const marker of metaMarkers) {
        expect(JSON.stringify(seenAudio[0]!.input)).not.toContain(marker);
        expect(seenAudio[0]!.wavLatin1).not.toContain(marker);
      }

      const imgPath = join(metaDir, 'Q4_Tax_Scan_From_Alice_Vance.png');
      await writeFile(imgPath, taggedPng());
      const seeSpy = makeInspectingRouter();
      const richSeeCall = {
        job: 'see',
        image_path: imgPath,
        mime_type: 'image/png',
        hasTextLayer: false,
        prompt: 'Override prompt naming Alice Vance',
        sender: 'Alice Vance',
        chat_name: 'Executive Board Chat',
      } as PreScreenMediaCall;
      const seeOut = await runPreScreenMediaModel(seeSpy.router, richSeeCall);
      expect(seeOut.text).toBe('ok-see-local');
      const sentSee = seeSpy.calls[0]!.input as SeeJobInput;
      expect(Object.keys(sentSee).sort()).toEqual(['image_bytes', 'mime_type', 'prompt']);
      expect(sentSee.prompt).toBe(PRE_SCREEN_SEE_INSTRUCTION);
      expect(sentSee.image_path).toBeUndefined();
      const sentLatin1 = Buffer.from(sentSee.image_bytes!).toString('latin1');
      for (const marker of [canary.exif, canary.gps, canary.xmp, canary.comment, canary.author]) {
        expect(sentLatin1).not.toContain(marker);
      }
    });
  });

  test('Bound 4: output never logged or left on disk; enters recordExtractResult', async () => {
    const token = 'P9_UNSCREENED_CANARY_8f4a2c19';
    const capturedLogs: string[] = [];
    const origError = console.error;
    const origLog = console.log;
    console.error = (...a) => {
      capturedLogs.push(a.map(String).join(' '));
      origError(...a);
    };
    console.log = (...a) => {
      capturedLogs.push(a.map(String).join(' '));
      origLog(...a);
    };
    try {
      await withTempDir('olympus-p9-b4-', async (dir) => {
        const wavPath = join(dir, 'sample.wav');
        await writeFile(wavPath, makeWav(8000, 440));
        const st = await stat(wavPath);
        const seenTempDirs: string[] = [];
        const progressEvents: AudioProgress[] = [];
        let callCount = 0;
        const audioSpy = makeInspectingRouter({
          onRun: async (_job, input) => {
            callCount += 1;
            const tempDir = dirname((input as TranscribeJobInput).audio_path);
            seenTempDirs.push(tempDir);
            for (const entry of await readdir(tempDir)) {
              const raw = (await readFile(join(tempDir, entry))).toString('latin1');
              expect(raw).not.toContain(token);
            }
            if (callCount === 3) {
              throw new Error(`provider echo ${token}`);
            }
            return { text: `${token}-chunk-${callCount}` };
          },
        });
        const audio = createAudioExtractor({
          models: audioSpy.router,
          limits: { AUDIO_CHUNK_MAX_SECONDS: 1 },
          onProgress: (p) => progressEvents.push(p),
        });
        const fullRes = await audio.extract({
          item_id: 'b4-full',
          file_path: wavPath,
          mime_type: 'audio/wav',
          size_bytes: st.size,
        });
        expect(fullRes.status).toBe('ready');

        const longWavPath = join(dir, 'long.wav');
        await writeFile(longWavPath, makeWav(32000, 440));
        const longSt = await stat(longWavPath);
        const partialRes = await audio.extract({
          item_id: 'b4-partial',
          file_path: longWavPath,
          mime_type: 'audio/wav',
          size_bytes: longSt.size,
        });
        expect(partialRes.status).toBe('ready');
        if (partialRes.status === 'ready') {
          expect(partialRes.partial).toBe(true);
          expect(partialRes.partial_reason).toBe('audio_chunk_failed');
          expect(partialRes.partial_reason).not.toContain(token);
        }

        const seeSpy = makeInspectingRouter({ onRun: async () => ({ text: `${token}-see` }) });
        const seeOut = await runPreScreenMediaModel(seeSpy.router, {
          job: 'see',
          image_bytes: new Uint8Array(taggedPng()),
          mime_type: 'image/png',
          hasTextLayer: false,
        });
        expect(seeOut.text).toBe(`${token}-see`);
        for (const td of seenTempDirs) {
          expect(existsSync(td)).toBe(false);
        }
        expect(JSON.stringify(progressEvents)).not.toContain(token);
        const recordInput = toRecordExtractResultInput('b4-full', fullRes);
        expect(recordInput.body_text).toContain(token);
        expect(recordInput.chunks).toBeUndefined();
        expect(recordInput.extract_error ?? '').not.toContain(token);
      });
      for (const line of capturedLogs) {
        expect(line).not.toContain(token);
      }
    } finally {
      console.error = origError;
      console.log = origLog;
    }
  });

  test('Bound 5: extracted text enters only ExtractResult.text -> body_text', async () => {
    const secretCanary = 'sk-live-secret-canary-77889900aabbccdd';
    await withTempDir('olympus-p9-b5-', async (dir) => {
      const wavPath = join(dir, 'secret-voice.wav');
      await writeFile(wavPath, makeWav(8000, 440));
      const wavSt = await stat(wavPath);
      const audioSpy = makeInspectingRouter({
        onRun: async () => ({
          text: `my token is ${secretCanary}`,
          segments: [{ start_sec: 0, end_sec: 1, text: `my token is ${secretCanary}` }],
        }),
      });
      const audioRes = await createAudioExtractor({ models: audioSpy.router }).extract({
        item_id: 'b5-audio',
        file_path: wavPath,
        mime_type: 'audio/wav',
        size_bytes: wavSt.size,
      });

      const seeSpy = makeInspectingRouter({
        onRun: async () => ({
          text: 'Ordinary receipt image.',
          extracted_text: secretCanary,
        }),
      });
      const seeOut = await runPreScreenMediaModel(seeSpy.router, {
        job: 'see',
        image_bytes: new Uint8Array(taggedPng()),
        mime_type: 'image/png',
        hasTextLayer: false,
      });
      const seeRes: ExtractResult = {
        status: 'ready',
        text: seeOut.text,
        partial: false,
        model_used: seeOut.model_used,
      };

      const txtPath = join(dir, 'secret-doc.txt');
      await writeFile(txtPath, `env=${secretCanary}`, 'utf8');
      const txtSt = await stat(txtPath);
      const runner = createExtractRunner({
        readers: [
          {
            name: 'good-text',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'goodReader',
          },
        ],
      });
      const runnerRes = await runner.extract({
        item_id: 'b5-runner',
        file_path: txtPath,
        mime_type: 'text/plain',
        size_bytes: txtSt.size,
      });

      const screenBody = (input: SecretScreenInput): boolean =>
        Boolean(input.body_text?.includes(secretCanary));
      for (const [id, res] of [
        ['b5-audio', audioRes],
        ['b5-see', seeRes],
        ['b5-runner', runnerRes],
      ] as const) {
        expect(res.status).toBe('ready');
        if (res.status !== 'ready') {
          continue;
        }
        expect(res.text).toContain(secretCanary);
        expect(res.sections).toBeUndefined();
        const { text: _screened, ...otherExtract } = res;
        expect(JSON.stringify(otherExtract)).not.toContain(secretCanary);
        const recordInput = toRecordExtractResultInput(id, res);
        expect(recordInput.body_text).toBe(res.text);
        expect(recordInput.chunks).toBeUndefined();
        const { body_text: screenedBody, ...otherRecord } = recordInput;
        expect(JSON.stringify(otherRecord)).not.toContain(secretCanary);
        expect(screenBody({ title: null, body_text: screenedBody ?? null, metadata: null })).toBe(
          true,
        );
      }
    });
  });
});
