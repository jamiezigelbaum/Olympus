// End-to-end ingestion format torture suite, self-healing reconciler proofs,
// and `olympus doctor --ingestion` completeness verification.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  ModelCallError,
  accountHelperFolder,
  createConnectorRegistry,
  createElevatedReadScope,
  type Limits,
  type ModelJob,
  type ModelJobOutputMap,
  type ModelRouter,
  type ModelRunResult,
  type ModelSpec,
  type SortStage,
  type Store,
} from '../../packages/memory-core/src/index.ts';
import { createQueue } from '../../packages/memory-core/src/queue/index.ts';
import { createSecretScreen } from '../../packages/memory-core/src/secrets/index.ts';
import { openStore } from '../../packages/memory-core/src/store/index.ts';
import {
  createBuiltInDocumentReaders,
  createExtractRunner,
  createPdfExtractor,
} from '../../packages/extract/src/index.ts';
import { resolveToolPath } from '../../packages/extract/src/sandbox.ts';
import { startComposedEngine } from '../../packages/olympus/src/engine/main.ts';
import { formatDoctorPlain } from '../../packages/olympus/src/surfaces/cli/format.ts';
import { runCli } from '../../packages/olympus/src/surfaces/cli/main.ts';
import { test, withTempDir } from '../../testkit.ts';
import {
  makeCorruptBytes,
  makeDocx,
  makeFakeMp4,
  makeHeifStub,
  makeJpeg,
  makeMultiPagePdf,
  makePptx,
  makeScanPdf,
  makeSvgImage,
  makeValidBmp,
  makeValidGif,
  makeValidPng,
  makeValidWav,
  makeXlsx,
  makeXlsxSharedStrings,
  makeZip,
  transcodeAudioWithFfmpeg,
} from './fixtures.ts';

const SEARCH_PATH = (process.env.PATH ?? '').split(delimiter).filter((p) => isAbsolute(p));
const FFMPEG_BIN = resolveToolPath('ffmpeg', SEARCH_PATH);
const PDFTOTEXT_BIN = resolveToolPath('pdftotext', SEARCH_PATH);

const FAKE_SEE_SPEC: ModelSpec = {
  short_name: 'fake-see',
  provider: 'local',
  provider_model_id: 'fake-see',
  trust_kind: 'local',
  trust_label: 'local',
};
const FAKE_TRANSCRIBE_SPEC: ModelSpec = {
  short_name: 'fake-transcribe',
  provider: 'local',
  provider_model_id: 'fake-transcribe',
  trust_kind: 'local',
  trust_label: 'local',
};
const FAKE_EMBED_SPEC: ModelSpec = {
  short_name: 'fake-embed',
  provider: 'local',
  provider_model_id: 'fake-embed',
  trust_kind: 'local',
  trust_label: 'local',
};

interface FakeModelControls {
  seeFailWith?: () => ModelCallError;
  transcribeFailWith?: () => ModelCallError;
  seeActive?: boolean;
  transcribeActive?: boolean;
  seeCalls: number;
  transcribeCalls: number;
}

function makeFakeModels(ctrl: FakeModelControls): ModelRouter {
  return {
    async run<J extends ModelJob>(job: J): Promise<ModelRunResult<J>> {
      if (job === 'see') {
        ctrl.seeCalls += 1;
        if (ctrl.seeFailWith) throw ctrl.seeFailWith();
        return {
          job,
          output: { text: 'SEE_EXTRACTED_TEXT' } as ModelJobOutputMap[J],
          model_short_name: FAKE_SEE_SPEC.short_name,
          provider: 'local',
          latency_ms: 1,
          spend: { bucket: 'local', cost_microusd: 0 },
        };
      }
      if (job === 'transcribe') {
        ctrl.transcribeCalls += 1;
        if (ctrl.transcribeFailWith) throw ctrl.transcribeFailWith();
        return {
          job,
          output: { text: 'TRANSCRIBED_AUDIO_TEXT', duration_seconds: 1 } as ModelJobOutputMap[J],
          model_short_name: FAKE_TRANSCRIBE_SPEC.short_name,
          provider: 'local',
          latency_ms: 1,
          spend: { bucket: 'local', cost_microusd: 0 },
        };
      }
      if (job === 'embed') {
        return {
          job,
          output: { vectors: [] } as unknown as ModelJobOutputMap[J],
          model_short_name: FAKE_EMBED_SPEC.short_name,
          provider: 'local',
          latency_ms: 1,
          spend: { bucket: 'local', cost_microusd: 0 },
        };
      }
      throw new ModelCallError('Unsupported fake job', {
        kind: 'unavailable',
        provider: 'local',
        model_short_name: 'fake',
        retryable: false,
      });
    },
    getActiveModel(job) {
      if (job === 'see') return ctrl.seeActive === false ? null : FAKE_SEE_SPEC;
      if (job === 'transcribe')
        return ctrl.transcribeActive === false ? null : FAKE_TRANSCRIBE_SPEC;
      if (job === 'embed') return FAKE_EMBED_SPEC;
      return null;
    },
    listJobAssignments() {
      return [];
    },
  };
}

