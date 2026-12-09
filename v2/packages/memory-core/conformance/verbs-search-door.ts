// Single-door search, omitted_reason, person filter, pool_capped, degraded, and paged folder list
// conformance cases for Verbs (L0 Amendment 26, verbs side).
// Split from conformance/verbs.ts so each conformance file stays well under the 800-line ceiling.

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
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  type VerbOutcome,
} from '../src/types.ts';
import { toFloat32Bytes } from './store-isolation.ts';
import { createScriptedSecretScreen, type StoreFactory } from './store.ts';
import type { VerbsFactory } from './verbs.ts';

const VERBS_A26_SOURCE = 'synthetic-verbs-a26';

const SYNTHETIC_EMBED_SPEC: ModelSpec = {
  short_name: 'synthetic-embed',
  provider: 'synthetic-local',
  provider_model_id: 'synthetic-embed-v1',
  trust_kind: 'local',
  trust_label: 'Local synthetic',
  capabilities: {},
};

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

function makeEmbedRouter(mode: 'ok' | 'unavailable' | 'provider_error'): ModelRouter {
  return {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      if (job === 'embed') {
        if (mode === 'unavailable') {
          throw new ModelCallError('synthetic embed unavailable', {
            kind: 'unavailable',
            provider: 'synthetic-local',
            model_short_name: 'synthetic-embed',
            retryable: true,
          });
        }
        if (mode === 'provider_error') {
          throw new ModelCallError('synthetic embed hard failure', {
            kind: 'provider_error',
            provider: 'synthetic-local',
            model_short_name: 'synthetic-embed',
            retryable: false,
          });
        }
        const embedInput = input as ModelJobInputMap['embed'];
        return {
          job,
          output: {
            vectors: embedInput.items.map((item) => ({
              id: item.id,
              vector: new Float32Array([1, 0, 0, 0]),
              dim: 4,
            })),
          } as unknown as ModelRunResult<J>['output'],
          model_short_name: 'synthetic-embed',
          provider: 'synthetic-local',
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
      return job === 'embed' ? SYNTHETIC_EMBED_SPEC : null;
    },
    listJobAssignments() {
      return [
        {
          job: 'embed',
          chain: [SYNTHETIC_EMBED_SPEC],
          active: SYNTHETIC_EMBED_SPEC,
          reason: 'synthetic test',
        },
      ];
    },
  };
}

async function resolveFactories(
  makeVerbs: VerbsFactory,
): Promise<{ readonly createVerbs: CreateVerbs; readonly makeStore: StoreFactory }> {
  let createVerbs!: CreateVerbs;
  let makeStore!: StoreFactory;
  await withTempDir('olympus-verbs-a26-init-', async (initDir) => {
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

export function registerVerbsSearchDoorConformance(makeVerbs: VerbsFactory): void {
  test(
    'A26/verbs: names-only hit under kind/date filter, secure_withheld on card and hit,' +
      ' person filter matches store, and total_matching/by_folder equal store count',
    async () => {
      const { createVerbs, makeStore } = await resolveFactories(makeVerbs);
      await withTempDir('olympus-verbs-a26-core-', async (dir) => {
        const limits = Object.freeze({ ...DEFAULT_LIMITS });
        const store = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen(),
          limits,
        });
        try {
          await store.setActiveIndexVersion('v1');
          const account = await store.upsertAccount({
            source: VERBS_A26_SOURCE,
            part: 'default',
            external_account_id: 'acct-a26-verbs',
            display_name: 'Verbs A26 Account',
          });

          const namesOnlyRoot = await store.upsertFolder({
            account_id: account.id,
            external_id: 'fld-a26-no-root',
            grouping_kind: 'folder',
            name: 'Cold Media',
            path: '/Cold Media',
            sync_mode: 'names_only',
          });
          const namesOnlySub = await store.upsertFolder({
            account_id: account.id,
            external_id: 'fld-a26-no-sub',
            grouping_kind: 'folder',
            name: 'Rushes',
            parent_folder_id: namesOnlyRoot.id,
            path: '/Cold Media/Rushes',
            sync_mode: null,
          });
          const workFolder = await store.upsertFolder({
            account_id: account.id,
            external_id: 'fld-a26-work',
            grouping_kind: 'folder',
            name: 'Projects',
            path: '/Projects',
            sync_mode: 'full',
          });

          // 1. Names-only video in subfolder inside target date window + out-of-filter distractors.
          const inWindowTs = Date.UTC(2026, 6, 15);
          const namesOnlyVideo = await store.upsertItem({
            account_id: account.id,
            source: VERBS_A26_SOURCE,
            external_id: 'a26-no-vid',
            media_kind: 'video',
            title: 'KESTREL_REEL_Cut.mov',
            body_text: null,
            body_hash: null,
            authored_at: inWindowTs,
            saved_at: inWindowTs,
            extract_status: 'skipped',
            folder_ids: [namesOnlySub.id],
          });
          await store.upsertOwnerRule({
            target_kind: 'item',
            target_id: namesOnlyVideo.item_id,
            rule_kind: 'tier',
            tier: LEVEL_PRIVATE,
            source_origin: 'dashboard',
          });

          const wrongKind = await store.upsertItem({
            account_id: account.id,
            source: VERBS_A26_SOURCE,
            external_id: 'a26-no-doc',
            media_kind: 'document',
            title: 'KESTREL_REEL_Notes.pdf',
            body_text: null,
            body_hash: null,
            authored_at: inWindowTs,
            saved_at: inWindowTs,
            extract_status: 'skipped',
            folder_ids: [namesOnlySub.id],
          });
          const wrongDate = await store.upsertItem({
            account_id: account.id,
            source: VERBS_A26_SOURCE,
            external_id: 'a26-no-old',
            media_kind: 'video',
            title: 'KESTREL_REEL_Old.mov',
            body_text: null,
            body_hash: null,
            authored_at: Date.UTC(2024, 0, 1),
            saved_at: Date.UTC(2024, 0, 1),
            extract_status: 'skipped',
            folder_ids: [namesOnlySub.id],
          });

          // 2. Secure item: card (at any scope) and hit (at Private scope) say 'secure_withheld'.
          const secureBody = 'ORBITAL_SECURITY_MEMO restricted operational clause';
          const secureItem = await store.upsertItem({
            account_id: account.id,
            source: VERBS_A26_SOURCE,
            external_id: 'a26-sec-memo',
            media_kind: 'document',
            title: 'ORBITAL_SECURITY_MEMO Summary',
            body_text: secureBody,
            body_hash: 'h-a26-sec-memo',
            authored_at: inWindowTs + 1000,
            saved_at: inWindowTs + 1000,
            extract_status: 'ready',
            folder_ids: [workFolder.id],
            chunks: [
              {
                id: 'ch-a26-sec-memo',
                chunk_index: 0,
                start_char: 0,
                end_char: secureBody.length,
                heading: 'Restricted',
                text: secureBody,
                text_hash: 'ch-h-a26-sec-memo',
                embedding: toFloat32Bytes([0, 1, 0, 0]),
                embedding_model: 'synthetic-embed',
                embedding_dim: 4,
                index_version: 'v1',
              },
            ],
          });
          await store.recordJudgeVerdict({
            item_id: secureItem.item_id,
            judged_hash: 'h-a26-sec-memo',
            level: LEVEL_SECURE,
            judge_version: 'conformance-a26',
            model: 'synthetic-judge',
          });

          // 3. People: Alice sends itemA; Bob sends itemB that mentions "Alice" by name in title and body.
          const alice = await store.upsertPerson({
            display_name: 'Alice Merriweather',
            is_exchanged: true,
          });
          const bob = await store.upsertPerson({ display_name: 'Bob Park', is_exchanged: true });
          const aliceIdentity = await store.upsertIdentity({
            person_id: alice.id,
            kind: 'email',
            value_norm: 'alice.m@example.test',
            display_name: 'Alice Merriweather',
            name_source: 'contact',
            link_reason: 'explicit_link',
            source: VERBS_A26_SOURCE,
          });
          const bobIdentity = await store.upsertIdentity({
            person_id: bob.id,
            kind: 'email',
            value_norm: 'bob.p@example.test',
            display_name: 'Bob Park',
            name_source: 'contact',
            link_reason: 'explicit_link',
            source: VERBS_A26_SOURCE,
          });

          const aliceBody = 'ORBITAL trajectory numbers ready for review';
          const itemByAlice = await store.upsertItem({
            account_id: account.id,
            source: VERBS_A26_SOURCE,
            external_id: 'a26-alice-msg',
            sender_identity_id: aliceIdentity.id,
            media_kind: 'email',
            title: 'ORBITAL Update',
            body_text: aliceBody,
            body_hash: 'h-a26-alice',
            authored_at: inWindowTs + 2000,
            saved_at: inWindowTs + 2000,
            extract_status: 'ready',
            folder_ids: [workFolder.id],
            people: [{ person_id: alice.id, role: 'sender' }],
            chunks: [
              {
                id: 'ch-a26-alice',
                chunk_index: 0,
                start_char: 0,
                end_char: aliceBody.length,
                heading: null,
                text: aliceBody,
                text_hash: 'ch-h-a26-alice',
                embedding: toFloat32Bytes([1, 0, 0, 0]),
                embedding_model: 'synthetic-embed',
                embedding_dim: 4,
                index_version: 'v1',
              },
            ],
          });
          const bobBody = 'ORBITAL note mentioning Alice Merriweather in passing';
          const itemByBob = await store.upsertItem({
            account_id: account.id,
            source: VERBS_A26_SOURCE,
            external_id: 'a26-bob-msg',
            sender_identity_id: bobIdentity.id,
            media_kind: 'email',
            title: 'Alice ORBITAL Memo',
            body_text: bobBody,
            body_hash: 'h-a26-bob',
            authored_at: inWindowTs + 3000,
            saved_at: inWindowTs + 3000,
            extract_status: 'ready',
            folder_ids: [workFolder.id],
            people: [{ person_id: bob.id, role: 'sender' }],
            chunks: [
              {
                id: 'ch-a26-bob',
                chunk_index: 0,
                start_char: 0,
                end_char: bobBody.length,
                heading: null,
                text: bobBody,
                text_hash: 'ch-h-a26-bob',
                embedding: toFloat32Bytes([1, 0, 0, 0]),
                embedding_model: 'synthetic-embed',
                embedding_dim: 4,
                index_version: 'v1',
              },
            ],
          });
          await store.recordJudgeVerdict({
            item_id: itemByAlice.item_id,
            judged_hash: 'h-a26-alice',
            level: LEVEL_PRIVATE,
            judge_version: 'conformance-a26',
            model: 'synthetic-judge',
          });
          await store.recordJudgeVerdict({
            item_id: itemByBob.item_id,
            judged_hash: 'h-a26-bob',
            level: LEVEL_PRIVATE,
            judge_version: 'conformance-a26',
            model: 'synthetic-judge',
          });

          const verbs = createVerbs({
            store,
            models: makeEmbedRouter('ok'),
            limits,
          });
          const privScope = createPrivateReadScope('conformance-verbs-a26-priv');
          const secScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-verbs-a26-sec',
            reason: 'verify Secure card has no preview at any scope',
          });

          // Check 1: names-only file found by search with kind + date filter, hit says 'names_only'.
          const noSearch = await resolveDone((call_id) =>
            verbs.search(privScope, {
              query: 'KESTREL_REEL',
              filter: {
                media_kind: 'video',
                date_field: 'authored_at',
                after: Date.UTC(2026, 6, 1),
                before: Date.UTC(2026, 6, 30),
              },
              call_id,
            }),
          );
          const noHit = noSearch.hits.find((h) => h.item_id === namesOnlyVideo.item_id);
          expect(noHit).toBeDefined();
          expect(noHit?.snippet).toBeNull();
          expect(noHit?.omitted_reason).toBe('names_only');
          expect(noSearch.hits.some((h) => h.item_id === wrongKind.item_id)).toBe(false);
          expect(noSearch.hits.some((h) => h.item_id === wrongDate.item_id)).toBe(false);

          // Check 2: Secure item's card (at Private and Secure scopes) and hit (at Private scope) say 'secure_withheld'.
          for (const scope of [privScope, secScope]) {
            const listed = await resolveDone((call_id) =>
              verbs.list(scope, { kind: 'items', source: VERBS_A26_SOURCE, call_id }),
            );
            const secCard = (listed.items ?? []).find((c) => c.item_id === secureItem.item_id);
            expect(secCard).toBeDefined();
            expect(secCard?.secure).toBe(true);
            expect(secCard?.preview).toBeNull();
            expect(secCard?.omitted_reason).toBe('secure_withheld');
          }
          const secSearch = await resolveDone((call_id) =>
            verbs.search(privScope, { query: 'ORBITAL_SECURITY_MEMO', call_id }),
          );
          const secHit = secSearch.hits.find((h) => h.item_id === secureItem.item_id);
          expect(secHit).toBeDefined();
          expect(secHit?.snippet).toBeNull();
          expect(secHit?.omitted_reason).toBe('secure_withheld');

          // Check 3: search with person filter returns no item the store's filter would not.
          const personFilter = { person: alice.id };
          const storeAllowed = new Set(
            (
              await store.listItems(privScope, {
                filter: personFilter,
                limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
              })
            ).items.map((i) => i.id),
          );
          const personSearch = await resolveDone((call_id) =>
            verbs.search(privScope, { query: 'ORBITAL', filter: personFilter, call_id }),
          );
          expect(personSearch.hits.some((h) => h.item_id === itemByAlice.item_id)).toBe(true);
          expect(personSearch.hits.some((h) => h.item_id === itemByBob.item_id)).toBe(false);
          for (const hit of personSearch.hits) {
            expect(storeAllowed.has(hit.item_id)).toBe(true);
          }
          const aliceHit = personSearch.hits.find((h) => h.item_id === itemByAlice.item_id);
          expect(aliceHit?.person_tag).toBe('sent_by');

          // Check 4: total_matching and by_folder equal the store's count.
          const countQuery = { query: 'ORBITAL', filter: { source: VERBS_A26_SOURCE } };
          const storeCount = await store.countSearchMatches(privScope, countQuery);
          const verbSearch = await resolveDone((call_id) =>
            verbs.search(privScope, { ...countQuery, call_id }),
          );
          expect(verbSearch.total_matching).toBe(storeCount.total_matching);
          expect(verbSearch.facets.by_folder).toEqual(storeCount.facets.by_folder);
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A26/verbs: pool_capped is false with full meaning pool below word limits, unavailable embed' +
      ' degrades to word search with meaning_unavailable, and folder list pages by cursor',
    async () => {
      const { createVerbs, makeStore } = await resolveFactories(makeVerbs);
      await withTempDir('olympus-verbs-a26-pools-', async (dir) => {
        const limits = Object.freeze({
          ...DEFAULT_LIMITS,
          SEARCH_VECTOR_CANDIDATES: 3,
          SEARCH_FTS_CANDIDATES: 20,
          SEARCH_DEFAULT_LIMIT: 20,
        });
        const store = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen(),
          limits,
        });
        try {
          await store.setActiveIndexVersion('v1');
          const account = await store.upsertAccount({
            source: VERBS_A26_SOURCE,
            part: 'default',
            external_account_id: 'acct-a26-pools',
            display_name: 'Verbs A26 Pools Account',
          });
          const baseTs = Date.UTC(2026, 7, 1);

          // Seed 5 folders and 5 embedded items so:
          // - folder list with limit: 2 spans 3 pages;
          // - meaning pool (limit 3) is FULL (5 embedded items);
          // - only 1 item matches word 'QUARTZ_NEEDLE' (text & name pools well below 20).
          const expectedFolderIds: string[] = [];
          let needleItemId = '';
          for (let i = 0; i < 5; i += 1) {
            const fld = await store.upsertFolder({
              account_id: account.id,
              external_id: `fld-a26-page-${i}`,
              grouping_kind: 'folder',
              name: `Archive Shelf ${i}`,
              path: `/Archive Shelf ${i}`,
            });
            expectedFolderIds.push(fld.id);

            const body =
              i === 0
                ? 'QUARTZ_NEEDLE mineral report in shelf zero'
                : `Routine mineral entry number ${i}`;
            const hash = `h-a26-pool-${i}`;
            const written = await store.upsertItem({
              account_id: account.id,
              source: VERBS_A26_SOURCE,
              external_id: `a26-pool-${i}`,
              media_kind: 'document',
              title: i === 0 ? 'QUARTZ_NEEDLE Note' : `Shelf Note ${i}`,
              body_text: body,
              body_hash: hash,
              authored_at: baseTs + i * 1000,
              saved_at: baseTs + i * 1000,
              extract_status: 'ready',
              folder_ids: [fld.id],
              chunks: [
                {
                  id: `ch-a26-pool-${i}`,
                  chunk_index: 0,
                  start_char: 0,
                  end_char: body.length,
                  heading: null,
                  text: body,
                  text_hash: `ch-h-a26-pool-${i}`,
                  embedding: toFloat32Bytes([1, 0, 0, 0]),
                  embedding_model: 'synthetic-embed',
                  embedding_dim: 4,
                  index_version: 'v1',
                },
              ],
            });
            await store.recordJudgeVerdict({
              item_id: written.item_id,
              judged_hash: hash,
              level: LEVEL_PRIVATE,
              judge_version: 'conformance-a26',
              model: 'synthetic-judge',
            });
            if (i === 0) needleItemId = written.item_id;
          }

          const privScope = createPrivateReadScope('conformance-verbs-a26-pools');

          // Check 5: full meaning pool (3 of 5 vectors) with text/name pools below limits => pool_capped: false.
          const okVerbs = createVerbs({
            store,
            models: makeEmbedRouter('ok'),
            limits,
          });
          const fullVecSearch = await resolveDone((call_id) =>
            okVerbs.search(privScope, { query: 'QUARTZ_NEEDLE', call_id }),
          );
          expect(fullVecSearch.hits.some((h) => h.item_id === needleItemId)).toBe(true);
          expect(fullVecSearch.pool_capped).toBe(false);
          expect(fullVecSearch.degraded).toBeUndefined();

          // Check 6: embed answering 'unavailable' returns word hits and degraded: ['meaning_unavailable'].
          const degradedVerbs = createVerbs({
            store,
            models: makeEmbedRouter('unavailable'),
            limits,
          });
          const degSearch = await resolveDone((call_id) =>
            degradedVerbs.search(privScope, { query: 'QUARTZ_NEEDLE', call_id }),
          );
          expect(degSearch.hits.some((h) => h.item_id === needleItemId)).toBe(true);
          expect(degSearch.degraded).toEqual(['meaning_unavailable']);

          // Non-unavailable embed failure throws rather than degrading.
          const failingVerbs = createVerbs({
            store,
            models: makeEmbedRouter('provider_error'),
            limits,
          });
          await expect(
            failingVerbs.search(privScope, { query: 'QUARTZ_NEEDLE' }),
          ).rejects.toThrow();

          // Check 7: folder list of more than a page returns a cursor reaching the rest.
          const seenFolderIds: string[] = [];
          let cursor: string | undefined;
          let pages = 0;
          while (pages < 10) {
            const page = await resolveDone((call_id) =>
              okVerbs.list(privScope, {
                kind: 'folders',
                source: VERBS_A26_SOURCE,
                limit: 2,
                cursor,
                call_id,
              }),
            );
            pages += 1;
            expect(page.kind).toBe('folders');
            expect(page.total_matching).toBe(5);
            expect((page.folders ?? []).length).toBeLessThanOrEqual(2);
            for (const card of page.folders ?? []) seenFolderIds.push(card.folder_id);
            if (page.next_cursor === null) break;
            cursor = page.next_cursor;
          }
          expect(pages).toBeGreaterThanOrEqual(3);
          expect(seenFolderIds).toHaveLength(5);
          expect([...seenFolderIds].sort()).toEqual([...expectedFolderIds].sort());
        } finally {
          await store.close();
        }
      });
    },
  );
}
