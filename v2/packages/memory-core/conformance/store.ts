// Store contract conformance suite (Plan 3.1, 3.2, R8, R9, R10, R15, P10, P17, P21, freeze review A & D).
// Runs through v2/testkit.ts on both Bun and Node.

import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import type { SecretScreen, SecretScreenInput, SecretScreenResult } from '../src/contracts/secret-screen.ts';
import type { Store, UpsertChunkInput, UpsertItemInput } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS, type Limits } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  type ReadScope,
} from '../src/types.ts';
import { registerStoreAttachmentsConformance } from './store-attachments.ts';
import { registerStoreEditsConformance } from './store-edits-reactions.ts';
import { registerStoreIsolationConformance, type ScopedVectorSearch, type StoreConformanceOptions } from './store-isolation.ts';
import { registerStorePagingConformance } from './store-paging.ts';

export type { ScopedVectorSearch, StoreConformanceOptions };

export interface StoreFactoryOptions {
  readonly secretScreen: SecretScreen;
  readonly limits: Limits;
}

export type StoreFactory = (
  dataDir: string,
  options: StoreFactoryOptions,
) => Store | Promise<Store>;

export const SCRIPTED_SECRET_CANARY = 'SECRET_CANARY_TOKEN_VALUE';

export function createScriptedSecretScreen(
  canary = SCRIPTED_SECRET_CANARY,
  rulesVersion = 'scripted-v1',
): SecretScreen {
  const maskString = (s: string): string => s.split(canary).join('[REDACTED]');
  const maskRecord = (rec: Readonly<Record<string, unknown>> | null): Readonly<Record<string, unknown>> | null => {
    if (!rec) return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) out[k] = typeof v === 'string' ? maskString(v) : v;
    return out;
  };
  return {
    rulesVersion,
    screen(input: SecretScreenInput): SecretScreenResult {
      const inTitle = typeof input.title === 'string' && input.title.includes(canary);
      const inBody = typeof input.body_text === 'string' && input.body_text.includes(canary);
      const inMeta = input.metadata !== null && JSON.stringify(input.metadata).includes(canary);
      return {
        secret_detected: inTitle || inBody || inMeta,
        masked_title: input.title !== null ? maskString(input.title) : null,
        masked_metadata: maskRecord(input.metadata),
        rules_version: rulesVersion,
      };
    },
  };
}

const makeChunk = (text: string, hash: string): UpsertChunkInput => ({
  chunk_index: 0,
  start_char: 0,
  end_char: text.length,
  text,
  text_hash: hash,
  index_version: 'v1',
});

async function seedAccount(store: Store): Promise<string> {
  const account = await store.upsertAccount({
    source: 'synthetic-source',
    part: 'default',
    external_account_id: 'acct-1',
    display_name: 'Synthetic Account',
  });
  return account.id;
}

async function settlePrivateViaJudge(store: Store, itemId: string, bodyHash: string): Promise<void> {
  const verdict = await store.recordJudgeVerdict({
    item_id: itemId,
    judged_hash: bodyHash,
    level: LEVEL_PRIVATE,
    judge_version: 'conformance-v1',
    model: 'synthetic-judge',
  });
  expect(verdict.applied).toBe(true);
  expect(verdict.tier).toBe(LEVEL_PRIVATE);
  expect(verdict.tier_source).toBe('judge');
}