const NOOP_SORT: SortStage = {
  async sort(items) {
    return {
      verdicts: items.map((i) => ({
        item_id: i.item_id,
        judged_hash: i.body_hash,
        level: LEVEL_PRIVATE,
        judge_version: 'torture-1',
        model: 'fake-sort',
      })),
      undecided: [],
    };
  },
};

const EMPTY_CREDS = {
  async get() {
    return null;
  },
  async set() {},
  async delete() {},
  async listKeys() {
    return [];
  },
};

async function placeFixtureOriginal(
  store: Store,
  dataDir: string,
  accountId: string,
  itemId: string,
  bytes: Uint8Array,
): Promise<void> {
  const helperDir = accountHelperFolder(dataDir, accountId);
  const stageDir = join(helperDir, 'torture-stage');
  await mkdir(stageDir, { recursive: true });
  const fileName = `${itemId.slice(0, 16)}.bin`;
  await writeFile(join(stageDir, fileName), bytes);
  const placed = await store.placeOriginal({
    item_id: itemId,
    helper_rel: `torture-stage/${fileName}`,
  });
  assert.equal(placed, 'placed', `failed to place original for ${itemId}`);
}

async function waitForExtractIdle(
  store: Store,
  scope: ReturnType<typeof createElevatedReadScope>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const audit = await store.getIngestionAudit!(scope);
    const activePending = audit.by_status.pending - audit.parked_failure_count;
    if (activePending <= 0) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  const finalAudit = await store.getIngestionAudit!(scope);
  assert.fail(
    `Timed out waiting for extract queue to drain: ${JSON.stringify(finalAudit.by_status)}`,
  );
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test(
  'format torture matrix: every supported format extracts cleanly and every skip/failure has an explicit typed reason',
  () =>
    withTempDir('olympus-torture-matrix-', async (dataDir) => {
      const limits: Limits = Object.freeze({
        ...DEFAULT_LIMITS,
        EXTRACT_MAX_FILE_BYTES: 512 * 1024,
        WORK_MAX_ATTEMPTS: 2,
        WORK_RETRY_BASE_MS: 10,
      });
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'torture-test',
        reason: 'format-torture',
      });
      const store = await openStore(dataDir, { limits, secretScreen: createSecretScreen() });
      const ctrl: FakeModelControls = { seeCalls: 0, transcribeCalls: 0 };
      const models = makeFakeModels(ctrl);

      const acct = await store.upsertAccount({
        source: 'torture-src',
        part: 'files',
        external_account_id: 'acct-1',
        display_name: 'Torture Account',
      });
      const fullFolder = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/Full',
        name: 'Full',
        path: '/Full',
        sync_mode: 'full',
      });
      const namesOnlyParent = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/Archive',
        name: 'Archive',
        path: '/Archive',
        sync_mode: 'names_only',
      });
      const namesOnlyChild = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/Archive/Nested',
        name: 'Nested',
        path: '/Archive/Nested',
        parent_folder_id: namesOnlyParent.id,
      });

      const addLocal = async (spec: {
        extId: string;
        mediaKind: 'document' | 'image' | 'audio' | 'video';
        mime: string;
        filename: string;
        bytes: Uint8Array;
        folderIds?: readonly string[];
      }) => {
        const res = await store.upsertItem({
          account_id: acct.id,
          source: acct.source,
          part: acct.part,
          external_id: spec.extId,
          media_kind: spec.mediaKind,
          title: spec.filename,
          extract_status: 'pending',
          folder_ids: spec.folderIds ?? [fullFolder.id],
          original: {
            kind: 'local',
            mime_type: spec.mime,
            filename: spec.filename,
            size_bytes: spec.bytes.byteLength,
          },
        });
        await placeFixtureOriginal(store, dataDir, acct.id, res.item_id, spec.bytes);
        return res.item_id;
      };

      const ids: Record<string, string> = {};
      // Documents
      if (PDFTOTEXT_BIN) {
        ids.pdfText = await addLocal({
          extId: 'doc-pdf-text',
          mediaKind: 'document',
          mime: 'application/pdf',
          filename: 'report.pdf',
          bytes: makeMultiPagePdf([['ALPHA_PDF_MARKER page one'], ['BETA_PDF_MARKER page two']]),
        });
        ids.pdfScan = await addLocal({
          extId: 'doc-pdf-scan',
          mediaKind: 'document',
          mime: 'application/pdf',
          filename: 'scanned.pdf',
          bytes: makeScanPdf(),
        });
        ids.pdfCorrupt = await addLocal({
          extId: 'doc-pdf-corrupt',
          mediaKind: 'document',
          mime: 'application/pdf',
          filename: 'broken.pdf',
          bytes: makeCorruptBytes('pdf'),
        });
        ids.pdfEmpty = await addLocal({
          extId: 'doc-pdf-empty',
          mediaKind: 'document',
          mime: 'application/pdf',
          filename: 'zero.pdf',
          bytes: new Uint8Array(0),
        });
      }
      ids.docx = await addLocal({
        extId: 'doc-docx',
        mediaKind: 'document',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        filename: 'memo.docx',
        bytes: makeDocx(['DOCX_TORTURE_PARA_ONE', 'DOCX_TORTURE_PARA_TWO']),
      });
      ids.xlsxInline = await addLocal({
        extId: 'doc-xlsx-inline',
        mediaKind: 'document',
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: 'inline.xlsx',
        bytes: makeXlsx([
          ['XLSX_INLINE_HEADER', 42],
          ['XLSX_INLINE_ROW', 99],
        ]),
      });
      ids.xlsxShared = await addLocal({
        extId: 'doc-xlsx-shared',
        mediaKind: 'document',
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: 'shared.xlsx',
        bytes: makeXlsxSharedStrings(['XLSX_SHARED_CELL_ALPHA', 'XLSX_SHARED_CELL_BETA']),
      });
      ids.pptx = await addLocal({
        extId: 'doc-pptx',
        mediaKind: 'document',
        mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        filename: 'deck.pptx',
        bytes: makePptx([{ body: 'PPTX_SLIDE_BODY', notes: 'PPTX_SPEAKER_NOTE' }]),
      });
      ids.docxCorrupt = await addLocal({
        extId: 'doc-docx-corrupt',
        mediaKind: 'document',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        filename: 'broken.docx',
        bytes: makeCorruptBytes('docx'),
      });
      ids.txt = await addLocal({
        extId: 'doc-txt',
        mediaKind: 'document',
        mime: 'text/plain',
        filename: 'notes.txt',
        bytes: new TextEncoder().encode('PLAIN_TEXT_MARKER'),
      });
      ids.ndjson = await addLocal({
        extId: 'doc-ndjson',
        mediaKind: 'document',
        mime: 'application/x-ndjson',
        filename: 'events.ndjson',
        bytes: new TextEncoder().encode('{"k":"NDJSON_MARKER"}\n'),
      });
      ids.txtEmpty = await addLocal({
        extId: 'doc-txt-empty',
        mediaKind: 'document',
        mime: 'text/plain',
        filename: 'empty.txt',
        bytes: new Uint8Array(0),
      });

      // Images (sandboxed ffmpeg -> clean PNG -> see model)
      if (FFMPEG_BIN) {
        ids.png = await addLocal({
          extId: 'img-png',
          mediaKind: 'image',
          mime: 'image/png',
          filename: 'photo.png',
          bytes: makeValidPng(),
        });
        ids.jpeg = await addLocal({
          extId: 'img-jpg',
          mediaKind: 'image',
          mime: 'image/jpeg',
          filename: 'photo.jpg',
          bytes: makeJpeg('torture-jpeg'),
        });
        ids.bmp = await addLocal({
          extId: 'img-bmp',
          mediaKind: 'image',
          mime: 'image/bmp',
          filename: 'bitmap.bmp',
          bytes: makeValidBmp(),
        });
        ids.gif = await addLocal({
          extId: 'img-gif',
          mediaKind: 'image',
          mime: 'image/gif',
          filename: 'anim.gif',
          bytes: makeValidGif(),
        });
        ids.jpegCorrupt = await addLocal({
          extId: 'img-corrupt',
          mediaKind: 'image',
          mime: 'image/jpeg',
          filename: 'corrupt.jpg',
          bytes: makeCorruptBytes('jpeg'),
        });
      }
      // Unsupported image MIMEs must NEVER bypass sandbox to models.run('see')
      ids.svg = await addLocal({
        extId: 'img-svg',
        mediaKind: 'image',
        mime: 'image/svg+xml',
        filename: 'vector.svg',
        bytes: makeSvgImage(),
      });
      ids.heif = await addLocal({
        extId: 'img-heif',
        mediaKind: 'image',
        mime: 'image/heif',
        filename: 'phone.heic',
        bytes: makeHeifStub(),
      });

      // Audio (WAV + real OGG/Opus, MP3, M4A when ffmpeg is present)
      if (FFMPEG_BIN) {
        const wavBytes = makeValidWav(1);
        ids.wav = await addLocal({
          extId: 'aud-wav',
          mediaKind: 'audio',
          mime: 'audio/wav',
          filename: 'clip.wav',
          bytes: wavBytes,
        });
        const tmpWav = join(dataDir, 'synth-src.wav');
        await writeFile(tmpWav, wavBytes);
        for (const [key, fmt, mime, fn] of [
          ['ogg', 'ogg', 'audio/ogg', 'voice.ogg'],
          ['mp3', 'mp3', 'audio/mpeg', 'memo.mp3'],
          ['m4a', 'm4a', 'audio/mp4', 'note.m4a'],
        ] as const) {
          const outP = join(dataDir, `synth-${key}.${fmt}`);
          if (transcodeAudioWithFfmpeg(FFMPEG_BIN, tmpWav, outP, fmt)) {
            const bytes = new Uint8Array(await Bun.file(outP).arrayBuffer());
            ids[key] = await addLocal({
              extId: `aud-${key}`,
              mediaKind: 'audio',
              mime,
              filename: fn,
              bytes,
            });
          }
        }
        ids.oggCorrupt = await addLocal({
          extId: 'aud-corrupt',
          mediaKind: 'audio',
          mime: 'audio/ogg',
          filename: 'corrupt.ogg',
          bytes: makeCorruptBytes('ogg'),
        });
        ids.wavEmpty = await addLocal({
          extId: 'aud-empty',
          mediaKind: 'audio',
          mime: 'audio/wav',
          filename: 'zero.wav',
          bytes: new Uint8Array(0),
        });
      }

      // Unsupported media, oversized, names_only ancestor, and no-original items
      ids.video = await addLocal({
        extId: 'vid-mp4',
        mediaKind: 'video',
        mime: 'video/mp4',
        filename: 'clip.mp4',
        bytes: makeFakeMp4(),
      });
      ids.zipBin = await addLocal({
        extId: 'bin-zip',
        mediaKind: 'document',
        mime: 'application/zip',
        filename: 'bundle.zip',
        bytes: makeZip({ 'a.txt': 'hello' }),
      });
      ids.oversized = await addLocal({
        extId: 'doc-oversized',
        mediaKind: 'document',
        mime: 'text/plain',
        filename: 'huge.txt',
        bytes: new Uint8Array(limits.EXTRACT_MAX_FILE_BYTES + 1024),
      });
      ids.namesOnlyNested = await addLocal({
        extId: 'img-names-only-nested',
        mediaKind: 'image',
        mime: 'image/png',
        filename: 'archived.png',
        bytes: makeValidPng(),
        folderIds: [namesOnlyChild.id],
      });
      ids.noOrigTooLarge = (
        await store.upsertItem({
          account_id: acct.id,
          source: acct.source,
          part: acct.part,
          external_id: 'no-orig-large',
          media_kind: 'document',
          title: 'giant.pdf',
          extract_status: 'pending',
          metadata_json: JSON.stringify({ too_large: true, size_bytes: 100_000_000 }),
        })
      ).item_id;
      ids.noOrigVideo = (
        await store.upsertItem({
          account_id: acct.id,
          source: acct.source,
          part: acct.part,
          external_id: 'no-orig-vid',
          media_kind: 'video',
          title: 'movie.mov',
          extract_status: 'pending',
          metadata_json: JSON.stringify({ size_bytes: 1234 }),
        })
      ).item_id;
      ids.noOrigPlain = (
        await store.upsertItem({
          account_id: acct.id,
          source: acct.source,
          part: acct.part,
          external_id: 'no-orig-plain',
          media_kind: 'document',
          title: 'mystery.dat',
          extract_status: 'pending',
        })
      ).item_id;

      const extractors = [
        createPdfExtractor({ limits, scratchRoot: dataDir, searchPath: SEARCH_PATH }),
        createExtractRunner({
          limits,
          scratchRoot: dataDir,
          searchPath: SEARCH_PATH,
          models,
          readers: createBuiltInDocumentReaders(),
        }),
      ];
      const queue = createQueue({
        store,
        models,
        extractors,
        sortStage: NOOP_SORT,
        connectorRegistry: createConnectorRegistry([]),
        credentialStore: EMPTY_CREDS,
        limits,
        elevatedScope: scope,
        dataDir,
        installBinDir: join(dataDir, 'bin'),
        probeHostPacing: async () => ({ is_laptop: false, on_ac_power: true, idle_ms: 0 }),
      });

      await queue.start();
      try {
        await waitForExtractIdle(store, scope);
      } finally {
        await queue.stop();
      }

      const get = async (k: string) => {
        const it = await store.getItem(scope, ids[k]!);
        assert.ok(it, `missing item ${k}`);
        return it;
      };

      // Assert every format outcome
      if (ids.pdfText) {
        const pdf = await get('pdfText');
        assert.equal(pdf.extract_status, 'ready');
        assert.ok(pdf.body_text?.includes('ALPHA_PDF_MARKER'));
        const scan = await get('pdfScan');
        assert.equal(scan.extract_status, 'skipped');
        assert.equal(scan.extract_error, 'empty');
        const badPdf = await get('pdfCorrupt');
        assert.equal(badPdf.extract_status, 'failed');
        assert.equal(badPdf.extract_error, 'child_failed');
        const zeroPdf = await get('pdfEmpty');
        assert.equal(zeroPdf.extract_status, 'skipped');
        assert.equal(zeroPdf.extract_error, 'empty');
      }

      assert.equal((await get('docx')).extract_status, 'ready');
      assert.ok((await get('docx')).body_text?.includes('DOCX_TORTURE_PARA_ONE'));
      assert.equal((await get('xlsxInline')).extract_status, 'ready');
      assert.ok((await get('xlsxInline')).body_text?.includes('XLSX_INLINE_HEADER'));
      assert.ok((await get('xlsxInline')).body_text?.includes('42'));
      assert.equal((await get('xlsxShared')).extract_status, 'ready');
      assert.ok((await get('xlsxShared')).body_text?.includes('XLSX_SHARED_CELL_ALPHA'));
      assert.equal((await get('pptx')).extract_status, 'ready');
      assert.ok((await get('pptx')).body_text?.includes('PPTX_SLIDE_BODY'));
      assert.ok((await get('pptx')).body_text?.includes('PPTX_SPEAKER_NOTE'));
      assert.equal((await get('docxCorrupt')).extract_status, 'failed');
      assert.equal((await get('docxCorrupt')).extract_error, 'child_failed');
      assert.equal((await get('txt')).extract_status, 'ready');
      assert.equal((await get('ndjson')).extract_status, 'ready');
      assert.equal((await get('txtEmpty')).extract_status, 'skipped');
      assert.equal((await get('txtEmpty')).extract_error, 'empty');

      const expectedSeeCount = FFMPEG_BIN ? 4 : 0; // png, jpeg, bmp, gif (NOT svg, heif, names_only)
      assert.equal(ctrl.seeCalls, expectedSeeCount);
      if (FFMPEG_BIN) {
        for (const k of ['png', 'jpeg', 'bmp', 'gif']) {
          assert.equal((await get(k)).extract_status, 'ready', `${k} should be ready`);
        }
        assert.equal((await get('jpegCorrupt')).extract_status, 'failed');
        assert.equal((await get('jpegCorrupt')).extract_error, 'invalid_media');
        for (const k of ['wav', 'ogg', 'mp3', 'm4a']) {
          if (ids[k]) {
            assert.equal((await get(k)).extract_status, 'ready', `${k} audio should be ready`);
          }
        }
        assert.equal((await get('oggCorrupt')).extract_status, 'failed');
        assert.equal((await get('oggCorrupt')).extract_error, 'invalid_media');
        assert.equal((await get('wavEmpty')).extract_status, 'skipped');
        assert.equal((await get('wavEmpty')).extract_error, 'empty');
      }

      const heifSupported = Boolean(extractors[1]?.supports?.('image/heif', 'phone.heic'));
      assert.equal((await get('svg')).extract_status, 'skipped');
      assert.equal((await get('svg')).extract_error, 'unsupported');
      if (heifSupported) {
        // Synthetic HEIF stub has no image frames -> must fail sandbox decode, never reach see()
        assert.equal((await get('heif')).extract_status, 'failed');
        assert.equal((await get('heif')).extract_error, 'invalid_media');
      } else {
        assert.equal((await get('heif')).extract_status, 'skipped');
        assert.equal((await get('heif')).extract_error, 'unsupported');
      }
      assert.equal((await get('video')).extract_status, 'skipped');
      assert.equal((await get('video')).extract_error, 'unsupported');
      assert.equal((await get('zipBin')).extract_status, 'skipped');
      assert.equal((await get('zipBin')).extract_error, 'unsupported');
      assert.equal((await get('oversized')).extract_status, 'skipped');
      assert.equal((await get('oversized')).extract_error, 'too_large');
      assert.equal((await get('namesOnlyNested')).extract_status, 'skipped');
      assert.equal((await get('namesOnlyNested')).extract_error, 'names_only');
      assert.equal((await get('noOrigTooLarge')).extract_status, 'skipped');
      assert.equal((await get('noOrigTooLarge')).extract_error, 'too_large');
      assert.equal((await get('noOrigVideo')).extract_status, 'skipped');
      assert.equal((await get('noOrigVideo')).extract_error, 'unsupported');
      assert.equal((await get('noOrigPlain')).extract_status, 'skipped');
      assert.equal((await get('noOrigPlain')).extract_error, 'no_file');

      // Completeness audit proof
      const audit = await store.getIngestionAudit!(scope);
      assert.equal(audit.accounting_balanced, true);
      assert.equal(audit.silent_skip_count, 0);
      assert.equal(audit.skipped_with_original_unexplained_count, 0);
      assert.equal(audit.parked_failure_count, 0);
      assert.equal(audit.pending_not_in_work_owed, 0);
      assert.equal(audit.work_owed_not_pending, 0);
      await store.close();
    }),
  20_000, // child sandbox processes across full format matrix
);

