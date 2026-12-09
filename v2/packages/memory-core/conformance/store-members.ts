// Chunk-member conformance cases for Store (L0 Amendment 9, item 9a-9e):
// - 9a: stale member body hash refused with stale_member and writes nothing
// - 9b: member turning Secret purges chunks naming it and returns others from nextPendingWork
// - 9c: member date/conversation changes still count for chunk level and Secret purge
// - 9d: new Secure message inside stretch time range does not raise stretch not naming it
// - 9e: Secret item, other-conversation item, or unknown id refused with matching reason

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../src/types.ts';
import { makeEmbeddedChunk } from './store-isolation.ts';
import { SCRIPTED_SECRET_CANARY, type StoreFactory, type StoreFactoryOptions } from './store.ts';

export interface StoreMembersHelpers {
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
}

export function registerStoreMembersConformance(helpers: StoreMembersHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test('A9/9a: stretch with stale member body hash is refused with stale_member and writes nothing', async () => {
    await withTempDir('olympus-store-a9-9a-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        await store.setActiveIndexVersion('v1');
        const accountId = await seedAccount(store);
        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-a9-9a',
          kind: 'group',
          title: 'Stale Member Chat',
        });
        const baseTs = Date.UTC(2026, 4, 1, 10, 0);

        const m1 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9a-m1',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Anchor line for 9a',
          body_hash: 'h-9a-m1',
          authored_at: baseTs,
          saved_at: baseTs,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, m1.item_id, 'h-9a-m1');

        const m2 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9a-m2',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Original second message',
          body_hash: 'h-9a-m2-v1',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, m2.item_id, 'h-9a-m2-v1');

        // Update m2 so h-9a-m2-v1 is now stale.
        await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9a-m2',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Updated second message',
          body_hash: 'h-9a-m2-v2',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, m2.item_id, 'h-9a-m2-v2');

        const staleToken = 'A9_STALE_MEMBER_CANARY_4102';
        const res = await store.replaceChunks({
          item_id: m1.item_id,
          expected_body_hash: 'h-9a-m1',
          chunks: [
            makeEmbeddedChunk({
              id: 'ch-9a-stale',
              last_item_id: m2.item_id,
              chunk_index: 0,
              text: `${staleToken} anchor + stale member`,
              text_hash: 'ch-hash-9a-stale',
              vector: [0, 1, 0, 0],
              members: [
                { item_id: m1.item_id, body_hash: 'h-9a-m1' },
                { item_id: m2.item_id, body_hash: 'h-9a-m2-v1' },
              ],
            }),
          ],
        });
        expect(res.applied).toBe(false);
        expect(res.reason).toBe('stale_member');

        const scopes = [
          createPrivateReadScope('conformance-9a-priv'),
          createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-9a-sec',
            reason: 'verify refused stale-member stretch wrote nothing',
          }),
        ];
        for (const scope of scopes) {
          expect(
            await store.getChunksForItem(scope, m1.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const fts = await store.searchFts(scope, {
            query: staleToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(fts.hits).toHaveLength(0);
          const vec = await store.searchVectors(scope, {
            vector: new Float32Array([0, 1, 0, 0]),
            limit: 10,
          });
          expect(vec.hits.some((h) => h.chunk_id === 'ch-9a-stale')).toBe(false);
        }
      } finally {
        await store.close();
      }
    });
  });

  test(
    'A9/9b: member turning Secret purges chunks naming it and returns other members from' +
      ' nextPendingWork(embed)',
    async () => {
      await withTempDir('olympus-store-a9-9b-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const conv = await store.upsertConversation({
            account_id: accountId,
            external_id: 'conv-a9-9b',
            kind: 'group',
            title: 'Member Secret Chat',
          });
          const baseTs = Date.UTC(2026, 4, 2, 10, 0);

          const m1 = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-9b-m1',
            conversation_id: conv.id,
            media_kind: 'text',
            body_text: 'First benign message 9b',
            body_hash: 'h-9b-m1',
            authored_at: baseTs,
            saved_at: baseTs,
            extract_status: 'ready',
          });
          const m2 = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-9b-m2',
            conversation_id: conv.id,
            media_kind: 'text',
            body_text: 'Middle message before secret 9b',
            body_hash: 'h-9b-m2',
            authored_at: baseTs + 1000,
            saved_at: baseTs + 1000,
            extract_status: 'ready',
          });
          const m3 = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-9b-m3',
            conversation_id: conv.id,
            media_kind: 'text',
            body_text: 'Third benign message 9b',
            body_hash: 'h-9b-m3',
            authored_at: baseTs + 2000,
            saved_at: baseTs + 2000,
            extract_status: 'ready',
          });
          await settlePrivateViaJudge(store, m1.item_id, 'h-9b-m1');
          await settlePrivateViaJudge(store, m2.item_id, 'h-9b-m2');
          await settlePrivateViaJudge(store, m3.item_id, 'h-9b-m3');

          const stretchToken = 'A9_SECRET_MEMBER_STRETCH_5209';
          const writeRes = await store.replaceChunks({
            item_id: m1.item_id,
            expected_body_hash: 'h-9b-m1',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-9b-stretch',
                last_item_id: m3.item_id,
                chunk_index: 0,
                text: `${stretchToken} m1 + m2 + m3`,
                text_hash: 'ch-hash-9b-stretch',
                vector: [0, 0, 1, 0],
                members: [
                  { item_id: m1.item_id, body_hash: 'h-9b-m1' },
                  { item_id: m2.item_id, body_hash: 'h-9b-m2' },
                  { item_id: m3.item_id, body_hash: 'h-9b-m3' },
                ],
              }),
            ],
          });
          expect(writeRes.applied).toBe(true);

          await store.setActiveIndexVersion('v1');
          const pendingBefore = await store.nextPendingWork('embed', {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            now_ms: baseTs + 3000,
          });
          const beforeIds = new Set(pendingBefore.map((p) => p.item_id));
          expect(beforeIds.has(m1.item_id)).toBe(false);
          expect(beforeIds.has(m2.item_id)).toBe(false);
          expect(beforeIds.has(m3.item_id)).toBe(false);

          // Middle member m2 turns Secret.
          const secRes = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-9b-m2',
            conversation_id: conv.id,
            media_kind: 'text',
            body_text: `leaked ${SCRIPTED_SECRET_CANARY}`,
            body_hash: 'h-9b-m2-secret',
            authored_at: baseTs + 1000,
            saved_at: baseTs + 1000,
            extract_status: 'ready',
          });
          expect(secRes.tier).toBe(LEVEL_SECRET);
          expect(secRes.purged_derived).toBe(true);

          const scopes = [
            createPrivateReadScope('conformance-9b-priv'),
            createElevatedReadScope({
              maxLevel: LEVEL_SECURE,
              callerId: 'conformance-9b-sec',
              reason: 'verify Secret member purge removed stretch chunk',
            }),
          ];
          for (const scope of scopes) {
            expect(
              await store.getChunksForItem(scope, m1.item_id, {
                limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
              }),
            ).toHaveLength(0);
            expect(
              await store.getChunksForItem(scope, m2.item_id, {
                limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
              }),
            ).toHaveLength(0);
            expect(
              await store.getChunksForItem(scope, m3.item_id, {
                limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
              }),
            ).toHaveLength(0);
            const fts = await store.searchFts(scope, {
              query: stretchToken,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            expect(fts.hits).toHaveLength(0);
            const vec = await store.searchVectors(scope, {
              vector: new Float32Array([0, 0, 1, 0]),
              limit: 10,
            });
            expect(vec.hits.some((h) => h.chunk_id === 'ch-9b-stretch')).toBe(false);
          }

          const pendingAfter = await store.nextPendingWork('embed', {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            now_ms: baseTs + 4000,
          });
          const afterIds = new Set(pendingAfter.map((p) => p.item_id));
          expect(afterIds.has(m1.item_id)).toBe(true);
          expect(afterIds.has(m3.item_id)).toBe(true);
          expect(afterIds.has(m2.item_id)).toBe(false);
        } finally {
          await store.close();
        }
      });
    },
  );

  test('A9/9c: member date then conversation change still counts for chunk level and Secret purge', async () => {
    await withTempDir('olympus-store-a9-9c-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        await store.setActiveIndexVersion('v1');
        const accountId = await seedAccount(store);
        const convA = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-a9-9c-a',
          kind: 'group',
          title: 'Origin Chat',
        });
        const convB = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-a9-9c-b',
          kind: 'group',
          title: 'Destination Chat',
        });
        const baseTs = Date.UTC(2026, 4, 3, 10, 0);

        const m1 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9c-m1',
          conversation_id: convA.id,
          media_kind: 'text',
          body_text: 'Anchor message 9c',
          body_hash: 'h-9c-m1',
          authored_at: baseTs,
          saved_at: baseTs,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, m1.item_id, 'h-9c-m1');

        const m2 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9c-m2',
          conversation_id: convA.id,
          media_kind: 'text',
          body_text: 'Secure member 9c',
          body_hash: 'h-9c-m2',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        await store.recordJudgeVerdict({
          item_id: m2.item_id,
          judged_hash: 'h-9c-m2',
          level: LEVEL_SECURE,
          judge_version: 'conformance-v1',
          model: 'synthetic-judge',
        });

        const moveToken = 'A9_MEMBER_MOVE_TOKEN_6318';
        const moveHeading = 'A9_MEMBER_MOVE_HEADING_6318';
        const replaced = await store.replaceChunks({
          item_id: m1.item_id,
          expected_body_hash: 'h-9c-m1',
          chunks: [
            makeEmbeddedChunk({
              id: 'ch-9c-stretch',
              last_item_id: m2.item_id,
              chunk_index: 0,
              heading: moveHeading,
              text: `${moveToken} anchor + secure member`,
              text_hash: 'ch-hash-9c-stretch',
              vector: [0, 1, 0, 0],
              members: [
                { item_id: m1.item_id, body_hash: 'h-9c-m1' },
                { item_id: m2.item_id, body_hash: 'h-9c-m2' },
              ],
            }),
          ],
        });
        expect(replaced.applied).toBe(true);

        const privateScope = createPrivateReadScope('conformance-9c-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-9c-sec',
          reason: 'verify moved member still purges chunk when Secret',
        });

        const assertStillSecureForPrivate = async (): Promise<void> => {
          expect(
            await store.getChunksForItem(privateScope, m1.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const fts = await store.searchFts(privateScope, {
            query: moveToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          const ftsHit = fts.hits.find((h) => h.chunk_id === 'ch-9c-stretch');
          expect(ftsHit).toBeDefined();
          expect(ftsHit!.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
          expect(ftsHit!.content_withheld).toBe(true);
          expect(ftsHit!.snippet).toBeNull();
          expect(ftsHit!.heading).toBeNull();
          const vec = await store.searchVectors(privateScope, {
            vector: new Float32Array([0, 1, 0, 0]),
            limit: 10,
          });
          const vecHit = vec.hits.find((h) => h.chunk_id === 'ch-9c-stretch');
          expect(vecHit).toBeDefined();
          expect(vecHit!.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
          expect(vecHit!.content_withheld).toBe(true);
        };

        // 1. Change m2's date (same body_hash so chunk stays intact).
        await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9c-m2',
          conversation_id: convA.id,
          media_kind: 'text',
          body_text: 'Secure member 9c',
          body_hash: 'h-9c-m2',
          authored_at: baseTs + 86_400_000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        await assertStillSecureForPrivate();

        // 2. Change m2's conversation to convB (same body_hash so chunk stays intact).
        await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9c-m2',
          conversation_id: convB.id,
          media_kind: 'text',
          body_text: 'Secure member 9c',
          body_hash: 'h-9c-m2',
          authored_at: baseTs + 86_400_000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        await assertStillSecureForPrivate();

        // 3. Turn m2 Secret in its new conversation: stretch chunk is still purged.
        const secWrite = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9c-m2',
          conversation_id: convB.id,
          media_kind: 'text',
          body_text: `secret ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-9c-m2-secret',
          authored_at: baseTs + 86_400_000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        expect(secWrite.tier).toBe(LEVEL_SECRET);
        expect(secWrite.purged_derived).toBe(true);

        for (const scope of [privateScope, elevatedScope]) {
          expect(
            await store.getChunksForItem(scope, m1.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const ftsAfter = await store.searchFts(scope, {
            query: moveToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(ftsAfter.hits).toHaveLength(0);
          const vecAfter = await store.searchVectors(scope, {
            vector: new Float32Array([0, 1, 0, 0]),
            limit: 10,
          });
          expect(vecAfter.hits.some((h) => h.chunk_id === 'ch-9c-stretch')).toBe(false);
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A9/9d: new Secure message inside stretch time range does not raise stretch not naming it', async () => {
    await withTempDir('olympus-store-a9-9d-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        await store.setActiveIndexVersion('v1');
        const accountId = await seedAccount(store);
        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-a9-9d',
          kind: 'group',
          title: 'Range Isolation Chat',
        });
        const baseTs = Date.UTC(2026, 4, 4, 10, 0);

        const m1 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9d-m1',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Opening private message 9d',
          body_hash: 'h-9d-m1',
          authored_at: baseTs,
          saved_at: baseTs,
          extract_status: 'ready',
        });
        const m3 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9d-m3',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Closing private message 9d',
          body_hash: 'h-9d-m3',
          authored_at: baseTs + 10_000,
          saved_at: baseTs + 10_000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, m1.item_id, 'h-9d-m1');
        await settlePrivateViaJudge(store, m3.item_id, 'h-9d-m3');

        const rangeToken = 'A9_RANGE_ISOLATION_TOKEN_7421';
        const replaced = await store.replaceChunks({
          item_id: m1.item_id,
          expected_body_hash: 'h-9d-m1',
          chunks: [
            makeEmbeddedChunk({
              id: 'ch-9d-stretch',
              last_item_id: m3.item_id,
              chunk_index: 0,
              heading: 'Private Stretch Heading',
              text: `${rangeToken} m1 and m3 only`,
              text_hash: 'ch-hash-9d-stretch',
              vector: [1, 0, 0, 0],
              members: [
                { item_id: m1.item_id, body_hash: 'h-9d-m1' },
                { item_id: m3.item_id, body_hash: 'h-9d-m3' },
              ],
            }),
          ],
        });
        expect(replaced.applied).toBe(true);

        // Write a new Secure message whose authored_at lies strictly between m1 and m3.
        const intruder = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-9d-intruder',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Unrelated secure message arriving inside time range',
          body_hash: 'h-9d-intruder',
          authored_at: baseTs + 5000,
          saved_at: baseTs + 5000,
          extract_status: 'ready',
        });
        expect(intruder.tier).toBe(LEVEL_SECURE);

        const privateScope = createPrivateReadScope('conformance-9d-priv');
        const chunks = await store.getChunksForItem(privateScope, m1.item_id, {
          limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
        });
        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.id).toBe('ch-9d-stretch');
        expect(chunks[0]?.text).toContain(rangeToken);

        const fts = await store.searchFts(privateScope, {
          query: rangeToken,
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        const ftsHit = fts.hits.find((h) => h.chunk_id === 'ch-9d-stretch');
        expect(ftsHit).toBeDefined();
        expect(ftsHit!.tier).toBe(LEVEL_PRIVATE);
        expect(ftsHit!.content_withheld).toBe(false);
        expect(ftsHit!.snippet).not.toBeNull();
        expect(ftsHit!.heading).toBe('Private Stretch Heading');

        const vec = await store.searchVectors(privateScope, {
          vector: new Float32Array([1, 0, 0, 0]),
          limit: 10,
        });
        const vecHit = vec.hits.find((h) => h.chunk_id === 'ch-9d-stretch');
        expect(vecHit).toBeDefined();
        expect(vecHit!.tier).toBe(LEVEL_PRIVATE);
        expect(vecHit!.content_withheld).toBe(false);
      } finally {
        await store.close();
      }
    });
  });

  test(
    'A9/9e: member list naming Secret item, other-conversation item, or unknown id is' +
      ' refused with matching reason',
    async () => {
      await withTempDir('olympus-store-a9-9e-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const convA = await store.upsertConversation({
            account_id: accountId,
            external_id: 'conv-a9-9e-a',
            kind: 'group',
            title: 'Chat A',
          });
          const convB = await store.upsertConversation({
            account_id: accountId,
            external_id: 'conv-a9-9e-b',
            kind: 'group',
            title: 'Chat B',
          });
          const baseTs = Date.UTC(2026, 4, 5, 10, 0);

          const anchor = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-9e-anchor',
            conversation_id: convA.id,
            media_kind: 'text',
            body_text: 'Anchor message in Chat A for member eligibility validation',
            body_hash: 'h-9e-anchor',
            authored_at: baseTs,
            saved_at: baseTs,
            extract_status: 'ready',
          });
          await settlePrivateViaJudge(store, anchor.item_id, 'h-9e-anchor');

          const secretItem = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-9e-secret',
            conversation_id: convA.id,
            media_kind: 'text',
            body_text: `token=${SCRIPTED_SECRET_CANARY}`,
            body_hash: 'h-9e-secret',
            authored_at: baseTs + 1000,
            saved_at: baseTs + 1000,
            extract_status: 'ready',
          });
          expect(secretItem.tier).toBe(LEVEL_SECRET);

          const otherConvItem = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-9e-other-conv',
            conversation_id: convB.id,
            media_kind: 'text',
            body_text: 'Message in Chat B',
            body_hash: 'h-9e-other',
            authored_at: baseTs + 1000,
            saved_at: baseTs + 1000,
            extract_status: 'ready',
          });
          await settlePrivateViaJudge(store, otherConvItem.item_id, 'h-9e-other');

          // 1. Naming a Secret item -> member_not_eligible.
          const secretMemberRes = await store.replaceChunks({
            item_id: anchor.item_id,
            expected_body_hash: 'h-9e-anchor',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-9e-secret-refused',
                last_item_id: secretItem.item_id,
                chunk_index: 0,
                text: 'A9_REFUSED_SECRET_MEMBER_TOKEN',
                text_hash: 'ch-hash-9e-1',
                vector: [1, 0, 0, 0],
                members: [
                  { item_id: anchor.item_id, body_hash: 'h-9e-anchor' },
                  { item_id: secretItem.item_id, body_hash: secretItem.body_hash ?? 'h-9e-secret' },
                ],
              }),
            ],
          });
          expect(secretMemberRes.applied).toBe(false);
          expect(secretMemberRes.reason).toBe('member_not_eligible');

          // 2. Naming an item of another conversation -> member_outside_conversation.
          const otherConvRes = await store.replaceChunks({
            item_id: anchor.item_id,
            expected_body_hash: 'h-9e-anchor',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-9e-other-conv-refused',
                last_item_id: otherConvItem.item_id,
                chunk_index: 0,
                text: 'A9_REFUSED_OTHER_CONV_TOKEN',
                text_hash: 'ch-hash-9e-2',
                vector: [0, 1, 0, 0],
                members: [
                  { item_id: anchor.item_id, body_hash: 'h-9e-anchor' },
                  { item_id: otherConvItem.item_id, body_hash: 'h-9e-other' },
                ],
              }),
            ],
          });
          expect(otherConvRes.applied).toBe(false);
          expect(otherConvRes.reason).toBe('member_outside_conversation');

          // 3. Naming an unknown item id -> member_not_eligible.
          const unknownRes = await store.replaceChunks({
            item_id: anchor.item_id,
            expected_body_hash: 'h-9e-anchor',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-9e-unknown-refused',
                chunk_index: 0,
                text: 'A9_REFUSED_UNKNOWN_MEMBER_TOKEN',
                text_hash: 'ch-hash-9e-3',
                vector: [0, 0, 1, 0],
                members: [
                  { item_id: anchor.item_id, body_hash: 'h-9e-anchor' },
                  { item_id: 'unknown-member-id-999', body_hash: 'h-unknown' },
                ],
              }),
            ],
          });
          expect(unknownRes.applied).toBe(false);
          expect(unknownRes.reason).toBe('member_not_eligible');

          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-9e-sec',
            reason: 'verify none of the refused chunks were written',
          });
          expect(
            await store.getChunksForItem(elevatedScope, anchor.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          for (const tok of [
            'A9_REFUSED_SECRET_MEMBER_TOKEN',
            'A9_REFUSED_OTHER_CONV_TOKEN',
            'A9_REFUSED_UNKNOWN_MEMBER_TOKEN',
          ]) {
            const fts = await store.searchFts(elevatedScope, {
              query: tok,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            expect(fts.hits).toHaveLength(0);
          }
        } finally {
          await store.close();
        }
      });
    },
  );
}