export function runStoreConformance(makeStore: StoreFactory, label = 'Store', conformanceOptions?: StoreConformanceOptions): void {
  const makeOptions = (): StoreFactoryOptions => ({
    secretScreen: createScriptedSecretScreen(),
    limits: Object.freeze({ ...DEFAULT_LIMITS }),
  });

  describe(`${label} conformance`, () => {
    test('A.1/R8: content write ignores smuggled tier, stays content-free, keeps monotonic saved_at, resets on edit', async () => {
      await withTempDir('olympus-store-a1-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const firstSavedAt = Date.UTC(2026, 0, 1);

          const smuggled = {
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-1',
            media_kind: 'text',
            title: 'Original title',
            body_text: 'Original content',
            body_hash: 'hash-v1',
            saved_at: firstSavedAt,
            extract_status: 'ready',
            tier: LEVEL_PRIVATE,
            tier_source: 'judge',
          } as unknown as UpsertItemInput;

          const first = await store.upsertItem(smuggled);
          expect(first.created).toBe(true);
          expect(first.saved_at).toBe(firstSavedAt);
          expect(first.tier).toBe(LEVEL_SECURE);
          expect(first.tier_source).toBe('pending');
          expect('body_text' in first).toBe(false);

          await settlePrivateViaJudge(store, first.item_id, 'hash-v1');

          const second = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-1',
            media_kind: 'text',
            title: 'Edited title',
            body_text: 'Edited sensitive content',
            body_hash: 'hash-v2',
            saved_at: Date.UTC(2026, 5, 1),
            extract_status: 'ready',
          });
          expect(second.created).toBe(false);
          expect(second.item_id).toBe(first.item_id);
          expect(second.body_changed).toBe(true);
          expect(second.saved_at).toBe(firstSavedAt);
          expect(second.tier).toBe(LEVEL_SECURE);
          expect(second.tier_source).toBe('pending');
        } finally {
          await store.close();
        }
      });
    });

    test('A.2/A.3: judge verdict rejects stale hash, owner_rule, and manual items; extract and replaceChunks obey hash', async () => {
      await withTempDir('olympus-store-a2-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const folder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'folder-ruled',
            grouping_kind: 'folder',
            name: 'Ruled',
          });
          await store.upsertOwnerRule({
            target_kind: 'folder',
            target_id: folder.id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });

          const pendingItem = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-stale',
            media_kind: 'text',
            body_text: 'Current body',
            body_hash: 'hash-current',
            saved_at: Date.UTC(2026, 0, 2),
            extract_status: 'ready',
          });
          const staleVerdict = await store.recordJudgeVerdict({
            item_id: pendingItem.item_id,
            judged_hash: 'hash-old',
            level: LEVEL_PRIVATE,
            judge_version: 'v1',
            model: 'judge-1',
          });
          expect(staleVerdict.applied).toBe(false);
          expect(staleVerdict.tier).toBe(LEVEL_SECURE);

          const ruledItem = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-ruled',
            media_kind: 'text',
            body_text: 'Under folder rule',
            body_hash: 'hash-ruled',
            saved_at: Date.UTC(2026, 0, 2),
            extract_status: 'ready',
            folder_ids: [folder.id],
          });
          expect(ruledItem.tier_source).toBe('owner_rule');
          const ruledVerdict = await store.recordJudgeVerdict({
            item_id: ruledItem.item_id,
            judged_hash: 'hash-ruled',
            level: LEVEL_PRIVATE,
            judge_version: 'v1',
            model: 'judge-1',
          });
          expect(ruledVerdict.applied).toBe(false);

          await store.upsertOwnerRule({
            target_kind: 'item',
            target_id: pendingItem.item_id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });
          const manualVerdict = await store.recordJudgeVerdict({
            item_id: pendingItem.item_id,
            judged_hash: 'hash-current',
            level: LEVEL_PRIVATE,
            judge_version: 'v1',
            model: 'judge-1',
          });
          expect(manualVerdict.applied).toBe(false);

          const doc = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-extract',
            media_kind: 'document',
            title: 'PDF doc',
            saved_at: Date.UTC(2026, 0, 3),
            extract_status: 'pending',
          });
          const extracted = await store.recordExtractResult({
            item_id: doc.item_id,
            extract_status: 'ready',
            body_text: 'Extracted document body text',
            body_hash: 'hash-extracted',
            extract_partial: false,
            extract_model: null,
          });
          expect(extracted.tier).toBe(LEVEL_SECURE);
          expect(extracted.tier_source).toBe('pending');

          const staleChunks = await store.replaceChunks({
            item_id: doc.item_id,
            expected_body_hash: 'wrong-hash',
            chunks: [makeChunk('stale chunk', 'ch-stale')],
          });
          expect(staleChunks.applied).toBe(false);

          const goodChunks = await store.replaceChunks({
            item_id: doc.item_id,
            expected_body_hash: 'hash-extracted',
            chunks: [makeChunk('Extracted document body text', 'ch-good')],
          });
          expect(goodChunks.applied).toBe(true);
        } finally {
          await store.close();
        }
      });
    });

    test('P10: Secret hit purges existing derived data physically, stays invisible even to level-10 scope, rejects verdicts', async () => {
      await withTempDir('olympus-store-p10-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-p10-private');
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-p10-elevated',
            reason: 'verify Secret is never readable even at level 10',
          });

          const cleanBody = 'CLEAN_PRE_SECRET_MARKER before rotation';
          const initial = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-secret',
            media_kind: 'text',
            title: 'Credential note',
            body_text: cleanBody,
            body_hash: 'hash-clean',
            saved_at: Date.UTC(2026, 0, 2),
            extract_status: 'ready',
            chunks: [makeChunk(cleanBody, 'ch-clean')],
          });
          await settlePrivateViaJudge(store, initial.item_id, 'hash-clean');
          expect((await store.getChunksForItem(privateScope, initial.item_id)).length).toBe(1);
          const preFts = await store.searchFts(privateScope, {
            query: 'CLEAN_PRE_SECRET_MARKER',
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(preFts.hits.some((h) => h.item_id === initial.item_id)).toBe(true);

          const secretBody = `token=${SCRIPTED_SECRET_CANARY}`;
          const secretRes = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-secret',
            media_kind: 'text',
            title: `Key ${SCRIPTED_SECRET_CANARY}`,
            body_text: secretBody,
            body_hash: 'hash-secret',
            saved_at: Date.UTC(2026, 0, 2),
            extract_status: 'ready',
            chunks: [makeChunk(secretBody, 'ch-secret')],
          });
          expect(secretRes.tier).toBe(LEVEL_SECRET);
          expect(secretRes.tier_source).toBe('secret_screen');
          expect(secretRes.secret_detected).toBe(true);
          expect(secretRes.purged_derived).toBe(true);

          for (const scope of [privateScope, elevatedScope]) {
            expect(await store.getItem(scope, secretRes.item_id)).toBeNull();
            expect(await store.getChunksForItem(scope, secretRes.item_id)).toHaveLength(0);
            const ftsNew = await store.searchFts(scope, { query: SCRIPTED_SECRET_CANARY, limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT });
            expect(ftsNew.hits.some((h) => h.item_id === secretRes.item_id)).toBe(false);
            const ftsOld = await store.searchFts(scope, { query: 'CLEAN_PRE_SECRET_MARKER', limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT });
            expect(ftsOld.hits.some((h) => h.item_id === secretRes.item_id)).toBe(false);
          }

          const afterVerdict = await store.recordJudgeVerdict({
            item_id: secretRes.item_id,
            judged_hash: 'hash-secret',
            level: LEVEL_PRIVATE,
            judge_version: 'v1',
            model: 'judge-1',
          });
          expect(afterVerdict.applied).toBe(false);
          expect(afterVerdict.tier).toBe(LEVEL_SECRET);

          const chunkWrite = await store.replaceChunks({
            item_id: secretRes.item_id,
            expected_body_hash: 'hash-secret',
            chunks: [makeChunk('chunk', 'ch-after')],
          });
          expect(chunkWrite.applied).toBe(false);
        } finally {
          await store.close();
        }
      });
    });

    test('P10/A2-fix: rescreenItem promotes newly-matching Secret item and purges text, chunks, FTS rows, and vectors', async () => {
      await withTempDir('olympus-store-rescreen-', async (dir) => {
        const v2Canary = 'RESCREEN_V2_NEW_SECRET_TOKEN';
        const hitBody = `rotated secret ${v2Canary} inside stored note`;
        const cleanBody = 'RESCREEN_CLEAN_BODY_REMAINS_INTACT';
        const sampleEmbedding = new Uint8Array(new Float32Array([0.5, 0.5, 0.5, 0.5]).buffer);
        const privateScope = createPrivateReadScope('conformance-rescreen-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-rescreen-sec',
          reason: 'verify rescreened Secret item is invisible even at level 10',
        });

        let hitItemId = '';
        let cleanItemId = '';
        const storeV1 = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen('SECRET_V1_ONLY_TOKEN', 'scripted-v1'),
          limits: Object.freeze({ ...DEFAULT_LIMITS }),
        });
        try {
          const accountId = await seedAccount(storeV1);
          const hitWrite = await storeV1.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-rescreen-hit',
            media_kind: 'text',
            title: `Key ${v2Canary}`,
            body_text: hitBody,
            body_hash: 'hash-rescreen-hit',
            saved_at: Date.UTC(2026, 0, 9),
            extract_status: 'ready',
            chunks: [
              {
                ...makeChunk(hitBody, 'ch-rescreen-hit'),
                embedding: sampleEmbedding,
                embedding_model: 'synthetic-embed',
                embedding_dim: 4,
              },
            ],
          });
          const cleanWrite = await storeV1.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-rescreen-clean',
            media_kind: 'text',
            title: 'Clean note',
            body_text: cleanBody,
            body_hash: 'hash-rescreen-clean',
            saved_at: Date.UTC(2026, 0, 9),
            extract_status: 'ready',
            chunks: [
              {
                ...makeChunk(cleanBody, 'ch-rescreen-clean'),
                embedding: sampleEmbedding,
                embedding_model: 'synthetic-embed',
                embedding_dim: 4,
              },
            ],
          });
          hitItemId = hitWrite.item_id;
          cleanItemId = cleanWrite.item_id;
          expect(hitWrite.secret_detected).toBe(false);
          await settlePrivateViaJudge(storeV1, hitItemId, 'hash-rescreen-hit');
          await settlePrivateViaJudge(storeV1, cleanItemId, 'hash-rescreen-clean');

          const preChunks = await storeV1.getChunksForItem(privateScope, hitItemId);
          expect(preChunks).toHaveLength(1);
          expect(preChunks[0]?.embedding).not.toBeNull();
          const preFts = await storeV1.searchFts(privateScope, {
            query: v2Canary,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(preFts.hits.some((h) => h.item_id === hitItemId)).toBe(true);
        } finally {
          await storeV1.close();
        }

        // Reopen with updated SecretScreen rules that now match `v2Canary`.
        const storeV2 = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen(v2Canary, 'scripted-v2'),
          limits: Object.freeze({ ...DEFAULT_LIMITS }),
        });
        try {
          const resHit = await storeV2.rescreenItem(hitItemId);
          expect(resHit.applied).toBe(true);
          expect(resHit.item_id).toBe(hitItemId);
          expect(resHit.tier).toBe(LEVEL_SECRET);
          expect(resHit.tier_source).toBe('secret_screen');
          expect(resHit.secret_detected).toBe(true);
          expect(resHit.purged_derived).toBe(true);

          for (const scope of [privateScope, elevatedScope]) {
            expect(await storeV2.getItem(scope, hitItemId)).toBeNull();
            expect(await storeV2.getChunksForItem(scope, hitItemId)).toHaveLength(0);
            const ftsAfter = await storeV2.searchFts(scope, {
              query: v2Canary,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            expect(ftsAfter.hits.some((h) => h.item_id === hitItemId)).toBe(false);
          }

          const verdictAfter = await storeV2.recordJudgeVerdict({
            item_id: hitItemId,
            judged_hash: 'hash-rescreen-hit',
            level: LEVEL_PRIVATE,
            judge_version: 'v1',
            model: 'judge-1',
          });
          expect(verdictAfter.applied).toBe(false);
          expect(verdictAfter.tier).toBe(LEVEL_SECRET);

          const chunksAfter = await storeV2.replaceChunks({
            item_id: hitItemId,
            expected_body_hash: 'hash-rescreen-hit',
            chunks: [makeChunk('restored chunk', 'ch-after-rescreen')],
          });
          expect(chunksAfter.applied).toBe(false);

          const resClean = await storeV2.rescreenItem(cleanItemId);
          expect(resClean.applied).toBe(true);
          expect(resClean.tier).toBe(LEVEL_PRIVATE);
          expect(resClean.tier_source).toBe('judge');
          expect(resClean.secret_detected).toBe(false);
          expect(resClean.purged_derived).toBe(false);
          const cleanItemAfter = await storeV2.getItem(privateScope, cleanItemId);
          expect(cleanItemAfter?.body_text).toBe(cleanBody);
          const cleanChunksAfter = await storeV2.getChunksForItem(privateScope, cleanItemId);
          expect(cleanChunksAfter).toHaveLength(1);
          expect(cleanChunksAfter[0]?.embedding).not.toBeNull();

          const resMissing = await storeV2.rescreenItem('non-existent-item-id');
          expect(resMissing.applied).toBe(false);
          expect(resMissing.secret_detected).toBe(false);
          expect(resMissing.purged_derived).toBe(false);
        } finally {
          await storeV2.close();
        }
      });
    });

    test('D/R15: unminted/forged ReadScopes refused; level-0 withholds Secure content while hitting Secure FTS metadata; level-10 reads Secure', async () => {
      await withTempDir('olympus-store-d-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-r15-priv');
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-r15-sec',
            reason: 'conformance level-10 read',
          });

          expect(() =>
            createElevatedReadScope({ maxLevel: LEVEL_SECRET as never, callerId: 'bad', reason: 'secret' }),
          ).toThrow();

          const secureWrite = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-secure',
            media_kind: 'document',
            title: 'Secure Contract',
            body_text: 'CONFIDENTIAL_CLAUSE_ALPHA',
            body_hash: 'hash-sec',
            saved_at: Date.UTC(2026, 0, 3),
            extract_status: 'ready',
            chunks: [makeChunk('CONFIDENTIAL_CLAUSE_ALPHA', 'ch-sec')],
          });

          const forgedPlain = { maxLevel: LEVEL_SECURE, callerId: 'forger' } as unknown as ReadScope;
          const forgedSpread = { ...privateScope, maxLevel: LEVEL_SECURE } as ReadScope;
          for (const forged of [forgedPlain, forgedSpread]) {
            await expect(store.getItem(forged, secureWrite.item_id)).rejects.toThrow();
            await expect(store.getItems(forged, [secureWrite.item_id])).rejects.toThrow();
            await expect(store.listItems(forged, { limit: 10 })).rejects.toThrow();
            await expect(store.listMatchingItemIds(forged)).rejects.toThrow();
            await expect(store.listConversations(forged, { limit: 10 })).rejects.toThrow();
            await expect(store.listFolders(forged, { limit: 10 })).rejects.toThrow();
            await expect(store.countItems(forged, {})).rejects.toThrow();
            await expect(store.getConversationWindow(forged, 'c1', 10)).rejects.toThrow();
            await expect(store.getChunksForItem(forged, secureWrite.item_id)).rejects.toThrow();
            await expect(store.searchFts(forged, { query: 'CONFIDENTIAL_CLAUSE_ALPHA', limit: 10 })).rejects.toThrow();
            await expect(store.searchNames(forged, 'Secure')).rejects.toThrow();
            await expect(store.getReplyEdges(forged, [secureWrite.item_id])).rejects.toThrow();
            await expect(store.getItemAttachments(forged, [secureWrite.item_id])).rejects.toThrow();
            await expect(store.getCoverageStats(forged)).rejects.toThrow();
          }

          const readPriv = await store.getItem(privateScope, secureWrite.item_id);
          expect(readPriv?.title).toBe('Secure Contract');
          expect(readPriv?.body_text).toBeNull();
          expect(readPriv?.content_withheld).toBe(true);
          expect(await store.getChunksForItem(privateScope, secureWrite.item_id)).toHaveLength(0);

          const ftsPriv = await store.searchFts(privateScope, {
            query: 'CONFIDENTIAL_CLAUSE_ALPHA',
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          const privHit = ftsPriv.hits.find((h) => h.item_id === secureWrite.item_id);
          expect(privHit).toBeDefined();
          expect(privHit?.snippet).toBeNull();

          const readSec = await store.getItem(elevatedScope, secureWrite.item_id);
          expect(readSec?.body_text).toBe('CONFIDENTIAL_CLAUSE_ALPHA');
          expect(readSec?.content_withheld).toBe(false);
          expect(await store.getChunksForItem(elevatedScope, secureWrite.item_id)).toHaveLength(1);
          const ftsSec = await store.searchFts(elevatedScope, {
            query: 'CONFIDENTIAL_CLAUSE_ALPHA',
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          const secHit = ftsSec.hits.find((h) => h.item_id === secureWrite.item_id);
          expect(secHit).toBeDefined();
          expect(secHit?.snippet).not.toBeNull();
        } finally {
          await store.close();
        }
      });
    });

    test('R40: raising an owner_rule updates stored item levels atomically in the same transaction', async () => {
      await withTempDir('olympus-store-r40-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const folder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'folder-tax',
            grouping_kind: 'folder',
            name: 'Tax',
          });
          const itemRes = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-tax-1',
            media_kind: 'document',
            title: 'Return 2026',
            body_text: 'Private until folder rule raises it',
            body_hash: 'hash-tax',
            saved_at: Date.UTC(2026, 0, 4),
            extract_status: 'ready',
            folder_ids: [folder.id],
          });
          await settlePrivateViaJudge(store, itemRes.item_id, 'hash-tax');

          const privateScope = createPrivateReadScope('conformance-r40');
          expect((await store.getItem(privateScope, itemRes.item_id))?.body_text).toBe('Private until folder rule raises it');

          const ruleRes = await store.upsertOwnerRule({
            target_kind: 'folder',
            target_id: folder.id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });
          expect(ruleRes.affected_item_count).toBeGreaterThanOrEqual(1);

          const reader = await makeStore(dir, makeOptions());
          try {
            const after = await reader.getItem(privateScope, itemRes.item_id);
            expect(after?.tier).toBe(LEVEL_SECURE);
            expect(after?.body_text).toBeNull();
            expect(after?.content_withheld).toBe(true);
          } finally {
            await reader.close();
          }
        } finally {
          await store.close();
        }
      });
    });

    test('P17/P21: acknowledged writes (importSettledItem, changes, spending) survive close and reopen', async () => {
      await withTempDir('olympus-store-p17-', async (dir) => {
        const store1 = await makeStore(dir, makeOptions());
        const accountId = await seedAccount(store1);
        const itemRes = await store1.importSettledItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-durable',
          media_kind: 'text',
          title: 'Durable item',
          body_text: 'Must survive reopen',
          body_hash: 'hash-durable',
          saved_at: Date.UTC(2026, 0, 5),
          extract_status: 'ready',
          settled_tier: LEVEL_PRIVATE,
          settled_tier_source: 'manual',
          screened_hash: 'hash-durable',
        });
        expect(itemRes.tier).toBe(LEVEL_PRIVATE);

        const change = await store1.recordChange({
          actor: 'owner_dashboard',
          op: 'set_item_level',
          target_kind: 'item',
          target_id: itemRes.item_id,
          before_json: '{"tier":10}',
          after_json: '{"tier":0}',
        });
        await store1.recordSpending({
          bucket: 'synthetic-bucket',
          job: 'sync',
          day_utc: '2026-01-05',
          cost_microusd: 1000,
          units: 1,
        });
        await store1.close();

        const store2 = await makeStore(dir, makeOptions());
        try {
          const scope = createPrivateReadScope('conformance-p17');
          const reopened = await store2.getItem(scope, itemRes.item_id);
          expect(reopened?.id).toBe(itemRes.item_id);
          expect(reopened?.body_text).toBe('Must survive reopen');
          expect((await store2.getChange(change.id))?.id).toBe(change.id);
          expect((await store2.getDailySpending('synthetic-bucket', '2026-01-05')).total_microusd).toBe(1000);
        } finally {
          await store2.close();
        }
      });
    });

    test('R9: derived queue nextPendingWork and work_failures park failing items', async () => {
      await withTempDir('olympus-store-r9-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const itemRes = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-q1',
            media_kind: 'document',
            title: 'Pending extract',
            saved_at: Date.UTC(2026, 0, 6),
            extract_status: 'pending',
          });

          const now = Date.UTC(2026, 0, 6);
          const pending = await store.nextPendingWork('extract', { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT, now_ms: now });
          expect(pending.some((p) => p.item_id === itemRes.item_id)).toBe(true);

          let lastFailure;
          for (let i = 0; i < DEFAULT_LIMITS.WORK_MAX_ATTEMPTS; i += 1) {
            lastFailure = await store.recordWorkFailure({
              item_id: itemRes.item_id,
              stage: 'extract',
              error: 'corrupt file',
              now_ms: now + i,
            });
          }
          expect(lastFailure?.parked).toBe(true);
          expect((await store.listWorkFailures({ stage: 'extract', parked: true })).some((f) => f.item_id === itemRes.item_id)).toBe(true);
        } finally {
          await store.close();
        }
      });
    });

    test('R10 & projections: reply edges compute effective tier; listMatchingItemIds filters; ScopedItem projects sender/folder/conversation', async () => {
      await withTempDir('olympus-store-r10-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const conv = await store.upsertConversation({
            account_id: accountId,
            external_id: 'conv-1',
            kind: 'group',
            title: 'Project Chat',
          });
          const folder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-work',
            grouping_kind: 'folder',
            name: 'Work',
          });
          const person = await store.upsertPerson({ display_name: 'Maya Lin', is_exchanged: true });
          const identity = await store.upsertIdentity({
            person_id: person.id,
            kind: 'email',
            value_norm: 'maya@example.test',
            display_name: 'Maya Lin',
            name_source: 'contact',
            link_reason: 'exact_email',
            source: 'synthetic-source',
          });

          const parent = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'msg-parent',
            conversation_id: conv.id,
            sender_identity_id: identity.id,
            media_kind: 'text',
            body_text: 'Parent secure message',
            body_hash: 'h-parent',
            saved_at: Date.UTC(2026, 0, 7),
            extract_status: 'ready',
            folder_ids: [folder.id],
          });
          const child = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'msg-child',
            conversation_id: conv.id,
            media_kind: 'text',
            body_text: 'Public reply',
            body_hash: 'h-child',
            saved_at: Date.UTC(2026, 0, 8),
            extract_status: 'ready',
            reply_to_external_ids: ['msg-parent'],
          });
          await settlePrivateViaJudge(store, child.item_id, 'h-child');

          const scope = createPrivateReadScope('conformance-r10');
          const edges = await store.getReplyEdges(scope, [child.item_id]);
          const edge = edges.find((e) => e.src_id === child.item_id && e.dst_id === parent.item_id);
          expect(edge?.effective_tier).toBe(LEVEL_SECURE);
          expect(edge?.content_withheld).toBe(true);

          const projected = await store.getItem(scope, parent.item_id);
          expect(projected?.conversation_title).toBe('Project Chat');
          expect(projected?.folder_names).toContain('Work');
          expect(projected?.resolved_sender?.display_name).toBe('Maya Lin');

          const folderIds = await store.listMatchingItemIds(scope, { folder: 'Work' });
          expect(folderIds.has(parent.item_id)).toBe(true);
          expect(folderIds.has(child.item_id)).toBe(false);
        } finally {
          await store.close();
        }
      });
    });

    const shared = { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk };
    registerStorePagingConformance(shared);
    registerStoreAttachmentsConformance(shared);
    registerStoreEditsConformance(shared);
    registerStoreIsolationConformance({ ...shared, label, conformanceOptions });
  });
}
