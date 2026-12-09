// Edit, reaction, and hand-set level survival conformance cases for Store (L0 Amendment 7).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store, UpsertChunkInput } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../src/types.ts';
import { SCRIPTED_SECRET_CANARY, type StoreFactory, type StoreFactoryOptions } from './store.ts';

export interface StoreEditsHelpers {
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
  readonly makeChunk: (text: string, hash: string) => UpsertChunkInput;
}

const WRITE_MODES = ['content', 'edit'] as const;
type TextWriteMode = (typeof WRITE_MODES)[number];

function parseMetadata(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  expect(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)).toBe(true);
  return parsed as Record<string, unknown>;
}

async function applyTextChange(
  store: Store,
  helpers: Pick<StoreEditsHelpers, 'makeChunk'>,
  params: {
    readonly mode: TextWriteMode;
    readonly accountId: string;
    readonly externalId: string;
    readonly bodyText: string;
    readonly bodyHash: string;
    readonly chunkHash: string;
    readonly savedAt: number;
  },
): Promise<Awaited<ReturnType<Store['upsertItem']>>> {
  return store.upsertItem({
    account_id: params.accountId,
    source: 'synthetic-source',
    part: 'default',
    external_id: params.externalId,
    media_kind: 'text',
    message_kind: params.mode === 'edit' ? 'edit' : 'message',
    body_text: params.bodyText,
    body_hash: params.bodyHash,
    saved_at: params.savedAt,
    extract_status: 'ready',
    chunks: [helpers.makeChunk(params.bodyText, params.chunkHash)],
  });
}

