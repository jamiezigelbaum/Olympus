// Verbs `read(..., { probe: true })` and scope-invariant paging conformance suite
// (L0 Amendments 24 & 30 — replaces Amendment 24's verbs case 1).
// Exercises generated archives where Secure texts are long enough to move a page's end,
// across all four `ReadInput` forms (`item_ids`, `span`, `conversation_id`, `filter` with
// `order` and `cursor`), recording store and stand-ins for freshness/models, call-registry
// invariance, metadata-only probe enforcement, and rejection of `probe` on other verbs.

import { expect, test, withTempDir } from '../../../testkit.ts';
import { createConnectorRegistry } from '../src/connectors/registry.ts';
import type { SourceDescriptor } from '../src/contracts/connector.ts';
import {
  ModelCallError,
  type ModelJob,
  type ModelJobInputMap,
  type ModelRouter,
  type ModelRunResult,
} from '../src/contracts/model-provider.ts';
import type { Queue } from '../src/contracts/queue.ts';
import type { Store } from '../src/contracts/store.ts';
import type { CreateVerbs } from '../src/contracts/verbs.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  isMintedReadScope,
  secureUnitKey,
  type ReadInput,
  type ReadResult,
  type ReadScope,
  type SecureUnitRef,
  type VerbOutcome,
} from '../src/types.ts';
import { createScriptedSecretScreen, type StoreFactory } from './store.ts';
import type { VerbsFactory } from './verbs.ts';

const PROBE_SOURCE_ID = 'synthetic-probe-src';
const PROBE_ARCHIVE_SEEDS = [101, 202, 303, 404] as const;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function makeOnAskDescriptor(sourceId: string): SourceDescriptor {
  return {
    sourceId,
    displayName: `Synthetic ${sourceId}`,
    logoSvg: '<svg/>',
    auth: { kind: 'none' },
    capabilities: {
      folders: false,
      conversations: true,
      labels: false,
      senders: false,
      media: false,
      children: false,
    },
    ruleGroupings: ['source', 'conversation'],
    parts: [
      {
        partId: 'default',
        displayName: 'Default',
        recordKind: 'text',
        freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  };
}

export interface RecordedStoreCall {
  readonly method: string;
  readonly firstArg: unknown;
}

export interface RecordingStoreHandle {
  readonly store: Store;
  readonly getCalls: () => readonly RecordedStoreCall[];
  readonly clearCalls: () => void;
}

export function wrapRecordingStore(inner: Store): RecordingStoreHandle {
  const calls: RecordedStoreCall[] = [];
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push({ method: String(prop), firstArg: args[0] });
        return value.apply(target, args);
      };
    },
  });
  return {
    store,
    getCalls: () => [...calls],
    clearCalls: () => {
      calls.length = 0;
    },
  };
}

interface RecordingStandIns {
  readonly freshness: Pick<Queue, 'requestFreshness'>;
  readonly models: ModelRouter;
  readonly getFreshnessCalls: () => number;
  readonly getModelCalls: () => number;
}

function createRecordingStandIns(): RecordingStandIns {
  let freshnessCalls = 0;
  let modelCalls = 0;

  const freshness: Pick<Queue, 'requestFreshness'> = {
    async requestFreshness(_filter) {
      freshnessCalls += 1;
      return {
        all_fresh: true,
        sources: [
          {
            source: PROBE_SOURCE_ID,
            part: 'default',
            account_id: null,
            outcome: 'skipped',
            items_emitted: 0,
            checked_at: Date.UTC(2026, 11, 9, 5, 0),
          },
        ],
      };
    },
  };

  const models: ModelRouter = {
    async run<J extends ModelJob>(job: J, _input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      modelCalls += 1;
      throw new ModelCallError(`Unexpected model call "${job}" during probe conformance`, {
        kind: 'unavailable',
        provider: 'synthetic-probe',
        model_short_name: 'synthetic-probe',
        retryable: false,
      });
    },
    getActiveModel: () => null,
    listJobAssignments: () => [],
  };

  return {
    freshness,
    models,
    getFreshnessCalls: () => freshnessCalls,
    getModelCalls: () => modelCalls,
  };
}