test(
  'self-healing reconciler: recovers sandbox_unavailable, parked transient audio outages, v1-to-v2 gained originals, and respects requeue cap',
  () =>
    withTempDir('olympus-torture-heal-', async (dataDir) => {
      const limits: Limits = Object.freeze({
        ...DEFAULT_LIMITS,
        WORK_MAX_ATTEMPTS: 2,
        WORK_RETRY_BASE_MS: 5,
      });
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'torture-heal',
        reason: 'self-healing-test',
      });
      const store = await openStore(dataDir, { limits, secretScreen: createSecretScreen() });
      const acct = await store.upsertAccount({
        source: 'heal-src',
        part: 'messages',
        external_account_id: 'acct-heal',
        display_name: 'Heal Account',
      });
      const namesOnlyFolder = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/Archive',
        name: 'Archive',
        path: '/Archive',
        sync_mode: 'names_only',
      });

      // 1. Seed a sandbox_unavailable item (Bucket #1)
      const sbxRes = await store.upsertItem({
        account_id: acct.id,
        source: acct.source,
        part: acct.part,
        external_id: 'sbx-txt',
        media_kind: 'document',
        title: 'stuck.txt',
        extract_status: 'pending',
        original: { kind: 'local', mime_type: 'text/plain', filename: 'stuck.txt', size_bytes: 12 },
      });
      await placeFixtureOriginal(
        store,
        dataDir,
        acct.id,
        sbxRes.item_id,
        new TextEncoder().encode('RECOVERED_SBX'),
      );
      await store.recordExtractResult({
        item_id: sbxRes.item_id,
        extract_status: 'failed',
        extract_error: 'sandbox_unavailable',
      });

      // 2. Seed a v1-skipped item in a full folder AND one in a names_only folder (Bucket #3)
      const gainedFull = await store.upsertItem({
        account_id: acct.id,
        source: acct.source,
        part: acct.part,
        external_id: 'gained-full',
        media_kind: 'document',
        title: 'gained.txt',
        extract_status: 'skipped',
        extract_error: 'migrated_unextracted',
      });
      // Connector later attaches original -> write-path transitions to pending automatically!
      await store.upsertItem({
        account_id: acct.id,
        source: acct.source,
        part: acct.part,
        external_id: 'gained-full',
        media_kind: 'document',
        title: 'gained.txt',
        extract_status: 'pending',
        original: {
          kind: 'local',
          mime_type: 'text/plain',
          filename: 'gained.txt',
          size_bytes: 14,
        },
      });
      await placeFixtureOriginal(
        store,
        dataDir,
        acct.id,
        gainedFull.item_id,
        new TextEncoder().encode('GAINED_ORIG_OK'),
      );
      assert.equal((await store.getItem(scope, gainedFull.item_id))?.extract_status, 'pending');

      const gainedNamesOnly = await store.upsertItem({
        account_id: acct.id,
        source: acct.source,
        part: acct.part,
        external_id: 'gained-names-only',
        media_kind: 'document',
        title: 'archived.txt',
        folder_ids: [namesOnlyFolder.id],
        extract_status: 'pending',
        original: {
          kind: 'local',
          mime_type: 'text/plain',
          filename: 'archived.txt',
          size_bytes: 8,
        },
      });
      await placeFixtureOriginal(
        store,
        dataDir,
        acct.id,
        gainedNamesOnly.item_id,
        new TextEncoder().encode('NO_READ!'),
      );

      // 3. Seed mis-mapped `skipped` + `extract_error = 'failed'` (old toExtractErrorCode bug)
      const mismapped = await store.upsertItem({
        account_id: acct.id,
        source: acct.source,
        part: acct.part,
        external_id: 'mismapped-xlsx',
        media_kind: 'document',
        title: 'sheet.xlsx',
        extract_status: 'pending',
        original: {
          kind: 'local',
          mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          filename: 'sheet.xlsx',
          size_bytes: 200,
        },
      });
      await placeFixtureOriginal(
        store,
        dataDir,
        acct.id,
        mismapped.item_id,
        makeXlsx([['HEALED_XLSX', 7]]),
      );
      await store.recordExtractResult({
        item_id: mismapped.item_id,
        extract_status: 'skipped',
        extract_error: 'failed',
      });

      // 4. Seed an audio item that parks during a transient transcription outage (Bucket #2)
      let audioId: string | null = null;
      if (FFMPEG_BIN) {
        const wav = makeValidWav(1);
        audioId = (
          await store.upsertItem({
            account_id: acct.id,
            source: acct.source,
            part: acct.part,
            external_id: 'parked-audio',
            media_kind: 'audio',
            title: 'voice.wav',
            extract_status: 'pending',
            original: {
              kind: 'local',
              mime_type: 'audio/wav',
              filename: 'voice.wav',
              size_bytes: wav.byteLength,
            },
          })
        ).item_id;
        await placeFixtureOriginal(store, dataDir, acct.id, audioId, wav);
      }

      const ctrl: FakeModelControls = {
        seeCalls: 0,
        transcribeCalls: 0,
        transcribeFailWith: () =>
          new ModelCallError('tunnel down', {
            kind: 'unavailable',
            provider: 'local',
            model_short_name: 'fake-transcribe',
            retryable: true,
          }),
      };
      const models = makeFakeModels(ctrl);
      const extractors = [
        createExtractRunner({
          limits,
          scratchRoot: dataDir,
          searchPath: SEARCH_PATH,
          models,
          readers: createBuiltInDocumentReaders(),
        }),
      ];

      // Run 1: transcribe is failing -> audio parks with `model_unavailable`, while sbx/gained/mismapped heal!
      const q1 = createQueue({
        store,
        models,
        extractors,
        sortStage: NOOP_SORT,
        connectorRegistry: createConnectorRegistry([]),
        credentialStore: EMPTY_CREDS,
        limits,
        elevatedScope: scope,
        dataDir,
        installBinDir: join(dataDir, 'bin'),
        probeHostPacing: async () => ({ is_laptop: false, on_ac_power: true, idle_ms: 0 }),
      });
      await q1.start();
      try {
        await waitForExtractIdle(store, scope);
      } finally {
        await q1.stop();
      }

      assert.equal((await store.getItem(scope, sbxRes.item_id))?.extract_status, 'ready');
      assert.equal((await store.getItem(scope, gainedFull.item_id))?.extract_status, 'ready');
      assert.equal((await store.getItem(scope, mismapped.item_id))?.extract_status, 'ready');
      assert.equal(
        (await store.getItem(scope, gainedNamesOnly.item_id))?.extract_status,
        'skipped',
      );
      assert.equal(
        (await store.getItem(scope, gainedNamesOnly.item_id))?.extract_error,
        'names_only',
      );

      if (audioId) {
        const wfs = await store.listWorkFailures({ stage: 'extract', parked: true });
        assert.equal(wfs.length, 1);
        assert.equal(wfs[0]!.item_id, audioId);
        assert.equal(wfs[0]!.last_error, 'model_unavailable');

        // Run 2: transcribe recovers -> startup reconciler unparks and extracts it!
        ctrl.transcribeFailWith = undefined;
        const q2 = createQueue({
          store,
          models,
          extractors,
          sortStage: NOOP_SORT,
          connectorRegistry: createConnectorRegistry([]),
          credentialStore: EMPTY_CREDS,
          limits,
          elevatedScope: scope,
          dataDir,
          installBinDir: join(dataDir, 'bin'),
        });
        await q2.start();
        try {
          await waitForExtractIdle(store, scope);
        } finally {
          await q2.stop();
        }
        assert.equal((await store.getItem(scope, audioId))?.extract_status, 'ready');
      }

      // 5. Verify termination bound: item that always fails parks & stops auto-unparking after cap on same version
      const doomed = (
        await store.upsertItem({
          account_id: acct.id,
          source: acct.source,
          part: acct.part,
          external_id: 'doomed-item',
          media_kind: 'document',
          title: 'doomed.txt',
          extract_status: 'pending',
          original: {
            kind: 'local',
            mime_type: 'text/plain',
            filename: 'doomed.txt',
            size_bytes: 5,
          },
        })
      ).item_id;
      for (let i = 0; i < 3; i += 1) {
        await store.recordWorkFailure({
          item_id: doomed,
          stage: 'extract',
          error: 'provider_error',
          now_ms: Date.now(),
        });
      }
      const sameVer = 'extract-v2:fixed-test-ver';
      let unparkedTotal = 0;
      for (let round = 0; round < 5; round += 1) {
        const rec = await store.reconcileIngestion!({
          extractor_version: sameVer,
          now_ms: Date.now(),
          sandbox_available: true,
          transcribe_available: true,
          see_available: true,
        });
        unparkedTotal += rec.parked_unparked;
        if (rec.parked_unparked > 0) {
          for (let a = 0; a < limits.WORK_MAX_ATTEMPTS; a += 1) {
            await store.recordWorkFailure({
              item_id: doomed,
              stage: 'extract',
              error: 'provider_error',
              now_ms: Date.now(),
            });
          }
        }
      }
      assert.equal(unparkedTotal, 3, 'reconciler must cap auto-unpark at 3 per extractor_version');
      // Bumping extractor_version grants a fresh healing window!
      const onBump = await store.reconcileIngestion!({
        extractor_version: 'extract-v2:bumped-ver',
        now_ms: Date.now(),
        sandbox_available: true,
        transcribe_available: true,
        see_available: true,
      });
      assert.equal(onBump.parked_unparked, 1);

      await store.close();
    }),
  20_000, // child sandbox processes across self-healing rounds
);

