// Verbs `read(..., { probe: true })` conformance suite (L0 Amendment 24, part B).
// Exercises generated archives across all four `ReadInput` forms (`item_ids`, `span`,
// chat window `conversation_id`, and `filter` with `order` and `cursor`), recording stand-ins
// for freshness and models, call-registry invariance, and rejection of `probe` on other verbs.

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
  createPrivateReadScope,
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

  // Guarantee coverage of every interesting combination (Secure in chat, Private in chat,
  // Secure standalone with title, Secure standalone with null title, Private standalone)
  // plus randomly generated items for this seed.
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

    const bodyCanary = `A24_PROBE_CANARY_${seed}_${i}`;
    const bodyText = `${bodyCanary} section alpha\n\nsecond paragraph for span slicing`;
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
      judge_version: 'conformance-a24-probe',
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

  return {
    conversations,
    items,
    metaByItemId,
    secureStandaloneItems: items.filter((it) => it.isSecure && it.conversationId === null),
    secureChatItems: items.filter((it) => it.isSecure && it.conversationId !== null),
    privateItems: items.filter((it) => !it.isSecure),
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
  await withTempDir(`olympus-verbs-a24-probe-${seed}-`, async (dir) => {
    const limits = Object.freeze({
      ...DEFAULT_LIMITS,
      READ_DEFAULT_WINDOW_MESSAGES: 4,
      LIST_DEFAULT_LIMIT: 4,
    });
    const store = await makeStore(dir, {
      secretScreen: createScriptedSecretScreen(),
      limits,
    });
    try {
      const archive = await seedGeneratedArchive(store, seed);
      const standIns = createRecordingStandIns();
      const clockMs = Date.UTC(2026, 11, 9, 5, 0);
      const verbs = createVerbs({
        store,
        models: standIns.models,
        freshness: standIns.freshness,
        connectorRegistry: createConnectorRegistry([makeOnAskDescriptor(PROBE_SOURCE_ID)]),
        limits,
        nowMs: () => clockMs,
      });

      const privateScope = createPrivateReadScope(`a24-probe-priv-${seed}`);
      const elevatedScope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: `a24-probe-sec-${seed}`,
        reason: 'baseline Secure read without secureUnits for probe equivalence',
      });

      let probeSeq = 0;
      const assertProbeMatchesRead = async (input: ReadInput): Promise<ReadResult> => {
        const realRead = await resolveRealRead((call_id) =>
          verbs.read(elevatedScope, { ...input, call_id }),
        );
        expect(realRead.secure_units).toBeUndefined();
        const { units: expectedUnits, secureRowCount } = expectedSecureUnitsFromRead(
          realRead,
          archive.metaByItemId,
        );

        const freshnessBefore = standIns.getFreshnessCalls();
        const modelsBefore = standIns.getModelCalls();
        probeSeq += 1;

        const probePriv = await verbs.read(
          privateScope,
          { ...input, call_id: `probe-ignored-priv-${seed}-${probeSeq}` },
          { probe: true },
        );
        expect(probePriv.status).toBe('done');
        if (probePriv.status !== 'done') throw new Error('Probe returned non-done outcome');
        expect(probePriv.items).toEqual([]);
        expect(probePriv.messages ?? []).toEqual([]);
        expect(probePriv.secure_units).toEqual(expectedUnits);
        expect(probePriv.omitted_secure_count).toBe(secureRowCount);
        const serializedPriv = JSON.stringify(probePriv);
        for (const item of archive.items) {
          expect(serializedPriv).not.toContain(item.bodyCanary);
        }
        expect(standIns.getFreshnessCalls()).toBe(freshnessBefore);
        expect(standIns.getModelCalls()).toBe(modelsBefore);

        const probeSec = await verbs.read(
          elevatedScope,
          { ...input, call_id: `probe-ignored-sec-${seed}-${probeSeq}` },
          { probe: true },
        );
        expect(probeSec.status).toBe('done');
        if (probeSec.status !== 'done') throw new Error('Probe returned non-done outcome');
        expect(probeSec.items).toEqual([]);
        expect(probeSec.messages ?? []).toEqual([]);
        expect(probeSec.secure_units).toEqual(expectedUnits);
        expect(standIns.getFreshnessCalls()).toBe(freshnessBefore);
        expect(standIns.getModelCalls()).toBe(modelsBefore);

        return realRead;
      };

      // 1. Input form: `item_ids` (mixed Secure chats, duplicate chat units, standalone Secure, Private).
      const rng = mulberry32(seed ^ 0x55aa);
      const shuffledIds = [...archive.items.map((it) => it.itemId)];
      for (let i = shuffledIds.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [shuffledIds[i], shuffledIds[j]] = [shuffledIds[j]!, shuffledIds[i]!];
      }
      await assertProbeMatchesRead({ item_ids: shuffledIds.slice(0, 8) });
      await assertProbeMatchesRead({
        item_ids: [
          archive.secureChatItems[0]!.itemId,
          archive.secureStandaloneItems[0]!.itemId,
          archive.secureChatItems[1]!.itemId,
          archive.secureStandaloneItems[1]!.itemId,
        ],
      });
      await assertProbeMatchesRead({
        item_ids: archive.privateItems.slice(0, 3).map((it) => it.itemId),
      });

      // 2. Input form: `span` (Secure standalone, Secure chat, Private, with both widen modes).
      await assertProbeMatchesRead({
        span: {
          item_id: archive.secureStandaloneItems[0]!.itemId,
          start_char: 0,
          end_char: 12,
          widen: 'none',
        },
      });
      await assertProbeMatchesRead({
        span: {
          item_id: archive.secureChatItems[0]!.itemId,
          start_char: 0,
          end_char: 10,
          widen: 'section',
        },
      });
      await assertProbeMatchesRead({
        span: {
          item_id: archive.privateItems[0]!.itemId,
          start_char: 0,
          end_char: 12,
          widen: 'none',
        },
      });

      // 3. Input form: chat window (`conversation_id`, default and explicit `last_n`).
      for (const conv of archive.conversations) {
        await assertProbeMatchesRead({ conversation_id: conv.id });
        await assertProbeMatchesRead({ conversation_id: conv.id, last_n: 2 });
      }

      // 4. Input form: `filter` with `order` and `cursor` across multiple pages.
      for (const order of ['newest_first', 'oldest_first'] as const) {
        let cursor: string | undefined;
        let pages = 0;
        while (pages < 4) {
          const realPage = await assertProbeMatchesRead({
            filter: { source: PROBE_SOURCE_ID },
            order,
            last_n: 4,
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
      const sharedCallId = `a24-probe-registry-${seed}`;

      const probeFirst = await verbs.read(
        privateScope,
        { item_ids: [privItem.itemId], call_id: sharedCallId },
        { probe: true },
      );
      expect(probeFirst.status).toBe('done');
      if (probeFirst.status === 'done') {
        expect(probeFirst.items).toEqual([]);
      }

      // A real read with the same call_id must NOT see the empty probe result.
      const realAfterProbe = await resolveRealRead((call_id) =>
        verbs.read(privateScope, { item_ids: [privItem.itemId], call_id: call_id ?? sharedCallId }),
      );
      expect(realAfterProbe.items).toHaveLength(1);
      expect(realAfterProbe.items[0]?.item_id).toBe(privItem.itemId);
      expect(realAfterProbe.items[0]?.text ?? '').toContain(privItem.bodyCanary);

      // Probing with that already-used call_id ignores it and probes the requested Secure item.
      const freshnessBeforeReuse = standIns.getFreshnessCalls();
      const modelsBeforeReuse = standIns.getModelCalls();
      const probeOnUsedCallId = await verbs.read(
        privateScope,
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

      // Unminted scope with probe: true is still refused.
      const forgedScope = {
        maxLevel: LEVEL_SECURE,
        callerId: 'forged-probe',
      } as unknown as ReadScope;
      await expect(
        verbs.read(forgedScope, { item_ids: [privItem.itemId] }, { probe: true }),
      ).rejects.toThrow(/ReadScope|unminted/i);

      // Property 3: probe on list, search, answer, and resolveNames throws without starting work.
      const freshnessBeforeErr = standIns.getFreshnessCalls();
      const modelsBeforeErr = standIns.getModelCalls();
      await expect(
        verbs.list(privateScope, { kind: 'items', source: PROBE_SOURCE_ID }, { probe: true }),
      ).rejects.toThrow();
      await expect(
        verbs.search(privateScope, { query: privItem.bodyCanary }, { probe: true }),
      ).rejects.toThrow();
      await expect(
        verbs.answer(
          privateScope,
          { question: 'Summarize', item_ids: [privItem.itemId] },
          { probe: true },
        ),
      ).rejects.toThrow();
      await expect(
        verbs.resolveNames(privateScope, 'Atlas', ['conversation'], { probe: true }),
      ).rejects.toThrow();
      expect(standIns.getFreshnessCalls()).toBe(freshnessBeforeErr);
      expect(standIns.getModelCalls()).toBe(modelsBeforeErr);
    } finally {
      await store.close();
    }
  });
}

export function registerVerbsProbeConformance(makeVerbs: VerbsFactory): void {
  test(
    'A24/B: read probe matches Secure read units across generated archives and all four input forms,' +
      ' starts no work, leaves call registry unchanged, and throws on other verbs',
    async () => {
      let createVerbs!: CreateVerbs;
      let makeStore!: StoreFactory;
      await withTempDir('olympus-verbs-a24-probe-init-', async (initDir) => {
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
