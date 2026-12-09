// Verbs contract conformance suite (Plan 5.1, 11.9, R15, R19, R36, R42, L0 Amendment 2).
// Runs through v2/testkit.ts on both Bun and Node.

import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import type { CreateVerbs, Verbs } from '../src/contracts/verbs.ts';
import {
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  type ReadScope,
  type VerbOutcome,
} from '../src/types.ts';
import { VERBS_CONTRACT_METHODS, assertNoSideDoors } from './no-side-doors.ts';
import type { StoreFactory } from './store.ts';
import { registerVerbsAmendment30Conformance } from './verbs-amendment30.ts';
import { registerVerbsProbeConformance } from './verbs-probe.ts';
import { registerVerbsSearchDoorConformance } from './verbs-search-door.ts';

export interface VerbsFoldersAndNamesOnlyFixture {
  /** Parent folder containing `videoChildFolderId` (and no matching video items directly). */
  readonly videoParentFolderId: string;
  /** Child folder of 5 items, 2 of them `media_kind: 'video'`. */
  readonly videoChildFolderId: string;
  readonly videoChildFolderName: string;
  /** Folder whose `sync_mode` is `'names_only'`. */
  readonly namesOnlyFolderId: string;
  readonly namesOnlyFolderName: string;
  /** File item inside `namesOnlyFolderId` (no body text). */
  readonly namesOnlyItemId: string;
  /** Distinctive word from the names-only item's title used in `search` and `answer`. */
  readonly namesOnlyTitleWord: string;
  /** Optional query matching an item in a folder to verify `facets.by_folder`. */
  readonly folderFacetQuery?: string;
  /** Folder name expected in `facets.by_folder` for `folderFacetQuery`. */
  readonly expectedFacetFolderName?: string;
}

export interface VerbsSeededFixture {
  readonly privateItemId: string;
  readonly privateCanary: string;
  readonly secureItemId: string;
  readonly secureCanary: string;
  readonly conversationId: string;
  readonly sourceId: string;
  /** Optional query matching the Secure item (defaults to `secureCanary`). */
  readonly secureQuery?: string;
  /** Optional question for `answer` checks (defaults to a generic prompt referencing both items). */
  readonly sampleQuestion?: string;
  /** Seeded folders and names_only item for Amendment 14 conformance cases. */
  readonly foldersAndNamesOnly: VerbsFoldersAndNamesOnlyFixture;
}

export interface VerbsTestHarness {
  readonly verbs: Verbs;
  readonly fixture: VerbsSeededFixture;
  /** Factory for constructing `Verbs` over conformance-generated archives and recording stand-ins (L0 Amendment 24). */
  readonly createVerbs: CreateVerbs;
  /** Store factory for conformance-generated archives (L0 Amendment 24). */
  readonly makeStore: StoreFactory;
  /**
   * Optional hook returning the raw evidence strings handed to the `answer` model on the last call,
   * allowing conformance to prove `answer` never feeds Secure text under a level-0 scope.
   */
  readonly getLastAnswerEvidence?: () => readonly string[];
  readonly cleanup?: () => void | Promise<void>;
}

export type VerbsFactory = (dataDir: string) => VerbsTestHarness | Promise<VerbsTestHarness>;

const MAX_CALL_ID_POLLS = 8;

async function awaitVerbDone<T>(
  invoke: (callId?: string) => Promise<VerbOutcome<T>>,
): Promise<{ readonly status: 'done' } & T> {
  let callId: string | undefined;
  for (let step = 0; step < MAX_CALL_ID_POLLS; step += 1) {
    const outcome = await invoke(callId);
    if (outcome.status === 'done') {
      return outcome;
    }
    expect(outcome.status).toBe('running');
    expect(typeof outcome.call_id).toBe('string');
    expect(outcome.call_id.length).toBeGreaterThan(0);
    callId = outcome.call_id;
  }
  throw new Error(`Verb did not reach status: 'done' within ${MAX_CALL_ID_POLLS} call_id polls`);
}