export function registerStoreEditsConformance(helpers: StoreEditsHelpers): void {
  test(
    'A7: edit of a stored message replaces only text, refreshes FTS, sets edited_at, ' +
      'keeps stored fields and edges, and resets level to Secure/pending',
    async () => {
      await withTempDir('olympus-store-a7-edit-', async (dir) => {
        const store = await helpers.makeStore(dir, helpers.makeOptions());
        try {
          const accountId = await helpers.seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-a7-edit-priv');
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a7-edit-sec',
            reason: 'verify edited message state and preserved fields at level 10',
          });

          const conv = await store.upsertConversation({
            account_id: accountId,
            external_id: 'conv-a7-edit',
            kind: 'group',
            title: 'Edit Test Chat',
          });
          const folder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-a7-chats',
            grouping_kind: 'folder',
            name: 'Chats',
          });
          const sender = await store.upsertPerson({
            display_name: 'Maya Lin',
            is_exchanged: true,
          });
          const senderIdentity = await store.upsertIdentity({
            person_id: sender.id,
            kind: 'phone',
            value_norm: '+15550101234',
            display_name: 'Maya Lin',
            name_source: 'contact',
            link_reason: 'shared_phone',
            source: 'synthetic-source',
          });

          const replyTarget = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            part: 'default',
            external_id: 'msg-a7-reply-target',
            conversation_id: conv.id,
            media_kind: 'text',
            message_kind: 'message',
            body_text: 'Earlier message being replied to',
            body_hash: 'hash-a7-reply-target',
            saved_at: Date.UTC(2026, 2, 1, 9, 0),
            extract_status: 'ready',
          });

          const originalAuthoredAt = Date.UTC(2026, 2, 1, 10, 15);
          const originalSavedAt = Date.UTC(2026, 2, 1, 10, 16);
          const oldToken = 'ORIGINAL_EDIT_UNIQUE_ALPHA_9182';
          const newToken = 'REVISED_EDIT_UNIQUE_OMEGA_7364';
          const originalBody = `Meeting note before edit ${oldToken}`;
          const editedBody = `Meeting note after edit ${newToken}`;

          const original = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            part: 'default',
            external_id: 'msg-a7-target',
            conversation_id: conv.id,
            sender_identity_id: senderIdentity.id,
            is_from_me: false,
            media_kind: 'image',
            message_kind: 'message',
            title: 'Original Photo Caption',
            body_text: originalBody,
            body_hash: 'hash-a7-v1',
            authored_at: originalAuthoredAt,
            saved_at: originalSavedAt,
            extract_status: 'ready',
            metadata_json: JSON.stringify({ keep_meta: 'preserved' }),
            folder_ids: [folder.id],
            people: [{ person_id: sender.id, role: 'sender' }],
            reply_to_external_ids: ['msg-a7-reply-target'],
            chunks: [helpers.makeChunk(originalBody, 'ch-a7-v1')],
          });

          const childPart = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            part: 'default',
            external_id: 'msg-a7-target-part-1',
            parent_item_id: original.item_id,
            media_kind: 'document',
            title: 'attached-note.pdf',
            body_text: 'Child part stays attached after parent edit',
            body_hash: 'hash-a7-child',
            extract_status: 'ready',
          });

          await helpers.settlePrivateViaJudge(store, original.item_id, 'hash-a7-v1');
          const preFts = await store.searchFts(privateScope, {
            query: oldToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(preFts.hits.some((h) => h.item_id === original.item_id)).toBe(true);

          const beforeList = await store.listItems(elevatedScope, {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          const countBefore = beforeList.items.length;

          // Edit event carries only the target id and new text (no dates, sender, conv, folders,
          // reply edges, or media fields; media_kind is required on input and must not overwrite).
          const editRes = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            part: 'default',
            external_id: 'msg-a7-target',
            media_kind: 'text',
            message_kind: 'edit',
            body_text: editedBody,
            body_hash: 'hash-a7-v2',
            saved_at: Date.UTC(2026, 2, 2, 12, 0),
            extract_status: 'ready',
            chunks: [helpers.makeChunk(editedBody, 'ch-a7-v2')],
          });

          expect(editRes.created).toBe(false);
          expect(editRes.item_id).toBe(original.item_id);
          expect(editRes.body_changed).toBe(true);
          expect(editRes.chunks_replaced).toBe(true);
          expect(editRes.saved_at).toBe(originalSavedAt);
          expect(editRes.tier).toBe(LEVEL_SECURE);
          expect(editRes.tier_source).toBe('pending');

          // No second item was created.
          const afterList = await store.listItems(elevatedScope, {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          expect(afterList.items.length).toBe(countBefore);
          const matchingExt = afterList.items.filter((it) => it.external_id === 'msg-a7-target');
          expect(matchingExt).toHaveLength(1);

          // Earlier verdict hash is stale and rejected.
          const staleVerdict = await store.recordJudgeVerdict({
            item_id: original.item_id,
            judged_hash: 'hash-a7-v1',
            level: LEVEL_PRIVATE,
            judge_version: 'conformance-v1',
            model: 'synthetic-judge',
          });
          expect(staleVerdict.applied).toBe(false);
          expect(staleVerdict.tier).toBe(LEVEL_SECURE);

          // Private scope now withholds the pending edited item.
          const afterPriv = await store.getItem(privateScope, original.item_id);
          expect(afterPriv?.tier).toBe(LEVEL_SECURE);
          expect(afterPriv?.tier_source).toBe('pending');
          expect(afterPriv?.content_withheld).toBe(true);
          expect(afterPriv?.body_text).toBeNull();

          // Elevated scope sees replaced text, edited_at metadata, and all preserved fields.
          const afterSec = await store.getItem(elevatedScope, original.item_id);
          expect(afterSec).not.toBeNull();
          expect(afterSec?.body_text).toBe(editedBody);
          expect(afterSec?.body_hash).toBe('hash-a7-v2');
          expect(afterSec?.message_kind).toBe('message');
          expect(afterSec?.authored_at).toBe(originalAuthoredAt);
          expect(afterSec?.saved_at).toBe(originalSavedAt);
          expect(afterSec?.sender_identity_id).toBe(senderIdentity.id);
          expect(afterSec?.resolved_sender?.display_name).toBe('Maya Lin');
          expect(afterSec?.conversation_id).toBe(conv.id);
          expect(afterSec?.conversation_title).toBe('Edit Test Chat');
          expect(afterSec?.folder_names).toContain('Chats');
          expect(afterSec?.media_kind).toBe('image');
          expect(afterSec?.title).toBe('Original Photo Caption');

          const meta = parseMetadata(afterSec!.metadata_json);
          expect(typeof meta.edited_at).toBe('number');
          expect((meta.edited_at as number) > 0).toBe(true);
          expect(meta.keep_meta).toBe('preserved');

          // Reply edges and children stayed intact.
          const edges = await store.getReplyEdges(
            elevatedScope,
            [original.item_id],
            DEFAULT_LIMITS.READ_MAX_ITEMS,
          );
          expect(
            edges.some(
              (e) =>
                e.src_id === original.item_id &&
                e.dst_id === replyTarget.item_id &&
                e.kind === 'replies_to',
            ),
          ).toBe(true);
          const attMap = await store.getItemAttachments(elevatedScope, [original.item_id]);
          const attInfo = attMap.get(original.item_id);
          expect(attInfo?.attachment_count).toBe(1);
          expect(attInfo?.attachments.some((a) => a.item_id === childPart.item_id)).toBe(true);

          // FTS no longer finds the old unique token and now finds the new unique token.
          for (const scope of [elevatedScope, privateScope]) {
            const oldHits = await store.searchFts(scope, {
              query: oldToken,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            expect(oldHits.hits.some((h) => h.item_id === original.item_id)).toBe(false);

            const newHits = await store.searchFts(scope, {
              query: newToken,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            expect(newHits.hits.some((h) => h.item_id === original.item_id)).toBe(true);
          }
        } finally {
          await store.close();
        }
      });
    },
  );

  test('A7: edit of an unknown external_id is stored as a message (edit is never a stored kind)', async () => {
    await withTempDir('olympus-store-a7-edit-unknown-', async (dir) => {
      const store = await helpers.makeStore(dir, helpers.makeOptions());
      try {
        const accountId = await helpers.seedAccount(store);
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-a7-unknown-edit',
          reason: 'verify edit for unknown id stores as message',
        });

        const token = 'UNKNOWN_TARGET_EDIT_TOKEN_5541';
        const body = `Edited text arriving before original ${token}`;
        const res = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          part: 'default',
          external_id: 'msg-a7-never-seen-before',
          media_kind: 'text',
          message_kind: 'edit',
          body_text: body,
          body_hash: 'hash-a7-unknown-edit',
          saved_at: Date.UTC(2026, 2, 3, 8, 0),
          extract_status: 'ready',
          chunks: [helpers.makeChunk(body, 'ch-a7-unknown-edit')],
        });

        expect(res.created).toBe(true);
        expect(res.tier).toBe(LEVEL_SECURE);
        expect(res.tier_source).toBe('pending');

        const stored = await store.getItem(elevatedScope, res.item_id);
        expect(stored).not.toBeNull();
        expect(stored?.message_kind).toBe('message');
        expect(stored?.body_text).toBe(body);

        const hits = await store.searchFts(elevatedScope, {
          query: token,
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        expect(hits.hits.some((h) => h.item_id === res.item_id)).toBe(true);
      } finally {
        await store.close();
      }
    });
  });

  test(
    'A7: reaction naming an unknown or known target via reply_to_external_ids is written, ' +
      'not refused, and is never a child or attachment',
    async () => {
      await withTempDir('olympus-store-a7-reaction-', async (dir) => {
        const store = await helpers.makeStore(dir, helpers.makeOptions());
        try {
          const accountId = await helpers.seedAccount(store);
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a7-reaction',
            reason: 'verify reaction storage and attachment isolation',
          });

          const conv = await store.upsertConversation({
            account_id: accountId,
            external_id: 'conv-a7-react',
            kind: 'dm',
            title: 'Reaction Thread',
          });

          const knownMsg = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            part: 'default',
            external_id: 'msg-a7-known-target',
            conversation_id: conv.id,
            media_kind: 'text',
            message_kind: 'message',
            body_text: 'See you at six',
            body_hash: 'hash-a7-known-target',
            saved_at: Date.UTC(2026, 2, 4, 17, 0),
            extract_status: 'ready',
          });

          // Reaction targeting an unknown external_id must succeed and never be a child.
          const reactUnknown = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            part: 'default',
            external_id: 'react-a7-unknown',
            conversation_id: conv.id,
            media_kind: 'text',
            message_kind: 'reaction',
            body_text: 'thumbs_up',
            body_hash: 'hash-a7-react-unknown',
            saved_at: Date.UTC(2026, 2, 4, 17, 1),
            extract_status: 'ready',
            reply_to_external_ids: ['ext-message-not-in-store'],
          });

          // Reaction targeting a known external_id uses a reply edge, never parent_item_id.
          const reactKnown = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            part: 'default',
            external_id: 'react-a7-known',
            conversation_id: conv.id,
            media_kind: 'text',
            message_kind: 'reaction',
            body_text: 'heart',
            body_hash: 'hash-a7-react-known',
            saved_at: Date.UTC(2026, 2, 4, 17, 2),
            extract_status: 'ready',
            reply_to_external_ids: ['msg-a7-known-target'],
          });

          expect(reactUnknown.created).toBe(true);
          expect(reactKnown.created).toBe(true);

          const storedUnknown = await store.getItem(elevatedScope, reactUnknown.item_id);
          expect(storedUnknown).not.toBeNull();
          expect(storedUnknown?.message_kind).toBe('reaction');
          expect(storedUnknown?.parent_item_id).toBeNull();

          const storedKnown = await store.getItem(elevatedScope, reactKnown.item_id);
          expect(storedKnown).not.toBeNull();
          expect(storedKnown?.message_kind).toBe('reaction');
          expect(storedKnown?.parent_item_id).toBeNull();

          // Unresolved reply edge does not throw; resolved reply edge links to knownMsg.
          const unknownEdges = await store.getReplyEdges(
            elevatedScope,
            [reactUnknown.item_id],
            DEFAULT_LIMITS.READ_MAX_ITEMS,
          );
          expect(Array.isArray(unknownEdges)).toBe(true);
          const knownEdges = await store.getReplyEdges(
            elevatedScope,
            [reactKnown.item_id],
            DEFAULT_LIMITS.READ_MAX_ITEMS,
          );
          expect(
            knownEdges.some(
              (e) =>
                e.src_id === reactKnown.item_id &&
                e.dst_id === knownMsg.item_id &&
                e.kind === 'replies_to',
            ),
          ).toBe(true);

          // Neither reaction appears as a child or in any item's attachments.
          const attMap = await store.getItemAttachments(elevatedScope, [
            knownMsg.item_id,
            reactKnown.item_id,
            reactUnknown.item_id,
          ]);
          const knownAtt = attMap.get(knownMsg.item_id);
          expect(knownAtt?.attachment_count).toBe(0);
          expect(knownAtt?.attachments).toHaveLength(0);
          expect(attMap.get(reactKnown.item_id)?.parent_item_id).toBeNull();
          expect(attMap.get(reactUnknown.item_id)?.parent_item_id).toBeNull();

          const childrenOfKnown = await store.listItems(elevatedScope, {
            filter: { parent_item_id: knownMsg.item_id },
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          expect(childrenOfKnown.items).toHaveLength(0);

          const withAttachments = await store.listItems(elevatedScope, {
            filter: { has_attachment: true },
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          expect(withAttachments.items.some((it) => it.id === knownMsg.item_id)).toBe(false);
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A7: item lowered to Private by an item rule stays Private on text change ' +
      '(ordinary content write and edit write)',
    async () => {
      await withTempDir('olympus-store-a7-lowered-', async (dir) => {
        const store = await helpers.makeStore(dir, helpers.makeOptions());
        try {
          const accountId = await helpers.seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-a7-lowered-priv');

          for (const mode of WRITE_MODES) {
            const extId = `msg-a7-lowered-${mode}`;
            const oldToken = `LOWERED_BEFORE_${mode.toUpperCase()}_1101`;
            const newToken = `LOWERED_AFTER_${mode.toUpperCase()}_2202`;
            const initialBody = `Draft note ${oldToken}`;
            const updatedBody = `Revised note ${newToken}`;

            const created = await store.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              part: 'default',
              external_id: extId,
              media_kind: 'text',
              message_kind: 'message',
              body_text: initialBody,
              body_hash: `hash-lower-v1-${mode}`,
              saved_at: Date.UTC(2026, 2, 5, 9, 0),
              extract_status: 'ready',
              chunks: [helpers.makeChunk(initialBody, `ch-lower-v1-${mode}`)],
            });
            expect(created.tier).toBe(LEVEL_SECURE);

            await store.upsertOwnerRule({
              target_kind: 'item',
              target_id: created.item_id,
              rule_kind: 'tier',
              tier: LEVEL_PRIVATE,
              source_origin: 'dashboard',
            });
            const beforeItem = await store.getItem(privateScope, created.item_id);
            expect(beforeItem?.tier).toBe(LEVEL_PRIVATE);
            expect(beforeItem?.content_withheld).toBe(false);

            const updated = await applyTextChange(store, helpers, {
              mode,
              accountId,
              externalId: extId,
              bodyText: updatedBody,
              bodyHash: `hash-lower-v2-${mode}`,
              chunkHash: `ch-lower-v2-${mode}`,
              savedAt: Date.UTC(2026, 2, 5, 10, 0),
            });

            expect(updated.item_id).toBe(created.item_id);
            expect(updated.body_changed).toBe(true);
            expect(updated.tier).toBe(LEVEL_PRIVATE);
            expect(['manual', 'owner_rule']).toContain(updated.tier_source);

            const afterItem = await store.getItem(privateScope, created.item_id);
            expect(afterItem?.tier).toBe(LEVEL_PRIVATE);
            expect(afterItem?.content_withheld).toBe(false);
            expect(afterItem?.body_text).toBe(updatedBody);
            expect(afterItem?.message_kind).toBe('message');

            if (mode === 'edit') {
              const meta = parseMetadata(afterItem!.metadata_json);
              expect(typeof meta.edited_at).toBe('number');
              expect((meta.edited_at as number) > 0).toBe(true);
            }

            const oldHits = await store.searchFts(privateScope, {
              query: oldToken,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            expect(oldHits.hits.some((h) => h.item_id === created.item_id)).toBe(false);

            const newHits = await store.searchFts(privateScope, {
              query: newToken,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            expect(newHits.hits.some((h) => h.item_id === created.item_id)).toBe(true);
          }
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A7: item lowered to Private by an item rule becomes Secret when new text carries a secret ' +
      '(ordinary content write and edit write)',
    async () => {
      await withTempDir('olympus-store-a7-lowered-secret-', async (dir) => {
        const store = await helpers.makeStore(dir, helpers.makeOptions());
        try {
          const accountId = await helpers.seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-a7-secret-priv');
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a7-secret-sec',
            reason: 'verify Secret promotion hides item even at level 10',
          });

          for (const mode of WRITE_MODES) {
            const extId = `msg-a7-lowered-secret-${mode}`;
            const oldToken = `CLEAN_LOWERED_${mode.toUpperCase()}_3303`;
            const initialBody = `Harmless draft ${oldToken}`;
            const secretBody = `Pasted key ${SCRIPTED_SECRET_CANARY} here`;

            const created = await store.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              part: 'default',
              external_id: extId,
              media_kind: 'text',
              message_kind: 'message',
              body_text: initialBody,
              body_hash: `hash-lsec-v1-${mode}`,
              saved_at: Date.UTC(2026, 2, 6, 9, 0),
              extract_status: 'ready',
              chunks: [helpers.makeChunk(initialBody, `ch-lsec-v1-${mode}`)],
            });

            await store.upsertOwnerRule({
              target_kind: 'item',
              target_id: created.item_id,
              rule_kind: 'tier',
              tier: LEVEL_PRIVATE,
              source_origin: 'dashboard',
            });
            const preFts = await store.searchFts(privateScope, {
              query: oldToken,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            expect(preFts.hits.some((h) => h.item_id === created.item_id)).toBe(true);

            const updated = await applyTextChange(store, helpers, {
              mode,
              accountId,
              externalId: extId,
              bodyText: secretBody,
              bodyHash: `hash-lsec-v2-${mode}`,
              chunkHash: `ch-lsec-v2-${mode}`,
              savedAt: Date.UTC(2026, 2, 6, 10, 0),
            });

            expect(updated.item_id).toBe(created.item_id);
            expect(updated.tier).toBe(LEVEL_SECRET);
            expect(updated.tier_source).toBe('secret_screen');
            expect(updated.secret_detected).toBe(true);
            expect(updated.purged_derived).toBe(true);

            for (const scope of [privateScope, elevatedScope]) {
              expect(await store.getItem(scope, created.item_id)).toBeNull();
              expect(
                await store.getChunksForItem(scope, created.item_id, {
                  limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
                }),
              ).toHaveLength(0);
              const oldHits = await store.searchFts(scope, {
                query: oldToken,
                limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
              });
              expect(oldHits.hits.some((h) => h.item_id === created.item_id)).toBe(false);
              const secHits = await store.searchFts(scope, {
                query: SCRIPTED_SECRET_CANARY,
                limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
              });
              expect(secHits.hits.some((h) => h.item_id === created.item_id)).toBe(false);
            }
          }
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A7: item raised to Secure by an item rule stays raised on text change ' +
      '(ordinary content write and edit write)',
    async () => {
      await withTempDir('olympus-store-a7-raised-', async (dir) => {
        const store = await helpers.makeStore(dir, helpers.makeOptions());
        try {
          const accountId = await helpers.seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-a7-raised-priv');
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a7-raised-sec',
            reason: 'verify raised item keeps new text at level 10',
          });

          for (const mode of WRITE_MODES) {
            const extId = `msg-a7-raised-${mode}`;
            const oldToken = `RAISED_BEFORE_${mode.toUpperCase()}_4404`;
            const newToken = `RAISED_AFTER_${mode.toUpperCase()}_5505`;
            const initialBody = `Original note ${oldToken}`;
            const updatedBody = `Updated note ${newToken}`;
            const updatedHash = `hash-raise-v2-${mode}`;

            const created = await store.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              part: 'default',
              external_id: extId,
              media_kind: 'text',
              message_kind: 'message',
              body_text: initialBody,
              body_hash: `hash-raise-v1-${mode}`,
              saved_at: Date.UTC(2026, 2, 7, 9, 0),
              extract_status: 'ready',
              chunks: [helpers.makeChunk(initialBody, `ch-raise-v1-${mode}`)],
            });
            await helpers.settlePrivateViaJudge(store, created.item_id, `hash-raise-v1-${mode}`);

            await store.upsertOwnerRule({
              target_kind: 'item',
              target_id: created.item_id,
              rule_kind: 'tier',
              tier: LEVEL_SECURE,
              source_origin: 'dashboard',
            });
            const beforePriv = await store.getItem(privateScope, created.item_id);
            expect(beforePriv?.tier).toBe(LEVEL_SECURE);
            expect(beforePriv?.content_withheld).toBe(true);

            const updated = await applyTextChange(store, helpers, {
              mode,
              accountId,
              externalId: extId,
              bodyText: updatedBody,
              bodyHash: updatedHash,
              chunkHash: `ch-raise-v2-${mode}`,
              savedAt: Date.UTC(2026, 2, 7, 10, 0),
            });

            expect(updated.item_id).toBe(created.item_id);
            expect(updated.body_changed).toBe(true);
            expect(updated.tier).toBe(LEVEL_SECURE);
            expect(['manual', 'owner_rule']).toContain(updated.tier_source);

            // Judge verdict must be rejected because the item rule still governs it (not pending).
            const verdict = await store.recordJudgeVerdict({
              item_id: created.item_id,
              judged_hash: updatedHash,
              level: LEVEL_PRIVATE,
              judge_version: 'conformance-v1',
              model: 'synthetic-judge',
            });
            expect(verdict.applied).toBe(false);
            expect(verdict.tier).toBe(LEVEL_SECURE);

            const afterPriv = await store.getItem(privateScope, created.item_id);
            expect(afterPriv?.tier).toBe(LEVEL_SECURE);
            expect(afterPriv?.content_withheld).toBe(true);
            expect(afterPriv?.body_text).toBeNull();

            const afterSec = await store.getItem(elevatedScope, created.item_id);
            expect(afterSec?.tier).toBe(LEVEL_SECURE);
            expect(afterSec?.content_withheld).toBe(false);
            expect(afterSec?.body_text).toBe(updatedBody);
            expect(afterSec?.message_kind).toBe('message');

            if (mode === 'edit') {
              const meta = parseMetadata(afterSec!.metadata_json);
              expect(typeof meta.edited_at).toBe('number');
              expect((meta.edited_at as number) > 0).toBe(true);
            }
          }
        } finally {
          await store.close();
        }
      });
    },
  );
}
