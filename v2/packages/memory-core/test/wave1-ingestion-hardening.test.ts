import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createConnectorRegistry,
  createElevatedReadScope,
  type Connector,
  type CredentialStore,
  type Extractor,
  type ModelRouter,
  type SortStage,
  type SourceDescriptor,
} from '../src/index.ts';
import { fetchOriginalForItemDetailed } from '../src/connectors/fetch-original.ts';
import { createConnectorHttp } from '../src/connectors/http.ts';
import { commitNormalizedBatch } from '../src/connectors/ingest.ts';
import { oauthAccessKey, oauthRefreshKey } from '../src/connectors/oauth.ts';
import { createQueue } from '../src/queue/index.ts';
import { createSecretScreen } from '../src/secrets/index.ts';
import { openStore } from '../src/store/index.ts';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';

function makeMemoryCreds(): CredentialStore {
  const map = new Map<
    string,
    { key: string; secret: string; metadata?: Record<string, unknown>; updated_at: number }
  >();
  return {
    get: async (k) => map.get(k) ?? null,
    set: async (k, secret, metadata) => {
      map.set(k, {
        key: k,
        secret,
        metadata: metadata as Record<string, unknown> | undefined,
        updated_at: Date.now(),
      });
    },
    delete: async (k) => map.delete(k),
    listKeys: async () => [...map.keys()],
    withRefreshLock: async (_id, fn) => fn(),
  };
}

const NOOP_MODELS: ModelRouter = {
  run: async () => {
    throw new Error('models.run should not be called');
  },
  getActiveModel: () => null,
  listJobAssignments: () => [],
};