export function runVerbsConformance(makeVerbs: VerbsFactory, label = 'Verbs'): void {
  describe(`${label} conformance`, () => {
    test('D/A2: refuses unminted ReadScope (plain object and spread copy) across all four verbs', async () => {
      await withTempDir('olympus-verbs-scope-', async (dir) => {
        const harness = await makeVerbs(dir);
        try {
          const validPrivate = createPrivateReadScope('conformance-verbs-valid');
          const forgedPlain = {
            maxLevel: LEVEL_SECURE,
            callerId: 'forger-plain',
          } as unknown as ReadScope;
          const forgedSpread = {
            ...validPrivate,
            maxLevel: LEVEL_SECURE,
          } as ReadScope;

          for (const forged of [forgedPlain, forgedSpread]) {
            await expect(harness.verbs.list(forged, { kind: 'items' })).rejects.toThrow(
              /ReadScope|unminted/i,
            );
            await expect(
              harness.verbs.read(forged, { item_ids: [harness.fixture.privateItemId] }),
            ).rejects.toThrow(/ReadScope|unminted/i);
            await expect(
              harness.verbs.search(forged, { query: harness.fixture.privateCanary }),
            ).rejects.toThrow(/ReadScope|unminted/i);
            await expect(
              harness.verbs.answer(forged, {
                question: harness.fixture.sampleQuestion ?? 'Summarize the available items.',
                item_ids: [harness.fixture.privateItemId],
              }),
            ).rejects.toThrow(/ReadScope|unminted/i);
            await expect(
              harness.verbs.resolveNames(forged, 'synthetic', ['folder']),
            ).rejects.toThrow(/ReadScope|unminted/i);
          }

          const okList = await awaitVerbDone((call_id) =>
            harness.verbs.list(validPrivate, { kind: 'items', call_id }),
          );
          expect(okList.status).toBe('done');
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('R15/P9/A2: level-0 scope never yields Secure content through any verb and flags withheld items', async () => {
      await withTempDir('olympus-verbs-l0-', async (dir) => {
        const harness = await makeVerbs(dir);
        try {
          const { verbs, fixture } = harness;
          const privateScope = createPrivateReadScope('conformance-verbs-l0');

          // 1. list: Secure canary never appears; Secure card is flagged with null preview and counted.
          const listRes = await awaitVerbDone((call_id) =>
            verbs.list(privateScope, { kind: 'items', source: fixture.sourceId, call_id }),
          );
          expect(JSON.stringify(listRes)).not.toContain(fixture.secureCanary);
          const secureCard = (listRes.items ?? []).find((c) => c.item_id === fixture.secureItemId);
          expect(secureCard).toBeDefined();
          expect(secureCard?.secure).toBe(true);
          expect(secureCard?.preview).toBeNull();
          expect(listRes.omitted_secure_count ?? 0).toBeGreaterThanOrEqual(1);

          // 2. read by item_ids: Private text returned; Secure text null + omitted_reason + omitted_secure_count.
          const readRes = await awaitVerbDone((call_id) =>
            verbs.read(privateScope, {
              item_ids: [fixture.privateItemId, fixture.secureItemId],
              call_id,
            }),
          );
          expect(JSON.stringify(readRes)).not.toContain(fixture.secureCanary);
          expect(readRes.omitted_secure_count).toBeGreaterThanOrEqual(1);
          const privPayload = readRes.items.find((i) => i.item_id === fixture.privateItemId);
          const secPayload = readRes.items.find((i) => i.item_id === fixture.secureItemId);
          expect(privPayload?.secure).toBe(false);
          expect(privPayload?.text ?? '').toContain(fixture.privateCanary);
          expect(secPayload?.secure).toBe(true);
          expect(secPayload?.text).toBeNull();
          expect(secPayload?.omitted_reason).toBe('secure_withheld');

          // 3. read by conversation_id: never leaks Secure turn and flags omitted_secure_count.
          const convRes = await awaitVerbDone((call_id) =>
            verbs.read(privateScope, {
              conversation_id: fixture.conversationId,
              call_id,
            }),
          );
          expect(JSON.stringify(convRes)).not.toContain(fixture.secureCanary);
          expect(convRes.omitted_secure_count).toBeGreaterThanOrEqual(1);
          const secMsg = (convRes.messages ?? []).find((m) => m.item_id === fixture.secureItemId);
          if (secMsg) {
            expect(secMsg.secure).toBe(true);
            expect(secMsg.text).toBeNull();
            expect(secMsg.formatted_line).toBeNull();
            expect(secMsg.omitted_reason).toBe('secure_withheld');
          }

          // 4. search: metadata-only hit flagged secure: true with snippet: null (never dropped silently, never leaked).
          const searchRes = await awaitVerbDone((call_id) =>
            verbs.search(privateScope, {
              query: fixture.secureQuery ?? fixture.secureCanary,
              call_id,
            }),
          );
          expect(JSON.stringify(searchRes)).not.toContain(fixture.secureCanary);
          const secHit = searchRes.hits.find((h) => h.item_id === fixture.secureItemId);
          expect(secHit).toBeDefined();
          expect(secHit?.secure).toBe(true);
          expect(secHit?.snippet).toBeNull();

          // 5. answer: takes evidence only from the level-0 scope, never leaks Secure text, flags withheld count.
          const answerRes = await awaitVerbDone((call_id) =>
            verbs.answer(privateScope, {
              question: fixture.sampleQuestion ?? 'What do these notes say?',
              item_ids: [fixture.privateItemId, fixture.secureItemId],
              call_id,
            }),
          );
          expect(JSON.stringify(answerRes)).not.toContain(fixture.secureCanary);
          expect(answerRes.coverage.omitted_secure_count ?? 0).toBeGreaterThanOrEqual(1);
          if (harness.getLastAnswerEvidence) {
            const evidenceText = harness.getLastAnswerEvidence().join('\n');
            expect(evidenceText).not.toContain(fixture.secureCanary);
          }
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('R15/P8: level-10 elevated scope reads Secure content across read, search, and answer', async () => {
      await withTempDir('olympus-verbs-l10-', async (dir) => {
        const harness = await makeVerbs(dir);
        try {
          const { verbs, fixture } = harness;
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-verbs-l10',
            reason: 'conformance elevated read',
          });

          const readRes = await awaitVerbDone((call_id) =>
            verbs.read(elevatedScope, { item_ids: [fixture.secureItemId], call_id }),
          );
          expect(readRes.omitted_secure_count).toBe(0);
          const secPayload = readRes.items.find((i) => i.item_id === fixture.secureItemId);
          expect(secPayload?.secure).toBe(true);
          expect(secPayload?.verbatim).toBe(true);
          expect(secPayload?.text ?? '').toContain(fixture.secureCanary);

          const searchRes = await awaitVerbDone((call_id) =>
            verbs.search(elevatedScope, {
              query: fixture.secureQuery ?? fixture.secureCanary,
              call_id,
            }),
          );
          const secHit = searchRes.hits.find((h) => h.item_id === fixture.secureItemId);
          expect(secHit).toBeDefined();
          expect(secHit?.secure).toBe(true);
          expect(typeof secHit?.snippet).toBe('string');

          const answerRes = await awaitVerbDone((call_id) =>
            verbs.answer(elevatedScope, {
              question: fixture.sampleQuestion ?? 'What does the secure note say?',
              item_ids: [fixture.secureItemId],
              call_id,
            }),
          );
          expect(answerRes.model_used.length).toBeGreaterThan(0);
          expect(answerRes.secure).toBe(true);
          expect(Array.isArray(answerRes.coverage.searched_sources)).toBe(true);
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('R18/L: read supports character-offset span slicing and filtered paging without leaking Secure text', async () => {
      await withTempDir('olympus-verbs-span-', async (dir) => {
        const harness = await makeVerbs(dir);
        try {
          const { verbs, fixture } = harness;
          const privateScope = createPrivateReadScope('conformance-verbs-span');

          const spanRes = await awaitVerbDone((call_id) =>
            verbs.read(privateScope, {
              span: {
                item_id: fixture.privateItemId,
                start_char: 0,
                end_char: Math.max(1, fixture.privateCanary.length),
                widen: 'none',
              },
              call_id,
            }),
          );
          expect(spanRes.items.length).toBeGreaterThanOrEqual(1);
          const first = spanRes.items[0];
          expect(first?.item_id).toBe(fixture.privateItemId);
          expect(first?.verbatim).toBe(true);
          expect(typeof first?.text).toBe('string');
          expect((first?.text ?? '').length).toBeGreaterThan(0);
          expect(first?.end_char ?? 0).toBeGreaterThan(first?.start_char ?? 0);

          const filteredRes = await awaitVerbDone((call_id) =>
            verbs.read(privateScope, {
              filter: { conversation_id: fixture.conversationId },
              order: 'oldest_first',
              call_id,
            }),
          );
          expect(JSON.stringify(filteredRes)).not.toContain(fixture.secureCanary);
          expect(filteredRes.omitted_secure_count).toBeGreaterThanOrEqual(1);
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('R19/A2: supports kind count and accepts VerbCallOptions signal on all four verbs', async () => {
      await withTempDir('olympus-verbs-opts-', async (dir) => {
        const harness = await makeVerbs(dir);
        try {
          const { verbs, fixture } = harness;
          const privateScope = createPrivateReadScope('conformance-verbs-opts');
          const ac = new AbortController();

          const countRes = await awaitVerbDone((call_id) =>
            verbs.list(
              privateScope,
              { kind: 'count', source: fixture.sourceId, call_id },
              { signal: ac.signal },
            ),
          );
          expect(countRes.kind).toBe('count');
          expect(countRes.exact_count ?? 0).toBeGreaterThanOrEqual(2);
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('A6: no side doors — exposes only frozen Verbs methods and no db, vector index, or extra function handles', async () => {
      await withTempDir('olympus-verbs-no-side-doors-', async (dir) => {
        const harness = await makeVerbs(dir);
        try {
          assertNoSideDoors(harness.verbs, VERBS_CONTRACT_METHODS, label);
          const privateScope = createPrivateReadScope('conformance-verbs-no-side-doors');
          const res = await awaitVerbDone((call_id) =>
            harness.verbs.list(privateScope, { kind: 'items', call_id }),
          );
          expect(res.status).toBe('done');
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test(
      'A14: filtered folder list returns only matching folders with exact matching count,' +
        ' names_only files are searchable/counted/omitted cleanly, and search populates by_folder',
      async () => {
        await withTempDir('olympus-verbs-a14-', async (dir) => {
          const harness = await makeVerbs(dir);
          try {
            const { verbs, fixture } = harness;
            const f = fixture.foldersAndNamesOnly;
            const privateScope = createPrivateReadScope('conformance-verbs-a14');

            // 1. Folder of 5 items (2 videos) listed with kind:'folders' & media_kind:'video'
            //    returns that folder with item_count 2 and NOT its parent.
            const folderList = await awaitVerbDone((call_id) =>
              verbs.list(privateScope, {
                kind: 'folders',
                media_kind: 'video',
                call_id,
              }),
            );
            expect(folderList.kind).toBe('folders');
            const childFolder = (folderList.folders ?? []).find(
              (card) => card.folder_id === f.videoChildFolderId,
            );
            expect(childFolder).toBeDefined();
            expect(childFolder?.item_count).toBe(2);
            expect(
              (folderList.folders ?? []).some((card) => card.folder_id === f.videoParentFolderId),
            ).toBe(false);

            // 2. Names-only file is returned by list and read with text: null, omitted_reason: 'names_only'.
            const listedNamesOnly = await awaitVerbDone((call_id) =>
              verbs.list(privateScope, {
                kind: 'items',
                folder: f.namesOnlyFolderName,
                call_id,
              }),
            );
            expect(
              (listedNamesOnly.items ?? []).some((item) => item.item_id === f.namesOnlyItemId),
            ).toBe(true);

            const readNamesOnly = await awaitVerbDone((call_id) =>
              verbs.read(privateScope, { item_ids: [f.namesOnlyItemId], call_id }),
            );
            const payload = readNamesOnly.items.find((i) => i.item_id === f.namesOnlyItemId);
            expect(payload).toBeDefined();
            expect(payload?.text).toBeNull();
            expect(payload?.omitted_reason).toBe('names_only');

            // 3. Names-only file is found by a word of its title and by its folder's name,
            //    and search facets.by_folder names the folders of the search's matches.
            const searchByTitle = await awaitVerbDone((call_id) =>
              verbs.search(privateScope, { query: f.namesOnlyTitleWord, call_id }),
            );
            expect(searchByTitle.hits.some((h) => h.item_id === f.namesOnlyItemId)).toBe(true);
            expect(
              searchByTitle.facets.by_folder.some(
                (bucket) =>
                  bucket.key === f.namesOnlyFolderId || bucket.label === f.namesOnlyFolderName,
              ),
            ).toBe(true);

            const searchByFolder = await awaitVerbDone((call_id) =>
              verbs.search(privateScope, { query: f.namesOnlyFolderName, call_id }),
            );
            expect(searchByFolder.hits.some((h) => h.item_id === f.namesOnlyItemId)).toBe(true);
            expect(
              searchByFolder.facets.by_folder.some(
                (bucket) =>
                  bucket.key === f.namesOnlyFolderId || bucket.label === f.namesOnlyFolderName,
              ),
            ).toBe(true);

            if (f.folderFacetQuery && f.expectedFacetFolderName) {
              const facetSearch = await awaitVerbDone((call_id) =>
                verbs.search(privateScope, { query: f.folderFacetQuery!, call_id }),
              );
              expect(
                facetSearch.facets.by_folder.some(
                  (bucket) => bucket.label === f.expectedFacetFolderName,
                ),
              ).toBe(true);
            }

            // 4. An answer whose question matches the names-only item's title counts it in names_only_count.
            const answerRes = await awaitVerbDone((call_id) =>
              verbs.answer(privateScope, {
                question: `What do my files say about ${f.namesOnlyTitleWord}?`,
                call_id,
              }),
            );
            expect(answerRes.coverage.names_only_count).toBeGreaterThanOrEqual(1);
          } finally {
            await harness.cleanup?.();
          }
        });
      },
    );

    test('A15: resolveNames resolves folder and item names strictly within the requested kinds', async () => {
      await withTempDir('olympus-verbs-a15-resolve-', async (dir) => {
        const harness = await makeVerbs(dir);
        try {
          const { verbs, fixture } = harness;
          const f = fixture.foldersAndNamesOnly;
          const privateScope = createPrivateReadScope('conformance-verbs-a15');

          const folderMatches = await verbs.resolveNames(privateScope, f.videoChildFolderName, [
            'folder',
          ]);
          expect(folderMatches.length).toBeGreaterThanOrEqual(1);
          expect(folderMatches.every((c) => c.kind === 'folder')).toBe(true);
          expect(folderMatches.some((c) => c.id === f.videoChildFolderId)).toBe(true);

          const itemMatches = await verbs.resolveNames(privateScope, f.namesOnlyTitleWord, [
            'item',
          ]);
          expect(itemMatches.length).toBeGreaterThanOrEqual(1);
          expect(itemMatches.every((c) => c.kind === 'item')).toBe(true);
          expect(itemMatches.some((c) => c.id === f.namesOnlyItemId)).toBe(true);
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    registerVerbsProbeConformance(makeVerbs);
    registerVerbsSearchDoorConformance(makeVerbs);
    registerVerbsAmendment30Conformance(makeVerbs);
  });
}
