// Must-hold tests for the P9 named exception (Plan P9, Fable ruling 8 Dec 18:51Z, Jamie 8 Dec 18:59Z).
// Proves all five bounds in v2/packages/extract/ under both `bun test` and `node --test` via v2/testkit.ts.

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
import { createAudioExtractor } from '../src/audio.ts';
import type { AudioProgress } from '../src/audio.ts';
import {
  PRE_SCREEN_ALLOWED_JOBS,
  PRE_SCREEN_SEE_INSTRUCTION,
  createExtractRunner,
  runPreScreenMediaModel,
  toRecordExtractResultInput,
} from '../src/runner.ts';
import type { PreScreenMediaCall } from '../src/runner.ts';

const FIXTURES_MODULE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'readers.ts');

interface RecordedModelCall {
  readonly job: ModelJob;
  readonly input: unknown;
  readonly options: ModelCallOptions | undefined;
}

function makeInspectingRouter(opts: {
  readonly trustKind?: ModelTrustKind;
  readonly onRun?: (job: ModelJob, input: unknown, callOpts?: ModelCallOptions) => Promise<ModelRunResult<ModelJob>['output']> | ModelRunResult<ModelJob>['output'];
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
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J], callOpts?: ModelCallOptions): Promise<ModelRunResult<J>> {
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
    getActiveModel(_job: ModelJob): ModelSpec | null {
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

async function expectRejects(fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  let caught: unknown = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).not.toBeNull();
  const msg = caught instanceof Error ? caught.message : String(caught);
  expect(msg).toMatch(pattern);
}

describe('P9 pre-screen media exception — five must-hold bounds (L9)', () => {
  test('Bound 1: only transcribe and see may meet unscreened textless media; files with a text layer never reach a model', async () => {
    expect([...PRE_SCREEN_ALLOWED_JOBS]).toEqual(['transcribe', 'see']);

    await withTempDir('olympus-p9-b1-', async (dir) => {
      const spy = makeInspectingRouter();
      const wavPath = join(dir, 'clip.wav');
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const txtPath = join(dir, 'doc.txt');
      const fakeWavTxtPath = join(dir, 'plain-text-masquerade.wav');
      await writeFile(wavPath, makeWav(4000, 440));
      await writeFile(txtPath, 'Plain text document with a text layer.');
      await writeFile(fakeWavTxtPath, 'This is plain text pretending to be a WAV file.');

      // 1a. Non-allowed jobs (sort, answer, embed, rerank) are refused before models.run.
      for (const disallowedJob of ['sort', 'answer', 'embed', 'rerank'] as const) {
        await expectRejects(
          () => runPreScreenMediaModel(spy.router, {
            job: disallowedJob as unknown as 'see',
            image_bytes: pngBytes,
            mime_type: 'image/png',
            hasTextLayer: false,
          }),
          /allows only transcribe and see/i,
        );
      }

      // 1b. Any file with a text layer (hasTextLayer !== false) is refused before models.run.
      await expectRejects(
        () => runPreScreenMediaModel(spy.router, {
          job: 'see',
          image_bytes: pngBytes,
          mime_type: 'application/pdf',
          hasTextLayer: true as unknown as false,
          scannedPage: true,
        }),
        /text layer/i,
      );
      await expectRejects(
        () => runPreScreenMediaModel(spy.router, {
          job: 'transcribe',
          audio_path: wavPath,
          mime_type: 'audio/wav',
          hasTextLayer: true as unknown as false,
        }),
        /text layer/i,
      );

      // 1c. Text-layer MIME types and non-scanned PDFs are refused even if hasTextLayer is false.
      for (const badMime of ['text/plain', 'text/html', 'text/markdown', 'application/json', 'application/pdf']) {
        await expectRejects(
          () => runPreScreenMediaModel(spy.router, {
            job: 'see',
            image_bytes: pngBytes,
            mime_type: badMime,
            hasTextLayer: false,
          }),
          /refuses MIME/i,
        );
      }
      await expectRejects(
        () => runPreScreenMediaModel(spy.router, {
          job: 'transcribe',
          audio_path: wavPath,
          mime_type: 'image/png',
          hasTextLayer: false,
        }),
        /refuses MIME/i,
      );

      // 1d. AudioExtractor skips text-layer files and fails text pretending to be audio without calling models.run.
      const audio = createAudioExtractor({ models: spy.router });
      const txtStat = await stat(txtPath);
      const skippedText = await audio.extract({
        item_id: 'txt-1', file_path: txtPath, mime_type: 'text/plain', filename: 'doc.txt', size_bytes: txtStat.size,
      });
      expect(skippedText.status).toBe('skipped');
      const fakeStat = await stat(fakeWavTxtPath);
      const fakeRes = await audio.extract({
        item_id: 'fake-wav-1', file_path: fakeWavTxtPath, mime_type: 'audio/wav', filename: 'plain-text-masquerade.wav', size_bytes: fakeStat.size,
      });
      expect(fakeRes.status).toBe('failed');
      expect(spy.calls.length).toBe(0);

      // 1e. ExtractRunner extracts text-layer files in the no-network sandbox with zero model calls.
      const runner = createExtractRunner({
        readers: [{ name: 'good-text', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'goodReader' }],
      });
      const textExtracted = await runner.extract({
        item_id: 'txt-runner-1', file_path: txtPath, mime_type: 'text/plain', filename: 'doc.txt', size_bytes: txtStat.size,
      });
      expect(textExtracted.status).toBe('ready');
      if (textExtracted.status === 'ready') {
        expect(textExtracted.text).toBe('Plain text document with a text layer.');
        expect(textExtracted.model_used).toBeUndefined();
      }
      expect(spy.calls.length).toBe(0);

      // 1f. Legitimate textless media succeeds: audio (transcribe), image (see), scanned page (see).
      const audioOk = await runPreScreenMediaModel(spy.router, { job: 'transcribe', audio_path: wavPath, mime_type: 'audio/wav', hasTextLayer: false });
      expect(audioOk.text).toBe('ok-transcribe-local');
      const imgOk = await runPreScreenMediaModel(spy.router, { job: 'see', image_bytes: pngBytes, mime_type: 'image/png', hasTextLayer: false });
      expect(imgOk.text).toBe('ok-see-local');
      const scanOk = await runPreScreenMediaModel(spy.router, { job: 'see', image_bytes: pngBytes, mime_type: 'application/pdf', hasTextLayer: false, scannedPage: true });
      expect(scanOk.text).toBe('ok-see-local');
      expect(spy.calls.map((c) => c.job)).toEqual(['transcribe', 'see', 'see']);
    });
  });

  test('Bound 2: runs on whatever secure model models.yaml sets for the job, across all trust kinds, without inspecting or choosing models', async () => {
    await withTempDir('olympus-p9-b2-', async (dir) => {
      const wavPath = join(dir, 'voice.wav');
      await writeFile(wavPath, makeWav(4000, 440));
      const st = await stat(wavPath);
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      for (const trustKind of ['local', 'sealed_hardware', 'provider_promise'] as const) {
        const spy = makeInspectingRouter({ trustKind });
        const audio = createAudioExtractor({ models: spy.router });

        const audioRes = await audio.extract({
          item_id: `tk-${trustKind}`, file_path: wavPath, mime_type: 'audio/wav', filename: 'voice.wav', size_bytes: st.size,
        });
        expect(audioRes.status).toBe('ready');
        if (audioRes.status === 'ready') expect(audioRes.model_used).toBe(`stub-${trustKind}`);

        const seeRes = await runPreScreenMediaModel(spy.router, {
          job: 'see', image_bytes: pngBytes, mime_type: 'image/png', hasTextLayer: false,
        });
        expect(seeRes.model_used).toBe(`stub-${trustKind}`);

        // Extract never calls getActiveModel / listJobAssignments and never passes model/provider/trust fields.
        expect(spy.getActiveModelCalls()).toBe(0);
        expect(spy.listAssignmentsCalls()).toBe(0);
        expect(spy.calls.length).toBe(2);
        for (const call of spy.calls) {
          const inputKeys = Object.keys(call.input as Record<string, unknown>);
          const optKeys = Object.keys((call.options ?? {}) as Record<string, unknown>);
          for (const forbidden of ['model', 'model_short_name', 'provider', 'provider_model_id', 'trust_kind']) {
            expect(inputKeys).not.toContain(forbidden);
            expect(optKeys).not.toContain(forbidden);
          }
        }
      }
    });
  });

  test('Bound 3: model receives only media and one fixed instruction; zero title, sender, chat name, filename, or container metadata', async () => {
    await withTempDir('olympus-p9-b3-', async (dir) => {
      const metaMarkers = ['Alice', 'Vance', 'Executive', 'Board', 'Payroll', 'Q4_Tax', 'msg-meta-rich'];
      const metaDir = join(dir, 'Alice_Vance_Executive_Board_Chat');
      await mkdir(metaDir, { recursive: true });

      // Build a WAV file that carries embedded RIFF LIST/INFO tags (title, artist, comment) in its bytes.
      const rawWavPath = join(dir, 'raw.wav');
      const taggedWavPath = join(metaDir, 'Q4_Tax_Payroll_From_Alice_Vance.wav');
      await writeFile(rawWavPath, makeWav(8000, 440));
      const tagRes = spawnSync(
        'ffmpeg',
        ['-y', '-i', rawWavPath, '-metadata', 'title=Q4_Tax Payroll Voice Note', '-metadata', 'artist=Alice Vance', '-metadata', 'comment=Executive Board Chat', '-c:a', 'copy', taggedWavPath],
        { stdio: 'pipe' },
      );
      expect(tagRes.status).toBe(0);
      const sourceBytesLatin1 = Buffer.from(await readFile(taggedWavPath)).toString('latin1');
      expect(sourceBytesLatin1).toContain('Alice Vance');
      expect(sourceBytesLatin1).toContain('Executive Board Chat');

      const seenAudioPayloads: { input: TranscribeJobInput; wavLatin1: string; options: ModelCallOptions | undefined }[] = [];
      const audioSpy = makeInspectingRouter({
        onRun: async (_job, input, callOpts) => {
          const tInput = input as TranscribeJobInput;
          const wavLatin1 = Buffer.from(await readFile(tInput.audio_path)).toString('latin1');
          seenAudioPayloads.push({ input: tInput, wavLatin1, options: callOpts });
          return { text: 'clean transcript' };
        },
      });
      const audio = createAudioExtractor({ models: audioSpy.router });
      const taggedStat = await stat(taggedWavPath);

      // Hand extract an item-shaped request overloaded with rich metadata fields.
      const richAudioReq = {
        item_id: 'msg-meta-rich-99',
        file_path: taggedWavPath,
        mime_type: 'audio/wav',
        filename: 'Q4_Tax_Payroll_From_Alice_Vance.wav',
        size_bytes: taggedStat.size,
        title: 'Q4_Tax Payroll Voice Note',
        sender: 'Alice Vance',
        sender_name: 'Alice Vance',
        chat_name: 'Executive Board Chat',
        conversation_title: 'Executive Board Chat',
        metadata: { sender: 'Alice Vance', chat: 'Executive Board Chat', title: 'Q4_Tax Payroll' },
        metadata_json: '{"chat":"Executive Board Chat","sender":"Alice Vance"}',
        language_hint: 'Alice Vance chat',
      } as ExtractRequest;

      const audioOut = await audio.extract(richAudioReq);
      expect(audioOut.status).toBe('ready');
      expect(seenAudioPayloads.length).toBe(1);
      const sentAudio = seenAudioPayloads[0]!;
      expect(Object.keys(sentAudio.input).sort()).toEqual(['audio_path', 'mime_type']);
      const serializedAudioCall = JSON.stringify({ input: sentAudio.input, options: sentAudio.options ?? null });
      for (const marker of metaMarkers) {
        expect(serializedAudioCall).not.toContain(marker);
        expect(sentAudio.wavLatin1).not.toContain(marker);
      }

      // Now test `see` with a metadata-laden image path and extra metadata + prompt override fields.
      const imgPath = join(metaDir, 'Q4_Tax_Scan_From_Alice_Vance.png');
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
      await writeFile(imgPath, pngBytes);
      const seeSpy = makeInspectingRouter();
      const richSeeCall = {
        job: 'see',
        image_path: imgPath,
        mime_type: 'image/png',
        hasTextLayer: false,
        prompt: 'Override prompt naming Alice Vance in Executive Board Chat',
        title: 'Q4_Tax Scan',
        sender: 'Alice Vance',
        chat_name: 'Executive Board Chat',
        conversation_title: 'Executive Board Chat',
        filename: 'Q4_Tax_Scan_From_Alice_Vance.png',
        item_id: 'msg-meta-rich-100',
        metadata: { sender: 'Alice Vance', chat: 'Executive Board Chat' },
      } as PreScreenMediaCall;

      const seeOut = await runPreScreenMediaModel(seeSpy.router, richSeeCall);
      expect(seeOut.text).toBe('ok-see-local');
      expect(seeSpy.calls.length).toBe(1);
      const sentSee = seeSpy.calls[0]!.input as SeeJobInput;
      expect(Object.keys(sentSee).sort()).toEqual(['image_bytes', 'mime_type', 'prompt']);
      expect(sentSee.prompt).toBe(PRE_SCREEN_SEE_INSTRUCTION);
      expect(sentSee.image_path).toBeUndefined();
      expect(Buffer.from(sentSee.image_bytes!).equals(Buffer.from(pngBytes))).toBe(true);
      const serializedSeeCall = JSON.stringify({ mime_type: sentSee.mime_type, prompt: sentSee.prompt, options: seeSpy.calls[0]!.options ?? null });
      for (const marker of metaMarkers) {
        expect(serializedSeeCall).not.toContain(marker);
      }
    });
  });

  test('Bound 4: output is never logged, never written outside removed sandbox temp files, and enters only recordExtractResult before chunking', async () => {
    const canary = 'P9_UNSCREENED_CANARY_8f4a2c19';
    const capturedLogs: string[] = [];
    const origLog = console.log, origInfo = console.info, origWarn = console.warn, origError = console.error, origDebug = console.debug;
    const origStdout = process.stdout.write.bind(process.stdout), origStderr = process.stderr.write.bind(process.stderr);
    const captureArgs = (...args: unknown[]): void => { capturedLogs.push(args.map((a) => String(a)).join(' ')); };
    const wrapStream = (orig: typeof process.stdout.write): typeof process.stdout.write =>
      ((chunk: unknown, ...rest: unknown[]) => {
        capturedLogs.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
        return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stdout.write;

    console.log = (...a) => { captureArgs(...a); origLog(...a); };
    console.info = (...a) => { captureArgs(...a); origInfo(...a); };
    console.warn = (...a) => { captureArgs(...a); origWarn(...a); };
    console.error = (...a) => { captureArgs(...a); origError(...a); };
    console.debug = (...a) => { captureArgs(...a); origDebug(...a); };
    process.stdout.write = wrapStream(origStdout);
    process.stderr.write = wrapStream(origStderr);

    try {
      await withTempDir('olympus-p9-b4-', async (dir) => {
        const wavPath = join(dir, 'sample.wav');
        await writeFile(wavPath, makeWav(8000, 440));
        const st = await stat(wavPath);
        const beforeDirEntries = (await readdir(dir)).sort();

        const seenTempDirs: string[] = [];
        const progressEvents: AudioProgress[] = [];
        let callCount = 0;

        const audioSpy = makeInspectingRouter({
          onRun: async (_job, input) => {
            callCount += 1;
            const audioPath = (input as TranscribeJobInput).audio_path;
            const tempDir = dirname(audioPath);
            seenTempDirs.push(tempDir);
            // Verify no file inside the temp dir holds the output canary.
            for (const entry of await readdir(tempDir)) {
              const raw = (await readFile(join(tempDir, entry))).toString('latin1');
              expect(raw).not.toContain(canary);
            }
            if (callCount === 3) throw new Error('chunk 2 provider interruption');
            return { text: `${canary}-chunk-${callCount}` };
          },
        });

        const audio = createAudioExtractor({
          models: audioSpy.router,
          limits: { AUDIO_CHUNK_MAX_SECONDS: 1 },
          onProgress: (p) => progressEvents.push(p),
        });

        // Full success path
        const fullRes = await audio.extract({ item_id: 'b4-full', file_path: wavPath, mime_type: 'audio/wav', size_bytes: st.size });
        expect(fullRes.status).toBe('ready');
        // Partial failure path (chunk 1 returns canary, chunk 2 throws)
        const longWavPath = join(dir, 'long.wav');
        await writeFile(longWavPath, makeWav(32000, 440)); // 2s at 8kHz mono 16-bit -> 2 chunks at 1s cap
        const longSt = await stat(longWavPath);
        const partialRes = await audio.extract({ item_id: 'b4-partial', file_path: longWavPath, mime_type: 'audio/wav', size_bytes: longSt.size });
        expect(partialRes.status).toBe('ready');
        if (partialRes.status === 'ready') {
          expect(partialRes.partial).toBe(true);
          expect(partialRes.partial_reason ?? '').not.toContain(canary);
        }

        // `see` path
        const seeSpy = makeInspectingRouter({ onRun: async () => ({ text: `${canary}-see` }) });
        const seeOut = await runPreScreenMediaModel(seeSpy.router, {
          job: 'see', image_bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime_type: 'image/png', hasTextLayer: false,
        });
        expect(seeOut.text).toBe(`${canary}-see`);

        // All sandbox temp dirs created during audio extraction are removed immediately after extract().
        expect(seenTempDirs.length).toBeGreaterThan(0);
        for (const td of seenTempDirs) expect(existsSync(td)).toBe(false);

        // Fixture dir has only the two source WAVs written by the test (zero output files written by extract).
        expect((await readdir(dir)).sort()).toEqual([...beforeDirEntries, 'long.wav'].sort());

        // Progress callbacks never carry the unscreened transcript.
        expect(progressEvents.length).toBeGreaterThan(0);
        expect(JSON.stringify(progressEvents)).not.toContain(canary);

        // Handoff to Store.recordExtractResult carries text only in body_text and never pre-chunks.
        const recordInput = toRecordExtractResultInput('b4-full', fullRes);
        expect(recordInput.extract_status).toBe('ready');
        expect(recordInput.body_text).toContain(canary);
        expect(recordInput.chunks).toBeUndefined();
        expect(recordInput.body_hash).toMatch(/^[a-f0-9]{64}$/);
        expect(recordInput.body_hash).not.toContain(canary);
        expect(recordInput.extract_error ?? '').not.toContain(canary);
      });

      // Zero console or stdout/stderr writes carried the unscreened canary.
      for (const line of capturedLogs) expect(line).not.toContain(canary);
    } finally {
      console.log = origLog; console.info = origInfo; console.warn = origWarn; console.error = origError; console.debug = origDebug;
      process.stdout.write = origStdout; process.stderr.write = origStderr;
    }
  });

  test('Bound 5: extracted text (including Secret canaries) is returned solely in ExtractResult.text -> RecordExtractResultInput.body_text and nowhere else', async () => {
    const secretCanary = 'sk-live-secret-canary-77889900aabbccdd';

    await withTempDir('olympus-p9-b5-', async (dir) => {
      // 5a. AudioExtractor (transcribe) — even when provider output includes segments duplicating the secret.
      const wavPath = join(dir, 'secret-voice.wav');
      await writeFile(wavPath, makeWav(8000, 440));
      const wavSt = await stat(wavPath);
      const audioSpy = makeInspectingRouter({
        onRun: async () => ({
          text: `my token is ${secretCanary}`,
          language: 'en',
          segments: [{ start_sec: 0, end_sec: 1, text: `my token is ${secretCanary}` }],
        }),
      });
      const audioRes = await createAudioExtractor({ models: audioSpy.router }).extract({
        item_id: 'b5-audio', file_path: wavPath, mime_type: 'audio/wav', size_bytes: wavSt.size,
      });

      // 5b. `see` output — even when provider output duplicates secret in extracted_text and description.
      const seeSpy = makeInspectingRouter({
        onRun: async () => ({
          text: `screenshot key ${secretCanary}`,
          extracted_text: secretCanary,
          description: `card showing ${secretCanary}`,
        }),
      });
      const seeOut = await runPreScreenMediaModel(seeSpy.router, {
        job: 'see', image_bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime_type: 'image/png', hasTextLayer: false,
      });
      const seeRes: ExtractResult = { status: 'ready', text: seeOut.text, partial: false, model_used: seeOut.model_used };

      // 5c. ExtractRunner — even when a sandboxed reader returns `sections` duplicating the secret.
      const txtPath = join(dir, 'secret-doc.txt');
      await writeFile(txtPath, `env=${secretCanary}`, 'utf8');
      const txtSt = await stat(txtPath);
      const runner = createExtractRunner({
        readers: [{ name: 'good-text', supportedMimeTypes: ['text/plain'], modulePath: FIXTURES_MODULE, exportName: 'goodReader' }],
      });
      const runnerRes = await runner.extract({
        item_id: 'b5-runner', file_path: txtPath, mime_type: 'text/plain', size_bytes: txtSt.size,
      });

      const screenBody = (input: SecretScreenInput): boolean => Boolean(input.body_text?.includes(secretCanary));

      for (const [id, res] of [['b5-audio', audioRes], ['b5-see', seeRes], ['b5-runner', runnerRes]] as const) {
        expect(res.status).toBe('ready');
        if (res.status !== 'ready') continue;
        expect(res.text).toContain(secretCanary);
        expect(res.sections).toBeUndefined();

        // Strip `text` (the one field mapped to RecordExtractResultInput.body_text) and verify canary appears nowhere else.
        const { text: _screenedText, ...otherExtractFields } = res;
        expect(JSON.stringify(otherExtractFields)).not.toContain(secretCanary);

        // Verify the Store.recordExtractResult payload carries the secret solely in `body_text` and nowhere else.
        const recordInput = toRecordExtractResultInput(id, res);
        expect(recordInput.body_text).toBe(res.text);
        expect(recordInput.chunks).toBeUndefined();
        const { body_text: screenedBody, ...otherRecordFields } = recordInput;
        expect(JSON.stringify(otherRecordFields)).not.toContain(secretCanary);
        expect(screenBody({ title: null, body_text: screenedBody ?? null, metadata: null })).toBe(true);
      }
    });
  });
});