test(
  'olympus doctor --ingestion and --fix report completeness audit over /v1/manage without leaking content',
  () =>
    withTempDir('olympus-torture-doctor-', async (dataDir) => {
      const secretTitle = 'TOP_SECRET_PRIVATE_TITLE_XYZ_987';
      const seedStore = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const acct = await seedStore.upsertAccount({
        source: 'dropbox',
        part: 'files',
        external_account_id: 'cli-e2e-acct',
        display_name: 'CLI E2E',
      });
      const fSkip = await seedStore.upsertFolder({
        account_id: acct.id,
        external_id: '/JunkDump',
        name: 'JunkDump',
        path: '/JunkDump',
      });
      await seedStore.upsertItem({
        account_id: acct.id,
        source: 'dropbox',
        part: 'files',
        external_id: 'cli-skip-1',
        folder_ids: [fSkip.id],
        media_kind: 'document',
        title: secretTitle,
        extract_status: 'skipped',
        extract_error: 'no_file',
      });
      await seedStore.close();

      const ctrl: FakeModelControls = { seeCalls: 0, transcribeCalls: 0 };
      const port = await allocateFreePort();
      const engine = await startComposedEngine({
        dataDir,
        host: '127.0.0.1',
        port,
        searchPath: SEARCH_PATH,
        connectors: [],
        createModels: async () => makeFakeModels(ctrl),
        installSignalHandlers: false,
      });
      try {
        // Seed one account + item via /v1/ingest or store? Use engine token + CLI surface!
        const cliToken = await engine.tokens.issue({ surface: 'cli', label: 'test-cli' });
        const { createCliSurfaceClient } = await import(
          '../../packages/olympus/src/surfaces/cli/main.ts'
        );
        const client = createCliSurfaceClient({
          baseUrl: engine.url,
          token: cliToken.token,
        });

        const resJson = await runCli(['doctor', '--ingestion', '--json'], { client });
        assert.equal(resJson.exitCode, 0, resJson.stderr);
        const parsed = JSON.parse(resJson.stdout) as {
          action: string;
          checks: readonly { name: string; status: string; message: string }[];
          ingestion?: {
            accounting_balanced: boolean;
            silent_skip_count: number;
            extractors: readonly { name: string }[];
          };
        };
        assert.equal(parsed.action, 'doctor');
        assert.ok(parsed.ingestion, 'doctor --ingestion must attach ingestion report');
        assert.equal(parsed.ingestion.accounting_balanced, true);
        assert.equal(parsed.ingestion.silent_skip_count, 0);
        assert.ok(parsed.ingestion.extractors.length >= 2);
        assert.ok(parsed.checks.some((c) => c.name === 'ingestion.accounting'));
        assert.ok(parsed.checks.some((c) => c.name === 'ingestion.silent_skips'));
        assert.ok(parsed.checks.some((c) => c.name === 'ingestion.queue_consistency'));
        assert.ok(!resJson.stdout.includes(secretTitle));

        const resFix = await runCli(['doctor', '--ingestion', '--fix'], { client });
        assert.equal(resFix.exitCode, 0, resFix.stderr);
        assert.ok(resFix.stdout.includes('Ingestion audit'));
        assert.ok(resFix.stdout.includes('ingestion.reconciler'));
        assert.ok(formatDoctorPlain(parsed as never).includes('Ingestion audit'));

        // Exercise `folder-mode` and `prune` over /v1/manage on the seeded folder + item.
        const setMode = await runCli(['folder-mode', '/JunkDump', 'skip', '--source', 'dropbox'], {
          client,
        });
        assert.equal(setMode.exitCode, 0, setMode.stderr);
        assert.ok(setMode.stdout.includes('skip'));

        const dryPrune = await runCli(['prune', '--source', 'dropbox', '--dry-run', '--json'], {
          client,
        });
        assert.equal(dryPrune.exitCode, 0, dryPrune.stderr);
        const dryParsed = JSON.parse(dryPrune.stdout) as {
          detail?: { matched_skipped_folder_items: number; deleted_items: number };
        };
        assert.equal(dryParsed.detail?.matched_skipped_folder_items, 1);
        assert.equal(dryParsed.detail?.deleted_items, 0);

        const realPrune = await runCli(['prune', '--source', 'dropbox', '--json'], { client });
        assert.equal(realPrune.exitCode, 0, realPrune.stderr);
        const realParsed = JSON.parse(realPrune.stdout) as { detail?: { deleted_items: number } };
        assert.equal(realParsed.detail?.deleted_items, 1);
      } finally {
        await engine.stop();
      }
    }),
  20_000, // starts composed engine daemon for CLI doctor --ingestion E2E
);