interface SeededItemMeta {
  readonly itemId: string;
  readonly conversationId: string | null;
  readonly unit: string;
  readonly unitTitle: string | null;
  readonly isSecure: boolean;
  readonly bodyCanary: string;
}

interface GeneratedProbeArchive {
  readonly conversations: readonly { readonly id: string; readonly title: string }[];
  readonly items: readonly SeededItemMeta[];
  readonly metaByItemId: ReadonlyMap<string, SeededItemMeta>;
  readonly secureStandaloneItems: readonly SeededItemMeta[];
  readonly secureChatItems: readonly SeededItemMeta[];
  readonly privateItems: readonly SeededItemMeta[];
  readonly allSecureUnits: readonly string[];
}

async function seedGeneratedArchive(store: Store, seed: number): Promise<GeneratedProbeArchive> {
  const rng = mulberry32(seed);
  const account = await store.upsertAccount({
    source: PROBE_SOURCE_ID,
    part: 'default',
    external_account_id: `acct-probe-${seed}`,
    display_name: `Probe Account ${seed}`,
  });

  const convTitles = [`Atlas Chat ${seed}-A`, `Beacon Chat ${seed}-B`, `Cedar Chat ${seed}-C`];
  const conversations: { readonly id: string; readonly title: string }[] = [];
  for (let i = 0; i < convTitles.length; i += 1) {
    const conv = await store.upsertConversation({
      account_id: account.id,
      external_id: `conv-probe-${seed}-${i}`,
      kind: i === 0 ? 'dm' : 'group',
      title: convTitles[i]!,
    });
    conversations.push({ id: conv.id, title: conv.title });
  }

  const baseTs = Date.UTC(2026, 11, 9, 4, 0) + seed * 100_000;
  const items: SeededItemMeta[] = [];
  const metaByItemId = new Map<string, SeededItemMeta>();

  const totalItems = 14;
  for (let i = 0; i < totalItems; i += 1) {
    let conv: { readonly id: string; readonly title: string } | null;
    let isSecure: boolean;
    let title: string | null;

    if (i === 0) {
      conv = null;
      isSecure = true;
      title = `Titled Secure Doc ${seed}`;
    } else if (i === 1) {
      conv = null;
      isSecure = true;
      title = null;
    } else if (i === 2) {
      conv = null;
      isSecure = false;
      title = `Public Note ${seed}`;
    } else if (i === 3) {
      conv = conversations[0]!;
      isSecure = true;
      title = `Chat0 Sec Msg ${seed}`;
    } else if (i === 4) {
      conv = conversations[0]!;
      isSecure = true;
      title = `Chat0 Sec Dup ${seed}`;
    } else if (i === 5) {
      conv = conversations[1]!;
      isSecure = true;
      title = `Chat1 Sec Msg ${seed}`;
    } else if (i === 6) {
      conv = conversations[1]!;
      isSecure = false;
      title = `Chat1 Priv Msg ${seed}`;
    } else {
      const place = Math.floor(rng() * (conversations.length + 1));
      conv = place < conversations.length ? conversations[place]! : null;
      isSecure = rng() < 0.55;
      title = rng() < 0.3 ? null : `Gen Item ${seed}-${i}`;
    }

    const bodyCanary = `A30_PROBE_CANARY_${seed}_${i}`;
    // Secure texts are deliberately long enough (~300 chars) to move a page's end under
    // TOOL_RESULT_VERBATIM_MAX_CHARS: 650 if a reader measured returned text instead of body_chars.
    const filler = isSecure
      ? ' restricted clause detail'.repeat(11)
      : ' concise public note'.repeat(3);
    const bodyText = `${bodyCanary} section alpha${filler}\n\nsecond paragraph for span slicing`;
    const bodyHash = `h-probe-${seed}-${i}`;
    const ts = baseTs + (i + 1) * 1_000;

    const written = await store.upsertItem({
      account_id: account.id,
      source: PROBE_SOURCE_ID,
      external_id: `ext-probe-${seed}-${i}`,
      conversation_id: conv?.id ?? null,
      media_kind: conv ? 'text' : 'document',
      title,
      body_text: bodyText,
      body_hash: bodyHash,
      authored_at: ts,
      saved_at: ts,
      extract_status: 'ready',
    });

    const verdict = await store.recordJudgeVerdict({
      item_id: written.item_id,
      judged_hash: bodyHash,
      level: isSecure ? LEVEL_SECURE : LEVEL_PRIVATE,
      judge_version: 'conformance-a30-probe',
      model: 'synthetic-judge',
    });
    expect(verdict.applied).toBe(true);

    const meta: SeededItemMeta = {
      itemId: written.item_id,
      conversationId: conv?.id ?? null,
      unit: secureUnitKey({ id: written.item_id, conversation_id: conv?.id ?? null }),
      unitTitle: conv ? conv.title : title,
      isSecure,
      bodyCanary,
    };
    items.push(meta);
    metaByItemId.set(written.item_id, meta);
  }

  const allSecureUnits = [...new Set(items.filter((it) => it.isSecure).map((it) => it.unit))];

  return {
    conversations,
    items,
    metaByItemId,
    secureStandaloneItems: items.filter((it) => it.isSecure && it.conversationId === null),
    secureChatItems: items.filter((it) => it.isSecure && it.conversationId !== null),
    privateItems: items.filter((it) => !it.isSecure),
    allSecureUnits,
  };
}