const NOOP_SORT: SortStage = {
  sort: async (items) => ({
    verdicts: items.map((i) => ({
      item_id: i.item_id,
      judged_hash: i.body_hash,
      level: LEVEL_PRIVATE,
      model: 'stub',
      judge_version: 'v1',
      reason: 'stub',
    })),
    undecided: [],
  }),
};

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('Wave 1 ingestion hardening', () => {
  test('fast document extraction is not head-of-line blocked by a stalled image in the media lane', async () => {
    await withTempDir('olympus-w1-lanes-', async (root) => {
      const dataDir = join(root, 'data');
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-w1-lanes',
        reason: 'verify-lane-isolation',
      });
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const descriptor: SourceDescriptor = {
        sourceId: 'cloud-files',
        displayName: 'Cloud Files',
        logoSvg: '<svg></svg>',
        auth: { kind: 'none' },
        capabilities: {
          folders: true,
          conversations: false,
          labels: false,
          senders: false,
          media: true,
          children: false,
        },
        ruleGroupings: ['source', 'account', 'folder', 'item'],
        parts: [
          {
            partId: 'files',
            displayName: 'Files',
            recordKind: 'document',
            freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
            costModel: { kind: 'free' },
          },
        ],
      };
      const connector: Connector = {
        descriptor,
        sync: async () => ({ outcome: 'ok', items_emitted: 0 }),
        fetchOriginal: async (_ctx, target) => ({
          bytes: new TextEncoder().encode(`BODY:${target.external_id}`),
          mime_type: target.media_kind === 'image' ? 'image/png' : 'application/pdf',
          filename: target.title ?? target.external_id,
        }),
      };

      let releaseImage!: () => void;
      const imageStarted = new Promise<void>((resolveStart) => {
        // resolved when image extractor begins
        void resolveStart;
      });
      void imageStarted;
      let imageInFlight = false;
      const imageHold = new Promise<void>((resolve) => {
        releaseImage = resolve;
      });

      const slowImageExtractor: Extractor = {
        name: 'slow-image',
        supportedMimeTypes: ['image/png'],
        supports: (mime) => mime === 'image/png',
        extract: async (req) => {
          imageInFlight = true;
          await Promise.race([
            imageHold,
            new Promise<void>((resolve) => req.signal?.addEventListener('abort', () => resolve())),
          ]);
          return { status: 'ready', text: 'image-desc', partial: false };
        },
      };
      const fastPdfExtractor: Extractor = {
        name: 'fast-pdf',
        supportedMimeTypes: ['application/pdf'],
        supports: (mime) => mime === 'application/pdf',
        extract: async (req) => ({
          status: 'ready',
          text: await readFile(req.file_path, 'utf8'),
          partial: false,
        }),
      };

      const queue = createQueue({
        store,
        models: NOOP_MODELS,
        extractors: [slowImageExtractor, fastPdfExtractor],
        sortStage: NOOP_SORT,
        connectorRegistry: createConnectorRegistry([descriptor]),
        connectors: [connector],
        credentialStore: makeMemoryCreds(),
        limits: DEFAULT_LIMITS,
        elevatedScope: scope,
        dataDir,
      });

      try {
        const acct = await store.upsertAccount({
          source: 'cloud-files',
          part: 'files',
          external_account_id: 'acct-1',
          display_name: 'Cloud Files',
          status: 'active',
        });
        // Newer image (sits ahead in sort_ts DESC) + older PDF behind it.
        const img = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'newer-img',
          media_kind: 'image',
          title: 'logo.png',
          authored_at: 2_000_000,
          extract_status: 'pending',
        });
        const pdf = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'older-pdf',
          media_kind: 'document',
          title: 'notes.pdf',
          authored_at: 1_000_000,
          extract_status: 'pending',
        });

        await queue.start();
        await waitFor(
          async () => (await store.getItem(scope, pdf.item_id))?.extract_status === 'ready',
        );
        // PDF finished even while image is still stalled!
        const pdfRow = await store.getItem(scope, pdf.item_id);
        expect(pdfRow?.extract_status).toBe('ready');
        expect(pdfRow?.body_text).toBe('BODY:older-pdf');
        expect(imageInFlight).toBe(true);
        expect((await store.getItem(scope, img.item_id))?.extract_status).toBe('pending');

        releaseImage();
        await waitFor(
          async () => (await store.getItem(scope, img.item_id))?.extract_status === 'ready',
        );
        expect((await store.getItem(scope, img.item_id))?.body_text).toBe('image-desc');
      } finally {
        releaseImage();
        await queue.stop();
        await store.close();
      }
    });
  });

  test('write-path preserves extracted text on metadata re-upsert, re-extracts on revision change, skips empty-string embed, and cascades parent delete', async () => {
    await withTempDir('olympus-w1-write-', async (dataDir) => {
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-w1-write',
        reason: 'verify-write-invariants',
      });
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        await store.setActiveIndexVersion('idx-v1');
        const acct = await store.upsertAccount({
          source: 'cloud-files',
          part: 'files',
          external_account_id: 'acct-1',
          display_name: 'Cloud Files',
          status: 'active',
        });

        // 1. Metadata re-upsert with body_text: null preserves extracted text.
        const doc = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'doc-1',
          media_kind: 'document',
          title: 'Contract.pdf',
          metadata_json: JSON.stringify({ rev: 'rev-1', size_bytes: 1000 }),
          original: {
            kind: 'remote',
            url: 'https://example.invalid/doc-1',
            mime_type: 'application/pdf',
          },
          extract_status: 'pending',
        });
        await store.recordExtractResult({
          item_id: doc.item_id,
          extract_status: 'ready',
          body_text: 'Signed agreement text.',
        });
        await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'doc-1',
          media_kind: 'document',
          title: 'Contract (Renamed).pdf',
          body_text: null,
          metadata_json: JSON.stringify({ rev: 'rev-1', size_bytes: 1000 }),
          original: {
            kind: 'remote',
            url: 'https://example.invalid/doc-1',
            mime_type: 'application/pdf',
          },
          extract_status: 'pending',
        });
        const afterRename = await store.getItem(scope, doc.item_id);
        expect(afterRename?.extract_status).toBe('ready');
        expect(afterRename?.body_text).toBe('Signed agreement text.');
        expect(afterRename?.title).toBe('Contract (Renamed).pdf');

        // 2. Actual revision edit resets extract_status to pending and clears stale text.
        await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'doc-1',
          media_kind: 'document',
          title: 'Contract (Renamed).pdf',
          body_text: null,
          metadata_json: JSON.stringify({ rev: 'rev-2', size_bytes: 2048 }),
          original: {
            kind: 'remote',
            url: 'https://example.invalid/doc-1',
            mime_type: 'application/pdf',
          },
          extract_status: 'pending',
        });
        const afterEdit = await store.getItem(scope, doc.item_id);
        expect(afterEdit?.extract_status).toBe('pending');
        expect(afterEdit?.body_text).toBeNull();

        // 3. Empty-string body_text produces null body_hash and never queues embed.
        const emptyRes = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'empty-1',
          media_kind: 'text',
          title: 'Blank',
          body_text: '   ',
          extract_status: 'ready',
        });
        expect(emptyRes.body_hash).toBeNull();
        const embedOwed = await store.nextPendingWork('embed', { limit: 10, now_ms: Date.now() });
        expect(embedOwed.some((w) => w.item_id === emptyRes.item_id)).toBe(false);

        // 4. Deleting a parent cascades deletion to live children.
        const parent = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'msg-parent',
          media_kind: 'email',
          title: 'Parent Email',
          body_text: 'See attached',
          extract_status: 'ready',
        });
        const child = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'msg-parent:att:1',
          parent_item_id: parent.item_id,
          media_kind: 'document',
          title: 'Attach.pdf',
          body_text: 'Attachment text',
          extract_status: 'ready',
        });
        await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'msg-parent',
          media_kind: 'email',
          status: 'deleted',
        });
        expect(await store.getItem(scope, parent.item_id)).toBeNull();
        expect(await store.getItem(scope, child.item_id)).toBeNull();
      } finally {
        await store.close();
      }
    });
  });

  test('connector HTTP classifies 403/409/OAuth transient errors accurately without falsely tripping auth_expired', async () => {
    const origFetch = globalThis.fetch;
    const creds = makeMemoryCreds();
    await creds.set(oauthAccessKey('acct-oauth'), 'tok-valid', { expires_at: Date.now() + 60_000 });
    await creds.set(oauthRefreshKey('acct-oauth'), 'ref-1', { client_id: 'cid' });

    const auth = {
      kind: 'oauth2' as const,
      pkce: true,
      clientAuth: 'body' as const,
      authUrl: 'https://auth.example.test/authorize',
      tokenUrl: 'https://auth.example.test/token',
      scopes: ['read'],
    };

    try {
      const http = createConnectorHttp({
        accountId: 'acct-oauth',
        auth,
        httpSpec: { signed: ['https://api.example.test'] },
        credentialStore: creds,
        limits: { ...DEFAULT_LIMITS, CONNECTOR_HTTP_MAX_RETRIES: 0 },
        maxBytes: DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES,
        signal: new AbortController().signal,
        nowMs: Date.now,
      });

      // 403 forbidden -> item_bad (not auth_expired)
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { message: 'exportSizeLimitExceeded' } }), {
          status: 403,
        })) as unknown as typeof fetch;
      const r403 = await http({ method: 'GET', url: 'https://api.example.test/file' });
      expect(r403.outcome).toBe('item_bad');
      expect(r403.status).toBe(403);

      // 403 rateLimitExceeded -> rate_limited
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }), {
          status: 403,
        })) as unknown as typeof fetch;
      const r403Rate = await http({ method: 'GET', url: 'https://api.example.test/file' });
      expect(r403Rate.outcome).toBe('rate_limited');

      // 409 reset preserves reset keyword
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error_summary: 'reset/.' }), {
          status: 409,
        })) as unknown as typeof fetch;
      const r409 = await http({ method: 'POST', url: 'https://api.example.test/list' });
      expect(r409.outcome).toBe('item_bad');
      expect(r409.outcome === 'item_bad' && r409.message.toLowerCase()).toContain('reset');

      // Transient 503 during OAuth token refresh -> transient (not auth_expired)
      await creds.set(oauthAccessKey('acct-oauth'), 'tok-expired', { expires_at: 1 });
      globalThis.fetch = (async () =>
        new Response('Service Unavailable', { status: 503 })) as unknown as typeof fetch;
      const rOauth503 = await http({ method: 'GET', url: 'https://api.example.test/file' });
      expect(rOauth503.outcome).toBe('transient');

      // Permanent invalid_grant during OAuth token refresh -> auth_expired
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
        })) as unknown as typeof fetch;
      const rOauthRevoked = await http({ method: 'GET', url: 'https://api.example.test/file' });
      expect(rOauthRevoked.outcome).toBe('auth_expired');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('fetchOriginalForItemDetailed distinguishes transient/429 and too_large from not_found', async () => {
    await withTempDir('olympus-w1-fetch-', async (dataDir) => {
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-w1-fetch',
        reason: 'verify-fetch-outcomes',
      });
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      const origFetch = globalThis.fetch;
      try {
        const descriptor: SourceDescriptor = {
          sourceId: 'cloud-files',
          displayName: 'Cloud Files',
          logoSvg: '<svg></svg>',
          auth: { kind: 'none' },
          http: { signed: [], open: ['https://files.example.test'] },
          capabilities: {
            folders: false,
            conversations: false,
            labels: false,
            senders: false,
            media: true,
            children: false,
          },
          ruleGroupings: ['source', 'account', 'item'],
          parts: [
            {
              partId: 'files',
              displayName: 'Files',
              recordKind: 'document',
              freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
              costModel: { kind: 'free' },
            },
          ],
        };
        const connector: Connector = {
          descriptor,
          sync: async () => ({ outcome: 'ok', items_emitted: 0 }),
          fetchOriginal: async (ctx, target) => {
            const res = await ctx.http({
              method: 'GET',
              url: `https://files.example.test/${target.external_id}`,
            });
            if (res.outcome !== 'ok') return null;
            return {
              bytes: res.bodyBytes ?? new Uint8Array(),
              mime_type: 'application/pdf',
              filename: 'doc.pdf',
            };
          },
        };
        const acct = await store.upsertAccount({
          source: 'cloud-files',
          part: 'files',
          external_account_id: 'acct-1',
          display_name: 'Cloud Files',
          status: 'active',
        });
        const rec = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'f1',
          media_kind: 'document',
          title: 'doc.pdf',
          extract_status: 'pending',
        });
        const item = (await store.getItem(scope, rec.item_id))!;
        const deps = {
          store,
          credentials: makeMemoryCreds(),
          connectorRegistry: createConnectorRegistry([descriptor]),
          connectorsBySource: new Map([['cloud-files', connector]]),
          limits: { ...DEFAULT_LIMITS, EXTRACT_MAX_FILE_BYTES: 16, CONNECTOR_HTTP_MAX_RETRIES: 0 },
          dataDir,
        };

        globalThis.fetch = (async () =>
          new Response('Too many requests', { status: 429 })) as unknown as typeof fetch;
        expect(
          (
            await fetchOriginalForItemDetailed(deps, {
              item,
              original: null,
              parent_external_id: null,
            })
          ).kind,
        ).toBe('transient');

        globalThis.fetch = (async () =>
          new Response(new Uint8Array(64), { status: 200 })) as unknown as typeof fetch;
        expect(
          (
            await fetchOriginalForItemDetailed(deps, {
              item,
              original: null,
              parent_external_id: null,
            })
          ).kind,
        ).toBe('too_large');
      } finally {
        globalThis.fetch = origFetch;
        await store.close();
      }
    });
  });

  test('commitNormalizedBatch creates deterministic folder placeholders for out-of-order items and hydrates them when folders arrive', async () => {
    await withTempDir('olympus-w2-folders-', async (dataDir) => {
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-w2-folders',
        reason: 'verify-out-of-order-folders',
      });
      const store = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      try {
        const acct = await store.upsertAccount({
          source: 'cloud-files',
          part: 'files',
          external_account_id: 'acct-f1',
          display_name: 'Cloud Files',
          status: 'active',
        });

        // Batch 1: item arrives BEFORE its parent folder exists.
        const r1 = await commitNormalizedBatch(
          {
            items: [
              {
                part: 'files',
                external_id: 'doc-1',
                media_kind: 'document',
                title: 'Budget.txt',
                body_text: 'Q4 budget',
                saved_at: 1_700_000_000_000,
                folder_external_ids: ['fld-late'],
                status: 'live',
              },
            ],
            done: false,
          },
          {
            store,
            accountId: acct.id,
            source: 'cloud-files',
            defaultPart: 'files',
            limits: DEFAULT_LIMITS,
            mode: 'connector',
            dataDir,
            readScope: scope,
          },
        );
        expect(r1.validationFailed).toBe(false);
        expect(r1.accepted).toBe(1);

        const placeholder = await store.findFolder!(acct.id, 'fld-late');
        expect(placeholder).not.toBeNull();
        expect(placeholder?.name).toBe('fld-late');

        // Batch 2: real folder arrives later with its own parent_external_id.
        const r2 = await commitNormalizedBatch(
          {
            folders: [
              {
                external_id: 'fld-late',
                grouping_kind: 'folder',
                name: 'Finance',
                path: '/Root/Finance',
                parent_external_id: 'fld-root',
              },
            ],
            items: [],
            done: true,
          },
          {
            store,
            accountId: acct.id,
            source: 'cloud-files',
            defaultPart: 'files',
            limits: DEFAULT_LIMITS,
            mode: 'connector',
            dataDir,
            readScope: scope,
          },
        );
        expect(r2.validationFailed).toBe(false);

        const hydrated = await store.findFolder!(acct.id, 'fld-late');
        const rootPlaceholder = await store.findFolder!(acct.id, 'fld-root');
        expect(hydrated?.id).toBe(placeholder?.id);
        expect(hydrated?.name).toBe('Finance');
        expect(hydrated?.parent_folder_id).toBe(rootPlaceholder?.id);
        const itemsInFinance = await store.listItems(scope, {
          filter: { account_id: acct.id, folder: hydrated!.id },
          limit: 10,
        });
        expect(itemsInFinance.items.map((i) => i.title)).toEqual(['Budget.txt']);
      } finally {
        await store.close();
      }
    });
  });

  test('Wave 3: captioned media queues extraction and merges caption with extracted text, and reconciler v4 paginates and heals v1 failed items without originals', async () => {
    await withTempDir('olympus-w3-caption-rec-', async (dataDir) => {
      const limits = { ...DEFAULT_LIMITS, STORE_PAGE_ROWS: 2 };
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-w3',
        reason: 'verify-captioned-media-and-reconciler-v4',
      });
      const store = await openStore(dataDir, {
        limits,
        secretScreen: createSecretScreen(),
      });
      try {
        const acct = await store.upsertAccount({
          source: 'cloud-files',
          part: 'files',
          external_account_id: 'acct-w3',
          display_name: 'Cloud Files',
          status: 'active',
        });

        // 1. Captioned image enters extract_status = 'pending' and merges caption + OCR text.
        const capRes = await commitNormalizedBatch(
          {
            items: [
              {
                part: 'files',
                external_id: 'cap-img-1',
                media_kind: 'image',
                title: 'whiteboard.png',
                body_text: 'Photo from standup',
                saved_at: 1_700_000_000_000,
                attachment_ref: {
                  url: 'https://files.example.test/wb.png',
                  mime_type: 'image/png',
                  filename: 'whiteboard.png',
                  size_bytes: 128,
                },
                status: 'live',
              },
            ],
            done: true,
          },
          {
            store,
            accountId: acct.id,
            source: 'cloud-files',
            defaultPart: 'files',
            limits,
            mode: 'connector',
            dataDir,
            readScope: scope,
          },
        );
        expect(capRes.validationFailed).toBe(false);
        const capItem = (
          await store.listItems(scope, { filter: { account_id: acct.id }, limit: 10 })
        ).items[0]!;
        expect(capItem.extract_status).toBe('pending');
        expect(capItem.body_text).toBe('Photo from standup');

        // 2. Reconciler v4 paginates past STORE_PAGE_ROWS=2 across 5 failed items (original=NULL, fetchOriginal supported)
        //    plus cleans up a misclassified failed video and requeues an empty scanned PDF when see_available=true.
        const failedIds: string[] = [];
        for (let i = 0; i < 5; i += 1) {
          const r = await store.upsertItem({
            account_id: acct.id,
            source: 'cloud-files',
            part: 'files',
            external_id: `v1-fail-${i}`,
            media_kind: 'document',
            title: `k1-${i}.pdf`,
            extract_status: 'pending',
          });
          await store.recordExtractResult({
            item_id: r.item_id,
            extract_status: 'failed',
            extract_error: 'failed',
          });
          failedIds.push(r.item_id);
        }
        const badVid = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'v1-vid-1',
          media_kind: 'video',
          title: 'clip.mp4',
          extract_status: 'pending',
        });
        await store.recordExtractResult({
          item_id: badVid.item_id,
          extract_status: 'failed',
          extract_error: 'failed',
        });
        const emptyPdf = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'scan-pdf-1',
          media_kind: 'document',
          title: 'scan.pdf',
          extract_status: 'pending',
          original: {
            kind: 'local',
            mime_type: 'application/pdf',
            filename: 'scan.pdf',
            size_bytes: 512,
          },
        });
        await store.recordExtractResult({
          item_id: emptyPdf.item_id,
          extract_status: 'skipped',
          extract_error: 'empty',
        });

        const rec = await store.reconcileIngestion!({
          extractor_version: 'pdf-extractor:2',
          now_ms: Date.now(),
          sandbox_available: true,
          transcribe_available: true,
          see_available: true,
          supports: () => true,
          can_fetch_original_source: (s) => s === 'cloud-files',
        });
        expect(rec.version_upgrade_requeued).toBe(6); // all 5 v1 failed docs + 1 empty scanned PDF
        for (const id of failedIds) {
          expect((await store.getItem(scope, id))?.extract_status).toBe('pending');
        }
        expect((await store.getItem(scope, emptyPdf.item_id))?.extract_status).toBe('pending');
        const fixedVid = await store.getItem(scope, badVid.item_id);
        expect(fixedVid?.extract_status).toBe('skipped');
        expect(fixedVid?.extract_error).toBe('unsupported');
      } finally {
        await store.close();
      }
    });
  });

  test('rearmWakeTimer(false) does not livelock runLocalLoop when a due retry coexists with a scheduled sync timer', async () => {
    await withTempDir('olympus-w1-rearm-livelock-', async (root) => {
      const dataDir = join(root, 'data');
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-w1-rearm-livelock',
        reason: 'verify-no-livelock',
      });
      const retryLimits = { ...DEFAULT_LIMITS, WORK_RETRY_BASE_MS: 80, WORK_RETRY_MAX_MS: 200 };
      const store = await openStore(dataDir, {
        limits: retryLimits,
        secretScreen: createSecretScreen(),
      });
      const descriptor: SourceDescriptor = {
        sourceId: 'cloud-files',
        displayName: 'Cloud Files',
        logoSvg: '<svg></svg>',
        auth: { kind: 'none' },
        capabilities: {
          folders: false,
          conversations: false,
          labels: false,
          senders: false,
          media: false,
          children: false,
        },
        ruleGroupings: ['source', 'account', 'item'],
        parts: [
          {
            partId: 'files',
            displayName: 'Files',
            recordKind: 'document',
            freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
            costModel: { kind: 'free' },
          },
        ],
      };
      const connector: Connector = {
        descriptor,
        sync: async () => ({ outcome: 'ok', items_emitted: 0 }),
      };

      let releaseJudge!: () => void;
      const judgeGate = new Promise<void>((resolve) => {
        releaseJudge = resolve;
      });
      const slowSort: SortStage = {
        sort: async (items) => {
          await judgeGate;
          return {
            verdicts: items.map((i) => ({
              item_id: i.item_id,
              judged_hash: i.body_hash,
              level: LEVEL_PRIVATE,
              model: 'stub',
              judge_version: 'v1',
              reason: 'stub',
            })),
            undecided: [],
          };
        },
      };

      let nextPendingEmbedCalls = 0;
      const origNextPendingWork = store.nextPendingWork.bind(store);
      const wrappedStore: typeof store = {
        ...store,
        nextPendingWork: async (stage, opts) => {
          if (stage === 'embed') nextPendingEmbedCalls += 1;
          return origNextPendingWork(stage, opts);
        },
      };

      const queue = createQueue({
        store: wrappedStore,
        models: NOOP_MODELS,
        extractors: [],
        sortStage: slowSort,
        connectorRegistry: createConnectorRegistry([descriptor]),
        connectors: [connector],
        credentialStore: makeMemoryCreds(),
        limits: retryLimits,
        elevatedScope: scope,
        dataDir,
        probeHostPacing: async () => ({ is_laptop: false, on_power: true, idle_ms: null }),
      });

      try {
        const now = Date.now();
        const acct = await store.upsertAccount({
          source: 'cloud-files',
          part: 'files',
          external_account_id: 'acct-scheduled',
          display_name: 'Cloud Files',
          status: 'active',
        });
        // Mark recently synced so accountNextScheduledMs schedules wakeTimer in the future.
        await store.updateAccountHealth(acct.id, { last_success_at: now });

        const stuckJudge = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'judge-1',
          media_kind: 'document',
          title: 'judge-1.txt',
          body_text: 'Needs judge',
          extract_status: 'ready',
        });
        await store.rescreenItem(stuckJudge.item_id);
        // Unparked due judge failure (next_attempt_at well in the past <= now).
        await store.recordWorkFailure({
          item_id: stuckJudge.item_id,
          stage: 'judge',
          error: 'provider_error',
          now_ms: 1_000,
        });

        await queue.start();
        // Verify event loop stays responsive and local/media loops settle to idle.
        await new Promise((r) => setTimeout(r, 120));
        const callsAfterSettle = nextPendingEmbedCalls;
        await new Promise((r) => setTimeout(r, 150));
        const callsLater = nextPendingEmbedCalls;

        // Before the fix, runLocalLoop spun synchronously at 100% CPU starving setTimeout
        // and calling nextPendingWork('embed') thousands of times per second.
        expect(callsLater - callsAfterSettle).toBeLessThan(5);

        const st = await queue.status();
        // Only the gated judge loop is active; local and media loops must both be asleep.
        expect(st.in_flight_writes).toBe(1);
      } finally {
        releaseJudge();
        await queue.stop();
        await store.close();
      }
    });
  });

  test('future retry on another stage is still scheduled when an earlier stage has an already-due failure', async () => {
    await withTempDir('olympus-w1-future-retry-', async (root) => {
      const dataDir = join(root, 'data');
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'test-w1-future-retry',
        reason: 'verify-retry-not-shadowed',
      });
      const retryLimits = { ...DEFAULT_LIMITS, WORK_RETRY_BASE_MS: 80, WORK_RETRY_MAX_MS: 200 };
      const store = await openStore(dataDir, {
        limits: retryLimits,
        secretScreen: createSecretScreen(),
      });
      const descriptor: SourceDescriptor = {
        sourceId: 'cloud-files',
        displayName: 'Cloud Files',
        logoSvg: '<svg></svg>',
        auth: { kind: 'none' },
        capabilities: {
          folders: false,
          conversations: false,
          labels: false,
          senders: false,
          media: false,
          children: false,
        },
        ruleGroupings: ['source', 'account', 'item'],
        parts: [
          {
            partId: 'files',
            displayName: 'Files',
            recordKind: 'document',
            freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
            costModel: { kind: 'free' },
          },
        ],
      };
      const connector: Connector = {
        descriptor,
        sync: async () => ({ outcome: 'ok', items_emitted: 0 }),
        fetchOriginal: async (_ctx, target) => ({
          bytes: new TextEncoder().encode(`RETRY-OK:${target.external_id}`),
          mime_type: 'application/pdf',
          filename: 'retry.pdf',
        }),
      };
      const pdfExtractor: Extractor = {
        name: 'pdf-retry-stub',
        supportedMimeTypes: ['application/pdf'],
        supports: (mime) => mime === 'application/pdf',
        extract: async (req) => ({
          status: 'ready',
          text: await readFile(req.file_path, 'utf8'),
          partial: false,
        }),
      };

      let releaseJudge!: () => void;
      const judgeGate = new Promise<void>((resolve) => {
        releaseJudge = resolve;
      });
      const slowSort: SortStage = {
        sort: async (items) => {
          await judgeGate;
          return {
            verdicts: items.map((i) => ({
              item_id: i.item_id,
              judged_hash: i.body_hash,
              level: LEVEL_PRIVATE,
              model: 'stub',
              judge_version: 'v1',
              reason: 'stub',
            })),
            undecided: [],
          };
        },
      };

      const queue = createQueue({
        store,
        models: NOOP_MODELS,
        extractors: [pdfExtractor],
        sortStage: slowSort,
        connectorRegistry: createConnectorRegistry([descriptor]),
        connectors: [connector],
        credentialStore: makeMemoryCreds(),
        limits: retryLimits,
        elevatedScope: scope,
        dataDir,
        probeHostPacing: async () => ({ is_laptop: false, on_power: true, idle_ms: null }),
      });

      try {
        const now = Date.now();
        const acct = await store.upsertAccount({
          source: 'cloud-files',
          part: 'files',
          external_account_id: 'acct-retry',
          display_name: 'Cloud Files',
          status: 'active',
        });
        await store.updateAccountHealth(acct.id, { last_success_at: now });

        const stuckJudge = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'judge-due',
          media_kind: 'document',
          title: 'judge-due.txt',
          body_text: 'Needs judge',
          extract_status: 'ready',
        });
        await store.rescreenItem(stuckJudge.item_id);
        await store.recordWorkFailure({
          item_id: stuckJudge.item_id,
          stage: 'judge',
          error: 'provider_error',
          now_ms: 1_000,
        });

        const delayedDoc = await store.upsertItem({
          account_id: acct.id,
          source: 'cloud-files',
          part: 'files',
          external_id: 'doc-delayed',
          media_kind: 'document',
          title: 'doc-delayed.pdf',
          extract_status: 'pending',
        });
        // Future extract retry (now + 80ms) — previously shadowed by judge-due (next_attempt_at=1000+base).
        await store.recordWorkFailure({
          item_id: delayedDoc.item_id,
          stage: 'extract',
          error: 'provider_error',
          now_ms: now,
        });

        await queue.start();
        await waitFor(
          async () => (await store.getItem(scope, delayedDoc.item_id))?.extract_status === 'ready',
          3_000,
        );
        expect((await store.getItem(scope, delayedDoc.item_id))?.body_text).toBe(
          'RETRY-OK:doc-delayed',
        );
      } finally {
        releaseJudge();
        await queue.stop();
        await store.close();
      }
    });
  });
});
