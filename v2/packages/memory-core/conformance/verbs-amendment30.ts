// Verbs Amendment 30 conformance suite (parts D & E):
// - single-selector exclusivity on `read` and `answer` (with zero store calls on refusal),
// - `item_ids` bound (`READ_MAX_ITEMS + 1` refused on both `read` and `answer`),
// - `omitted_reason: 'unreadable'` vs `'pending_extract'`, `'names_only'`, and ready-empty
//   across list cards, search hits, and read payloads.

import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  ModelCallError,
  type ModelJob,
  type ModelJobInputMap,
  type ModelRouter,
  type ModelRunResult,
  type ModelSpec,
} from '../src/contracts/model-provider.ts';
import type { CreateVerbs } from '../src/contracts/verbs.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  type ExtractErrorCode,
  LEVEL_PRIVATE,
  createPrivateReadScope,
  type AnswerInput,
  type ReadInput,
  type VerbOutcome,
} from '../src/types.ts';
import { createScriptedSecretScreen, type StoreFactory } from './store.ts';
import { wrapRecordingStore } from './verbs-probe.ts';
import type { VerbsFactory } from './verbs.ts';

const VERBS_A30_SOURCE = 'synthetic-verbs-a30';

const SYNTHETIC_ANSWER_SPEC: ModelSpec = {
  short_name: 'synthetic-answer',
  provider: 'synthetic-local',
  provider_model_id: 'synthetic-answer-v1',
  trust_kind: 'local',
  trust_label: 'Local synthetic',
  capabilities: {},
};

function makeAnswerModelRouter(): ModelRouter {
  return {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      if (job === 'answer') {
        const answerIn = input as ModelJobInputMap['answer'];
        const first = answerIn.evidence[0];
        return {
          job,
          output: {
            text: `Synthetic answer for "${answerIn.question}" (${answerIn.evidence.length} chunks).`,
            citations: first
              ? [
                  {
                    item_id: first.item_id,
                    start_char: first.start_char,
                    end_char: first.end_char,
                  },
                ]
              : [],
          } as unknown as ModelRunResult<J>['output'],
          model_short_name: SYNTHETIC_ANSWER_SPEC.short_name,
          provider: SYNTHETIC_ANSWER_SPEC.provider,
          latency_ms: 1,
          spend: { bucket: 'local', cost_microusd: 0 },
        };
      }
      throw new ModelCallError(`unconfigured job "${job}"`, {
        kind: 'unavailable',
        provider: 'synthetic-local',
        model_short_name: 'none',
        retryable: false,
      });
    },
    getActiveModel(job: ModelJob): ModelSpec | null {
      return job === 'answer' ? SYNTHETIC_ANSWER_SPEC : null;
    },
    listJobAssignments() {
      return [
        {
          job: 'answer',
          chain: [SYNTHETIC_ANSWER_SPEC],
          active: SYNTHETIC_ANSWER_SPEC,
          reason: 'synthetic test',
        },
      ];
    },
  };
}

async function resolveDone<T>(
  invoke: (callId?: string) => Promise<VerbOutcome<T>>,
): Promise<{ readonly status: 'done' } & T> {
  let callId: string | undefined;
  for (let i = 0; i < 8; i += 1) {
    const out = await invoke(callId);
    if (out.status === 'done') return out;
    callId = out.call_id;
  }
  throw new Error('Verb did not reach status: done within 8 polls');
}

async function resolveFactories(
  makeVerbs: VerbsFactory,
): Promise<{ readonly createVerbs: CreateVerbs; readonly makeStore: StoreFactory }> {
  let createVerbs!: CreateVerbs;
  let makeStore!: StoreFactory;
  await withTempDir('olympus-verbs-a30-init-', async (initDir) => {
    const harness = await makeVerbs(initDir);
    try {
      createVerbs = harness.createVerbs;
      makeStore = harness.makeStore;
    } finally {
      await harness.cleanup?.();
    }
  });
  return { createVerbs, makeStore };
}

