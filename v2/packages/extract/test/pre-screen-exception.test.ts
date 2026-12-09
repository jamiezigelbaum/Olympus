// Must-hold tests for the P9 named exception (Plan P9, Walls 1-3).
// Proves all five bounds through the unified createExtractRunner with real media fixtures.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExtractRunner } from '@olympus/extract';
import type { AudioProgress } from '@olympus/extract';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type {
  ExtractRequest,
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
import { makeMultiPagePdf } from '../../../proving-ground/archive/formats.ts';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { toRecordExtractResultInput } from '../src/boundary.ts';
import { canary, makeWav, taggedPng } from './fixtures/media-boundary.ts';

const TEST_SEARCH_PATH = (process.env.PATH ?? '').split(':').filter((p) => p.startsWith('/'));

function makeScratchRoot(parent: string): string {
  const root = join(parent, 'extract-scratch');
  mkdirSync(root, { recursive: true });
  return root;
}

const FIXTURES_MODULE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'readers.ts');
const EXPECTED_SEE_INSTRUCTION =
  'Transcribe all visible text verbatim and describe the image factually.';

interface RecordedModelCall {
  readonly job: ModelJob;
  readonly input: unknown;
  readonly options: ModelCallOptions | undefined;
}

function makeInspectingRouter(
  opts: {
    readonly trustKind?: ModelTrustKind;
    readonly onRun?: (
      job: ModelJob,
      input: unknown,
      callOpts?: ModelCallOptions,
    ) => Promise<ModelRunResult<ModelJob>['output']> | ModelRunResult<ModelJob>['output'];
  } = {},
) {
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

describe('P9 pre-screen media exception — five must-hold bounds (L9)', () => {
  test('Bound 1: only transcribe and see meet textless media; text and PDFs never reach a model', async () => {
    await withTempDir('olympus-p9-b1-', async (dir) => {
      const spy = makeInspectingRouter();
      const wavPath = join(dir, 'voice.wav');
      const pngPath = join(dir, 'photo.png');
      const pdfPath = join(dir, 'doc.pdf');
      const txtPath = join(dir, 'doc.txt');
      const fakeWavPath = join(dir, 'masquerade.wav');
      const fakePngPath = join(dir, 'masquerade.png');
      await writeFile(wavPath, makeWav(4000, 440));
      await writeFile(pngPath, taggedPng());
      await writeFile(pdfPath, makeMultiPagePdf([['Selectable PDF text']]));
      await writeFile(txtPath, 'Plain text document with a text layer.');
      await writeFile(fakeWavPath, 'This is plain text pretending to be a WAV file.');
      await writeFile(fakePngPath, makeMultiPagePdf([['PDF masquerading as PNG']]));

      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: spy.router,
        readers: [
          {
            name: 'good-text',
            supportedMimeTypes: ['text/plain'],
            modulePath: FIXTURES_MODULE,
            exportName: 'goodReader',
          },
        ],
      });

      // PDF never reaches a model in L9 (Wall 2).
      const pdfStat = await stat(pdfPath);
      const pdfRes = await runner.extract({
        item_id: 'pdf-1',
        file_path: pdfPath,
        mime_type: 'application/pdf',
        filename: 'doc.pdf',
        size_bytes: pdfStat.size,
      });
      expect(pdfRes.status).toBe('skipped');

      // Masquerading text/PDF labelled as audio or image are refused before any model call.
      const fakeWavStat = await stat(fakeWavPath);
      const fakeWavRes = await runner.extract({
        item_id: 'fake-wav-1',
        file_path: fakeWavPath,
        mime_type: 'audio/wav',
        filename: 'masquerade.wav',
        size_bytes: fakeWavStat.size,
      });
      expect(fakeWavRes.status).toBe('failed');

      const fakePngStat = await stat(fakePngPath);
      const fakePngRes = await runner.extract({
        item_id: 'fake-png-1',
        file_path: fakePngPath,
        mime_type: 'image/png',
        filename: 'masquerade.png',
        size_bytes: fakePngStat.size,
      });
      expect(fakePngRes.status).toBe('failed');

      // Text files route to the sandboxed text reader without calling any model.
      const txtStat = await stat(txtPath);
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

      // Valid audio and image files call transcribe and see after sandboxed decode+encode.
      const wavStat = await stat(wavPath);
      const audioOk = await runner.extract({
        item_id: 'aud-1',
        file_path: wavPath,
        mime_type: 'audio/wav',
        filename: 'voice.wav',
        size_bytes: wavStat.size,
      });
      expect(audioOk.status).toBe('ready');
      if (audioOk.status === 'ready') expect(audioOk.text).toBe('ok-transcribe-local');

      const pngStat = await stat(pngPath);
      const imgOk = await runner.extract({
        item_id: 'img-1',
        file_path: pngPath,
        mime_type: 'image/png',
        filename: 'photo.png',
        size_bytes: pngStat.size,
      });
      expect(imgOk.status).toBe('ready');
      if (imgOk.status === 'ready') expect(imgOk.text).toBe('ok-see-local');
      expect(spy.calls.map((c) => c.job)).toEqual(['transcribe', 'see']);
    });
  });

  test('Bound 2: runs on configured job model across all trust kinds', async () => {
    await withTempDir('olympus-p9-b2-', async (dir) => {
      const wavPath = join(dir, 'voice.wav');
      const pngPath = join(dir, 'photo.png');
      await writeFile(wavPath, makeWav(4000, 440));
      await writeFile(pngPath, taggedPng());
      const wavSt = await stat(wavPath);
      const pngSt = await stat(pngPath);

      for (const trustKind of ['local', 'sealed_hardware', 'provider_promise'] as const) {
        const spy = makeInspectingRouter({ trustKind });
        const extractor = createExtractRunner({
          limits: DEFAULT_LIMITS,
          scratchRoot: makeScratchRoot(dir),
          searchPath: TEST_SEARCH_PATH,
          models: spy.router,
        });
        const audioRes = await extractor.extract({
          item_id: `tk-a-${trustKind}`,
          file_path: wavPath,
          mime_type: 'audio/wav',
          filename: 'voice.wav',
          size_bytes: wavSt.size,
        });
        expect(audioRes.status).toBe('ready');
        if (audioRes.status === 'ready') expect(audioRes.model_used).toBe(`stub-${trustKind}`);

        const seeRes = await extractor.extract({
          item_id: `tk-i-${trustKind}`,
          file_path: pngPath,
          mime_type: 'image/png',
          filename: 'photo.png',
          size_bytes: pngSt.size,
        });
        expect(seeRes.status).toBe('ready');
        if (seeRes.status === 'ready') expect(seeRes.model_used).toBe(`stub-${trustKind}`);

        expect(spy.getActiveModelCalls()).toBe(0);
        expect(spy.listAssignmentsCalls()).toBe(0);
        expect(spy.calls.length).toBe(2);
        for (const call of spy.calls) {
          const inputKeys = Object.keys(call.input as Record<string, unknown>);
          const optKeys = Object.keys((call.options ?? {}) as Record<string, unknown>);
          for (const bad of [
            'model',
            'model_short_name',
            'provider',
            'provider_model_id',
            'trust_kind',
          ]) {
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
      const extractor = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: audioSpy.router,
      });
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
      const audioOut = await extractor.extract(richAudioReq);
      expect(audioOut.status).toBe('ready');
      expect(seenAudio.length).toBe(1);
      expect(Object.keys(seenAudio[0]!.input).sort()).toEqual(['audio_path', 'mime_type']);
      for (const marker of metaMarkers) {
        expect(JSON.stringify(seenAudio[0]!.input)).not.toContain(marker);
        expect(seenAudio[0]!.wavLatin1).not.toContain(marker);
      }

      const imgPath = join(metaDir, 'Q4_Tax_Scan_From_Alice_Vance.png');
      await writeFile(imgPath, taggedPng());
      const imgStat = await stat(imgPath);
      const seeSpy = makeInspectingRouter();
      const seeExtractor = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: seeSpy.router,
      });
      const seeOut = await seeExtractor.extract({
        item_id: 'msg-meta-rich-100',
        file_path: imgPath,
        mime_type: 'image/png',
        filename: 'Q4_Tax_Scan_From_Alice_Vance.png',
        size_bytes: imgStat.size,
      });
      expect(seeOut.status).toBe('ready');
      if (seeOut.status === 'ready') expect(seeOut.text).toBe('ok-see-local');
      const sentSee = seeSpy.calls[0]!.input as SeeJobInput;
      expect(Object.keys(sentSee).sort()).toEqual(['image_bytes', 'mime_type', 'prompt']);
      expect(sentSee.prompt).toBe(EXPECTED_SEE_INSTRUCTION);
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
        const audio = createExtractRunner({
          models: audioSpy.router,
          scratchRoot: makeScratchRoot(dir),
          searchPath: TEST_SEARCH_PATH,
          limits: { ...DEFAULT_LIMITS, AUDIO_CHUNK_MAX_SECONDS: 1 },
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

        const pngPath = join(dir, 'pic.png');
        await writeFile(pngPath, taggedPng());
        const pngSt = await stat(pngPath);
        const seeSpy = makeInspectingRouter({ onRun: async () => ({ text: `${token}-see` }) });
        const seeOut = await createExtractRunner({
          limits: DEFAULT_LIMITS,
          scratchRoot: makeScratchRoot(dir),
          searchPath: TEST_SEARCH_PATH,
          models: seeSpy.router,
        }).extract({
          item_id: 'b4-see',
          file_path: pngPath,
          mime_type: 'image/png',
          size_bytes: pngSt.size,
        });
        expect(seeOut.status).toBe('ready');
        if (seeOut.status === 'ready') expect(seeOut.text).toBe(`${token}-see`);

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
      const audioRes = await createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: audioSpy.router,
      }).extract({
        item_id: 'b5-audio',
        file_path: wavPath,
        mime_type: 'audio/wav',
        size_bytes: wavSt.size,
      });

      const pngPath = join(dir, 'secret-receipt.png');
      await writeFile(pngPath, taggedPng());
      const pngSt = await stat(pngPath);
      const seeSpy = makeInspectingRouter({
        onRun: async () => ({
          text: 'Ordinary receipt image.',
          extracted_text: secretCanary,
        }),
      });
      const seeRes = await createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
        models: seeSpy.router,
      }).extract({
        item_id: 'b5-see',
        file_path: pngPath,
        mime_type: 'image/png',
        size_bytes: pngSt.size,
      });

      const txtPath = join(dir, 'secret-doc.txt');
      await writeFile(txtPath, `env=${secretCanary}`, 'utf8');
      const txtSt = await stat(txtPath);
      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot: makeScratchRoot(dir),
        searchPath: TEST_SEARCH_PATH,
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
        if (res.status !== 'ready') continue;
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