function expectedSecureUnitsFromRead(
  realRead: ReadResult,
  metaByItemId: ReadonlyMap<string, SeededItemMeta>,
): { readonly units: readonly SecureUnitRef[]; readonly secureRowCount: number } {
  const orderedRows: readonly { readonly item_id: string; readonly secure: boolean }[] = [
    ...realRead.items,
    ...(realRead.messages ?? []),
  ];
  const seen = new Set<string>();
  const units: SecureUnitRef[] = [];
  let secureRowCount = 0;

  for (const row of orderedRows) {
    if (!row.secure) continue;
    secureRowCount += 1;
    const meta = metaByItemId.get(row.item_id);
    expect(meta).toBeDefined();
    if (!seen.has(meta!.unit)) {
      seen.add(meta!.unit);
      units.push({ unit: meta!.unit, title: meta!.unitTitle });
    }
  }
  return { units, secureRowCount };
}

function pageSignature(read: ReadResult): {
  readonly itemIds: readonly string[];
  readonly messageIds: readonly string[];
  readonly nextCursor: string | null;
} {
  return {
    itemIds: read.items.map((i) => i.item_id),
    messageIds: (read.messages ?? []).map((m) => m.item_id),
    nextCursor: read.next_cursor ?? null,
  };
}

async function resolveRealRead(
  invoke: (callId?: string) => Promise<VerbOutcome<ReadResult>>,
): Promise<{ readonly status: 'done' } & ReadResult> {
  let callId: string | undefined;
  for (let i = 0; i < 8; i += 1) {
    const res = await invoke(callId);
    if (res.status === 'done') return res;
    callId = res.call_id;
  }
  throw new Error('Real read did not settle to status: done');
}