async function expectRefusalNamingFields(
  call: () => Promise<unknown>,
  expectedFields: readonly string[],
  getStoreCalls: () => readonly unknown[],
  label: string,
): Promise<void> {
  let threw = false;
  let thrown: unknown;
  try {
    await call();
  } catch (err) {
    threw = true;
    thrown = err;
  }
  if (!threw) {
    throw new Error(`Expected ${label} to be refused, but it resolved`);
  }
  const msg = thrown instanceof Error ? thrown.message : String(thrown);
  for (const field of expectedFields) {
    if (!msg.includes(field)) {
      throw new Error(`Expected refusal for ${label} to name "${field}", got: ${msg}`);
    }
  }
  expect(getStoreCalls()).toEqual([]);
}

export function registerVerbsAmendment30Conformance(makeVerbs: VerbsFactory): void {
  test(
    'A30/D-1 & D-2: read and answer enforce single-selector exclusivity (all pairs, triple, none)' +
      ' and READ_MAX_ITEMS cap with zero store calls on refusal',
    async () => {
      const { createVerbs, makeStore } = await resolveFactories(makeVerbs);
      await withTempDir('olympus-verbs-a30-selectors-', async (dir) => {
        const limits = Object.freeze({ ...DEFAULT_LIMITS });
        const rawStore = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen(),
          limits,
        });
        const recording = wrapRecordingStore(rawStore);
        try {
          const account = await rawStore.upsertAccount({
            source: VERBS_A30_SOURCE,
            part: 'default',
            external_account_id: 'acct-a30-sel',
            display_name: 'A30 Selector Account',
          });
          const conv = await rawStore.upsertConversation({
            account_id: account.id,
            external_id: 'conv-a30-sel',
            kind: 'dm',
            title: 'A30 Selector Chat',
          });
          const baseTs = Date.UTC(2026, 11, 9, 6, 0);
          const itemIds: string[] = [];
          for (let i = 0; i < limits.READ_MAX_ITEMS + 2; i += 1) {
            const body = `A30_SEL_TOKEN item number ${i} details for reading and answering.`;
            const hash = `h-a30-sel-${i}`;
            const written = await rawStore.upsertItem({
              account_id: account.id,
              source: VERBS_A30_SOURCE,
              external_id: `a30-sel-item-${i}`,
              conversation_id: i < 3 ? conv.id : null,
              media_kind: i < 3 ? 'text' : 'document',
              title: `A30 Sel Item ${i}`,
              body_text: body,
              body_hash: hash,
              authored_at: baseTs + i * 1000,
              saved_at: baseTs + i * 1000,
              extract_status: 'ready',
              chunks: [
                {
                  chunk_index: 0,
                  start_char: 0,
                  end_char: body.length,
                  text: body,
                  text_hash: `ch-${hash}`,
                  index_version: 'v1',
                },
              ],
            });
            await rawStore.recordJudgeVerdict({
              item_id: written.item_id,
              judged_hash: hash,
              level: LEVEL_PRIVATE,
              judge_version: 'conformance-a30',
              model: 'synthetic-judge',
            });
            itemIds.push(written.item_id);
          }

          const verbs = createVerbs({
            store: recording.store,
            models: makeAnswerModelRouter(),
            limits,
          });
          const privScope = createPrivateReadScope('a30-sel-priv');

          const sampleSpan = {
            item_id: itemIds[0]!,
            start_char: 0,
            end_char: 15,
            widen: 'none' as const,
          };
          const sampleItemIds = [itemIds[0]!];
          const sampleConvId = conv.id;
          const sampleFilter = { source: VERBS_A30_SOURCE };

          // 1. read: each of the four forms alone works as today, plus empty item_ids returns nothing.
          const readSpan = await resolveDone((call_id) =>
            verbs.read(privScope, { span: sampleSpan, call_id }),
          );
          expect(readSpan.items).toHaveLength(1);

          const readIds = await resolveDone((call_id) =>
            verbs.read(privScope, { item_ids: sampleItemIds, call_id }),
          );
          expect(readIds.items).toHaveLength(1);

          const readEmptyIds = await resolveDone((call_id) =>
            verbs.read(privScope, { item_ids: [], call_id }),
          );
          expect(readEmptyIds.items).toEqual([]);
          expect(readEmptyIds.omitted_secure_count).toBe(0);

          const readConv = await resolveDone((call_id) =>
            verbs.read(privScope, { conversation_id: sampleConvId, call_id }),
          );
          expect((readConv.messages ?? []).length).toBeGreaterThanOrEqual(1);

          const readFilter = await resolveDone((call_id) =>
            verbs.read(privScope, { filter: sampleFilter, call_id }),
          );
          expect(readFilter.items.length + (readFilter.messages ?? []).length).toBeGreaterThan(0);

          // read: no form at all is refused with zero store calls.
          for (const emptyInput of [{}, { order: 'newest_first' }] as readonly ReadInput[]) {
            recording.clearCalls();
            await expectRefusalNamingFields(
              () => verbs.read(privScope, emptyInput),
              [],
              recording.getCalls,
              `read(${JSON.stringify(emptyInput)})`,
            );
          }

          // read: all six pairs (plus empty item_ids paired with filter) refused, naming fields, 0 store calls.
          const readPairs: readonly {
            readonly fields: readonly [string, string];
            readonly input: ReadInput;
          }[] = [
            { fields: ['span', 'item_ids'], input: { span: sampleSpan, item_ids: sampleItemIds } },
            {
              fields: ['span', 'conversation_id'],
              input: { span: sampleSpan, conversation_id: sampleConvId },
            },
            { fields: ['span', 'filter'], input: { span: sampleSpan, filter: sampleFilter } },
            {
              fields: ['item_ids', 'conversation_id'],
              input: { item_ids: sampleItemIds, conversation_id: sampleConvId },
            },
            {
              fields: ['item_ids', 'filter'],
              input: { item_ids: sampleItemIds, filter: sampleFilter },
            },
            {
              fields: ['item_ids', 'filter'],
              input: { item_ids: [], filter: sampleFilter },
            },
            {
              fields: ['conversation_id', 'filter'],
              input: { conversation_id: sampleConvId, filter: sampleFilter },
            },
          ];
          for (const pair of readPairs) {
            recording.clearCalls();
            await expectRefusalNamingFields(
              () => verbs.read(privScope, pair.input),
              pair.fields,
              recording.getCalls,
              `read(${pair.fields.join('+')})`,
            );
          }

          // 2. answer: none means everything; each form alone works.
          const ansNone = await resolveDone((call_id) =>
            verbs.answer(privScope, { question: 'What does A30_SEL_TOKEN say?', call_id }),
          );
          expect(ansNone.answer.length).toBeGreaterThan(0);

          const ansIds = await resolveDone((call_id) =>
            verbs.answer(privScope, {
              question: 'Summarize item 0',
              item_ids: sampleItemIds,
              call_id,
            }),
          );
          expect(ansIds.answer.length).toBeGreaterThan(0);

          const ansConv = await resolveDone((call_id) =>
            verbs.answer(privScope, {
              question: 'Summarize chat',
              conversation_id: sampleConvId,
              call_id,
            }),
          );
          expect(ansConv.answer.length).toBeGreaterThan(0);

          const ansFilter = await resolveDone((call_id) =>
            verbs.answer(privScope, {
              question: 'Summarize source',
              filter: sampleFilter,
              call_id,
            }),
          );
          expect(ansFilter.answer.length).toBeGreaterThan(0);

          // answer: all three pairs and all three together refused, naming fields, 0 store calls.
          const answerCombos: readonly {
            readonly fields: readonly string[];
            readonly input: AnswerInput;
          }[] = [
            {
              fields: ['item_ids', 'conversation_id'],
              input: {
                question: 'Check pair',
                item_ids: sampleItemIds,
                conversation_id: sampleConvId,
              },
            },
            {
              fields: ['item_ids', 'filter'],
              input: { question: 'Check pair', item_ids: sampleItemIds, filter: sampleFilter },
            },
            {
              fields: ['conversation_id', 'filter'],
              input: {
                question: 'Check pair',
                conversation_id: sampleConvId,
                filter: sampleFilter,
              },
            },
            {
              fields: ['item_ids', 'conversation_id', 'filter'],
              input: {
                question: 'Check triple',
                item_ids: sampleItemIds,
                conversation_id: sampleConvId,
                filter: sampleFilter,
              },
            },
          ];
          for (const combo of answerCombos) {
            recording.clearCalls();
            await expectRefusalNamingFields(
              () => verbs.answer(privScope, combo.input),
              combo.fields,
              recording.getCalls,
              `answer(${combo.fields.join('+')})`,
            );
          }

          // 3. item_ids of READ_MAX_ITEMS accepted; READ_MAX_ITEMS + 1 refused on read and answer with 0 store calls.
          const exactCapIds = itemIds.slice(0, limits.READ_MAX_ITEMS);
          const overCapIds = itemIds.slice(0, limits.READ_MAX_ITEMS + 1);

          const readAtCap = await resolveDone((call_id) =>
            verbs.read(privScope, { item_ids: exactCapIds, call_id }),
          );
          expect(readAtCap.items).toHaveLength(limits.READ_MAX_ITEMS);

          const ansAtCap = await resolveDone((call_id) =>
            verbs.answer(privScope, {
              question: 'Summarize cap items',
              item_ids: exactCapIds,
              call_id,
            }),
          );
          expect(ansAtCap.answer.length).toBeGreaterThan(0);

          recording.clearCalls();
          await expectRefusalNamingFields(
            () => verbs.read(privScope, { item_ids: overCapIds }),
            [],
            recording.getCalls,
            'read(item_ids: READ_MAX_ITEMS + 1)',
          );

          recording.clearCalls();
          await expectRefusalNamingFields(
            () =>
              verbs.answer(privScope, {
                question: 'Too many item_ids',
                item_ids: overCapIds,
              }),
            [],
            recording.getCalls,
            'answer(item_ids: READ_MAX_ITEMS + 1)',
          );
        } finally {
          await rawStore.close();
        }
      });
    },
  );

  test(
    'A30/E: omitted_reason reports unreadable for failed/skipped extracts, pending_extract for pending,' +
      ' names_only for names-only folders, and none for ready empty items across list, search, and read',
    async () => {
      const { createVerbs, makeStore } = await resolveFactories(makeVerbs);
      await withTempDir('olympus-verbs-a30-omitted-', async (dir) => {
        const limits = Object.freeze({ ...DEFAULT_LIMITS });
        const store = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen(),
          limits,
        });
        try {
          const account = await store.upsertAccount({
            source: VERBS_A30_SOURCE,
            part: 'default',
            external_account_id: 'acct-a30-omit',
            display_name: 'A30 Omitted Account',
          });
          const fullFolder = await store.upsertFolder({
            account_id: account.id,
            external_id: 'fld-a30-full',
            grouping_kind: 'folder',
            name: 'Full Archive',
            path: '/Full Archive',
            sync_mode: 'full',
          });
          const namesOnlyFolder = await store.upsertFolder({
            account_id: account.id,
            external_id: 'fld-a30-names-only',
            grouping_kind: 'folder',
            name: 'Names Only Vault',
            path: '/Names Only Vault',
            sync_mode: 'names_only',
          });

          const baseTs = Date.UTC(2026, 11, 9, 6, 30);
          const seedBodylessPrivate = async (spec: {
            readonly extId: string;
            readonly title: string;
            readonly extractStatus: 'failed' | 'skipped' | 'pending' | 'ready';
            readonly folderId: string;
            readonly extractError?: ExtractErrorCode;
            readonly offset: number;
          }): Promise<string> => {
            const written = await store.upsertItem({
              account_id: account.id,
              source: VERBS_A30_SOURCE,
              external_id: spec.extId,
              media_kind: 'document',
              title: spec.title,
              body_text: null,
              body_hash: null,
              authored_at: baseTs + spec.offset * 1000,
              saved_at: baseTs + spec.offset * 1000,
              extract_status: spec.extractStatus,
              extract_error: spec.extractError ?? null,
              folder_ids: [spec.folderId],
            });
            await store.upsertOwnerRule({
              target_kind: 'item',
              target_id: written.item_id,
              rule_kind: 'tier',
              tier: LEVEL_PRIVATE,
              source_origin: 'dashboard',
            });
            return written.item_id;
          };

          const cases = [
            {
              label: 'failed extract',
              token: 'A30_OMIT_FAILED_ALPHA',
              id: await seedBodylessPrivate({
                extId: 'a30-omit-failed',
                title: 'A30_OMIT_FAILED_ALPHA.pdf',
                extractStatus: 'failed',
                extractError: 'failed',
                folderId: fullFolder.id,
                offset: 1,
              }),
              expectedReason: 'unreadable' as const,
            },
            {
              label: 'skipped extract (not names-only)',
              token: 'A30_OMIT_SKIPPED_BETA',
              id: await seedBodylessPrivate({
                extId: 'a30-omit-skipped',
                title: 'A30_OMIT_SKIPPED_BETA.bin',
                extractStatus: 'skipped',
                folderId: fullFolder.id,
                offset: 2,
              }),
              expectedReason: 'unreadable' as const,
            },
            {
              label: 'pending extract',
              token: 'A30_OMIT_PENDING_GAMMA',
              id: await seedBodylessPrivate({
                extId: 'a30-omit-pending',
                title: 'A30_OMIT_PENDING_GAMMA.pdf',
                extractStatus: 'pending',
                folderId: fullFolder.id,
                offset: 3,
              }),
              expectedReason: 'pending_extract' as const,
            },
            {
              label: 'ready with no text',
              token: 'A30_OMIT_READY_DELTA',
              id: await seedBodylessPrivate({
                extId: 'a30-omit-ready',
                title: 'A30_OMIT_READY_DELTA.txt',
                extractStatus: 'ready',
                folderId: fullFolder.id,
                offset: 4,
              }),
              expectedReason: undefined,
            },
            {
              label: 'names-only skipped',
              token: 'A30_OMIT_NAMES_ONLY_EPSILON',
              id: await seedBodylessPrivate({
                extId: 'a30-omit-names-only',
                title: 'A30_OMIT_NAMES_ONLY_EPSILON.mov',
                extractStatus: 'skipped',
                folderId: namesOnlyFolder.id,
                offset: 5,
              }),
              expectedReason: 'names_only' as const,
            },
          ];

          const verbs = createVerbs({
            store,
            models: makeAnswerModelRouter(),
            limits,
          });
          const privScope = createPrivateReadScope('a30-omit-priv');

          const listed = await resolveDone((call_id) =>
            verbs.list(privScope, { kind: 'items', source: VERBS_A30_SOURCE, call_id }),
          );
          const readAll = await resolveDone((call_id) =>
            verbs.read(privScope, { item_ids: cases.map((c) => c.id), call_id }),
          );

          for (const c of cases) {
            // 1. List card
            const card = (listed.items ?? []).find((it) => it.item_id === c.id);
            expect(card).toBeDefined();
            expect(card?.preview).toBeNull();
            expect(card?.omitted_reason).toBe(c.expectedReason);

            // 2. Search hit (found by title)
            const searched = await resolveDone((call_id) =>
              verbs.search(privScope, { query: c.token, call_id }),
            );
            const hit = searched.hits.find((h) => h.item_id === c.id);
            expect(hit).toBeDefined();
            expect(hit?.snippet).toBeNull();
            expect(hit?.omitted_reason).toBe(c.expectedReason);

            // 3. Read payload
            const payload = readAll.items.find((p) => p.item_id === c.id);
            expect(payload).toBeDefined();
            expect(payload?.text).toBeNull();
            expect(payload?.omitted_reason).toBe(c.expectedReason);
          }
        } finally {
          await store.close();
        }
      });
    },
  );
}