async function runArchiveProbeCase(params: {
  readonly seed: number;
  readonly createVerbs: CreateVerbs;
  readonly makeStore: StoreFactory;
}): Promise<void> {
  const { seed, createVerbs, makeStore } = params;
  await withTempDir(`olympus-verbs-a30-probe-${seed}-`, async (dir) => {
    const limits = Object.freeze({
      ...DEFAULT_LIMITS,
      TOOL_RESULT_VERBATIM_MAX_CHARS: 650,
      READ_DEFAULT_WINDOW_MESSAGES: 10,
      LIST_DEFAULT_LIMIT: 10,
    });
    const rawStore = await makeStore(dir, {
      secretScreen: createScriptedSecretScreen(),
      limits,
    });
    const recording = wrapRecordingStore(rawStore);
    try {
      const archive = await seedGeneratedArchive(rawStore, seed);
      const standIns = createRecordingStandIns();
      const clockMs = Date.UTC(2026, 11, 9, 5, 0);
      const verbs = createVerbs({
        store: recording.store,
        models: standIns.models,
        freshness: standIns.freshness,
        connectorRegistry: createConnectorRegistry([makeOnAskDescriptor(PROBE_SOURCE_ID)]),
        limits,
        nowMs: () => clockMs,
      });

      const metaScope = createMetadataReadScope(`a30-probe-meta-${seed}`);
      const privateScope = createPrivateReadScope(`a30-probe-priv-${seed}`);
      const elevatedScope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: `a30-probe-sec-${seed}`,
        reason: 'baseline Secure read without secureUnits for probe equivalence',
      });
      const emptyUnitsScope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: `a30-probe-empty-${seed}`,
        reason: 'Secure read with empty unit subset',
        secureUnits: new Set<string>(),
      });
      const halfUnitsScope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: `a30-probe-half-${seed}`,
        reason: 'Secure read with partial unit subset',
        secureUnits: new Set(archive.allSecureUnits.filter((_, idx) => idx % 2 === 0)),
      });

      let probeSeq = 0;
      const assertProbeAndPageInvariance = async (input: ReadInput): Promise<ReadResult> => {
        const freshnessBefore = standIns.getFreshnessCalls();
        const modelsBefore = standIns.getModelCalls();
        probeSeq += 1;

        // 1. Probe under Private or any elevated scope throws before any store call.
        for (const badScope of [privateScope, elevatedScope, halfUnitsScope]) {
          recording.clearCalls();
          await expect(
            verbs.read(
              badScope,
              { ...input, call_id: `bad-probe-${seed}-${probeSeq}` },
              {
                probe: true,
              },
            ),
          ).rejects.toThrow();
          expect(recording.getCalls()).toEqual([]);
        }

        // 2. Probe under a metadata scope succeeds, uses only metadata scopes on the store,
        //    starts no work, and leaks no body marker.
        recording.clearCalls();
        const probeMeta = await verbs.read(
          metaScope,
          { ...input, call_id: `probe-ignored-meta-${seed}-${probeSeq}` },
          { probe: true },
        );
        expect(probeMeta.status).toBe('done');
        if (probeMeta.status !== 'done') throw new Error('Probe returned non-done outcome');
        expect(probeMeta.items).toEqual([]);
        expect(probeMeta.messages ?? []).toEqual([]);
        const probeStoreCalls = recording.getCalls();
        for (const call of probeStoreCalls) {
          if (isMintedReadScope(call.firstArg)) {
            expect(call.firstArg.metadataOnly).toBe(true);
          }
        }
        const serializedProbe = JSON.stringify(probeMeta);
        for (const item of archive.items) {
          expect(serializedProbe).not.toContain(item.bodyCanary);
        }
        expect(standIns.getFreshnessCalls()).toBe(freshnessBefore);
        expect(standIns.getModelCalls()).toBe(modelsBefore);

        // 3. Real reads at every scope return the exact same page (row ids in order and next_cursor).
        const probeUnitsScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: `a30-probe-exact-${seed}-${probeSeq}`,
          reason: 'Secure read carrying exactly the probe units',
          secureUnits: new Set((probeMeta.secure_units ?? []).map((u) => u.unit)),
        });

        const readPriv = await resolveRealRead((call_id) =>
          verbs.read(privateScope, { ...input, call_id }),
        );
        const readSec = await resolveRealRead((call_id) =>
          verbs.read(elevatedScope, { ...input, call_id }),
        );
        const readEmpty = await resolveRealRead((call_id) =>
          verbs.read(emptyUnitsScope, { ...input, call_id }),
        );
        const readHalf = await resolveRealRead((call_id) =>
          verbs.read(halfUnitsScope, { ...input, call_id }),
        );
        const readProbeUnits = await resolveRealRead((call_id) =>
          verbs.read(probeUnitsScope, { ...input, call_id }),
        );

        expect(readSec.secure_units).toBeUndefined();
        const sigSec = pageSignature(readSec);
        expect(pageSignature(readPriv)).toEqual(sigSec);
        expect(pageSignature(readEmpty)).toEqual(sigSec);
        expect(pageSignature(readHalf)).toEqual(sigSec);
        expect(pageSignature(readProbeUnits)).toEqual(sigSec);

        // 4. Probe's secure_units match BOTH unrestricted Secure read AND exact probe-units Secure read.
        const fromSec = expectedSecureUnitsFromRead(readSec, archive.metaByItemId);
        const fromProbeUnits = expectedSecureUnitsFromRead(readProbeUnits, archive.metaByItemId);
        expect(probeMeta.secure_units).toEqual(fromSec.units);
        expect(probeMeta.secure_units).toEqual(fromProbeUnits.units);
        expect(probeMeta.omitted_secure_count).toBe(fromSec.secureRowCount);
        expect(probeMeta.omitted_secure_count).toBe(fromProbeUnits.secureRowCount);

        return readSec;
      };

      // Form 1: `item_ids`
      const rng = mulberry32(seed ^ 0x55aa);
      const shuffledIds = [...archive.items.map((it) => it.itemId)];
      for (let i = shuffledIds.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [shuffledIds[i], shuffledIds[j]] = [shuffledIds[j]!, shuffledIds[i]!];
      }
      await assertProbeAndPageInvariance({ item_ids: shuffledIds.slice(0, 8) });
      await assertProbeAndPageInvariance({
        item_ids: [
          archive.secureChatItems[0]!.itemId,
          archive.secureStandaloneItems[0]!.itemId,
          archive.secureChatItems[1]!.itemId,
          archive.secureStandaloneItems[1]!.itemId,
        ],
      });
      await assertProbeAndPageInvariance({
        item_ids: archive.privateItems.slice(0, 3).map((it) => it.itemId),
      });

      // Form 2: `span`
      await assertProbeAndPageInvariance({
        span: {
          item_id: archive.secureStandaloneItems[0]!.itemId,
          start_char: 0,
          end_char: 12,
          widen: 'none',
        },
      });
      await assertProbeAndPageInvariance({
        span: {
          item_id: archive.secureChatItems[0]!.itemId,
          start_char: 0,
          end_char: 10,
          widen: 'section',
        },
      });
      await assertProbeAndPageInvariance({
        span: {
          item_id: archive.privateItems[0]!.itemId,
          start_char: 0,
          end_char: 12,
          widen: 'none',
        },
      });

      // Form 3: `conversation_id`
      for (const conv of archive.conversations) {
        await assertProbeAndPageInvariance({ conversation_id: conv.id });
        await assertProbeAndPageInvariance({ conversation_id: conv.id, last_n: 2 });
      }

      // Form 4: `filter` with `order` and `cursor` across multiple pages (where Secure texts cut pages).
      for (const order of ['newest_first', 'oldest_first'] as const) {
        let cursor: string | undefined;
        let pages = 0;
        while (pages < 6) {
          const realPage = await assertProbeAndPageInvariance({
            filter: { source: PROBE_SOURCE_ID },
            order,
            last_n: 10,
            ...(cursor !== undefined ? { cursor } : {}),
          });
          pages += 1;
          if (!realPage.next_cursor) break;
          cursor = realPage.next_cursor;
        }
        expect(pages).toBeGreaterThanOrEqual(2);
      }

      // Call registry invariance: probe never inserts or overwrites a call_id entry and ignores call_id.
      const privItem = archive.privateItems[0]!;
      const secItem = archive.secureStandaloneItems[0]!;
      const sharedCallId = `a30-probe-registry-${seed}`;

      const probeFirst = await verbs.read(
        metaScope,
        { item_ids: [privItem.itemId], call_id: sharedCallId },
        { probe: true },
      );
      expect(probeFirst.status).toBe('done');
      if (probeFirst.status === 'done') {
        expect(probeFirst.items).toEqual([]);
      }

      const realAfterProbe = await resolveRealRead((call_id) =>
        verbs.read(privateScope, { item_ids: [privItem.itemId], call_id: call_id ?? sharedCallId }),
      );
      expect(realAfterProbe.items).toHaveLength(1);
      expect(realAfterProbe.items[0]?.item_id).toBe(privItem.itemId);
      expect(realAfterProbe.items[0]?.text ?? '').toContain(privItem.bodyCanary);

      const freshnessBeforeReuse = standIns.getFreshnessCalls();
      const modelsBeforeReuse = standIns.getModelCalls();
      const probeOnUsedCallId = await verbs.read(
        metaScope,
        { item_ids: [secItem.itemId], call_id: sharedCallId },
        { probe: true },
      );
      expect(probeOnUsedCallId.status).toBe('done');
      if (probeOnUsedCallId.status === 'done') {
        expect(probeOnUsedCallId.items).toEqual([]);
        expect(probeOnUsedCallId.secure_units).toEqual([
          { unit: secItem.unit, title: secItem.unitTitle },
        ]);
      }
      expect(standIns.getFreshnessCalls()).toBe(freshnessBeforeReuse);
      expect(standIns.getModelCalls()).toBe(modelsBeforeReuse);

      // Unminted scope with probe: true is refused before any store call.
      const forgedScope = {
        maxLevel: LEVEL_PRIVATE,
        callerId: 'forged-probe',
        metadataOnly: true,
      } as unknown as ReadScope;
      recording.clearCalls();
      await expect(
        verbs.read(forgedScope, { item_ids: [privItem.itemId] }, { probe: true }),
      ).rejects.toThrow(/ReadScope|unminted/i);
      expect(recording.getCalls()).toEqual([]);

      // probe on list, search, answer, and resolveNames throws without starting work or calling store.
      const freshnessBeforeErr = standIns.getFreshnessCalls();
      const modelsBeforeErr = standIns.getModelCalls();
      for (const scope of [metaScope, privateScope]) {
        recording.clearCalls();
        await expect(
          verbs.list(scope, { kind: 'items', source: PROBE_SOURCE_ID }, { probe: true }),
        ).rejects.toThrow();
        await expect(
          verbs.search(scope, { query: privItem.bodyCanary }, { probe: true }),
        ).rejects.toThrow();
        await expect(
          verbs.answer(
            scope,
            { question: 'Summarize', item_ids: [privItem.itemId] },
            { probe: true },
          ),
        ).rejects.toThrow();
        await expect(
          verbs.resolveNames(scope, 'Atlas', ['conversation'], { probe: true }),
        ).rejects.toThrow();
        expect(recording.getCalls()).toEqual([]);
      }
      expect(standIns.getFreshnessCalls()).toBe(freshnessBeforeErr);
      expect(standIns.getModelCalls()).toBe(modelsBeforeErr);
    } finally {
      await rawStore.close();
    }
  });
}

export function registerVerbsProbeConformance(makeVerbs: VerbsFactory): void {
  test(
    'A30/probe & paging: pages are identical across every scope, probe requires metadata scope' +
      ' with zero store calls on refusal, and matches both Secure and exact-unit Secure reads',
    async () => {
      let createVerbs!: CreateVerbs;
      let makeStore!: StoreFactory;
      await withTempDir('olympus-verbs-a30-probe-init-', async (initDir) => {
        const harness = await makeVerbs(initDir);
        try {
          createVerbs = harness.createVerbs;
          makeStore = harness.makeStore;
        } finally {
          await harness.cleanup?.();
        }
      });

      for (const seed of PROBE_ARCHIVE_SEEDS) {
        await runArchiveProbeCase({ seed, createVerbs, makeStore });
      }
    },
  );
}
