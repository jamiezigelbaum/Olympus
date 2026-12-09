// Attachment and parent-child conformance cases for Store (L0 Amendments 4 & 5).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../src/types.ts';
import { registerStoreAttachmentRulesConformance } from './store-attachment-rules.ts';
import {
  INVOICE_CANARY,
  PROPOSAL_CANARY,
  seedEmailWithTwoAttachments,
  type StoreAttachmentsHelpers,
} from './store-attachments-helpers.ts';
import { SCRIPTED_SECRET_CANARY } from './store.ts';

export type { StoreAttachmentsHelpers } from './store-attachments-helpers.ts';

export function registerStoreAttachmentsConformance(helpers: StoreAttachmentsHelpers): void {
  const { makeStore, makeOptions } = helpers;

  test('A4: has_attachment finds the email with two attachments and excludes items without children', async () => {
    await withTempDir('olympus-store-a4-has-att-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const seeded = await seedEmailWithTwoAttachments(store, helpers);
        const privateScope = createPrivateReadScope('conformance-a4-has-att');

        const withAtt = await store.listItems(privateScope, {
          filter: { has_attachment: true },
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(withAtt.items.map((i) => i.id)).toEqual([seeded.emailWithAttId]);

        const withoutAtt = await store.listItems(privateScope, {
          filter: { has_attachment: false },
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        const withoutIds = withoutAtt.items.map((i) => i.id);
        expect(withoutIds).not.toContain(seeded.emailWithAttId);
        expect(withoutIds).toContain(seeded.emailPlainId);
        expect(withoutIds).toContain(seeded.attInvoiceId);
        expect(withoutIds).toContain(seeded.attProposalId);
      } finally {
        await store.close();
      }
    });
  });

  test('A4: attachments inherit parent sender, recipients, conversation, folders, and dates at write time; level stays independent', async () => {
    await withTempDir('olympus-store-a4-inherit-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const seeded = await seedEmailWithTwoAttachments(store, helpers);
        const privateScope = createPrivateReadScope('conformance-a4-inherit');

        // Parent was settled Private, but each child's level is judged on its own content (starts Secure/pending).
        expect(seeded.attInvoiceRes.tier).toBe(LEVEL_SECURE);
        expect(seeded.attInvoiceRes.tier_source).toBe('pending');
        expect(seeded.attProposalRes.tier).toBe(LEVEL_SECURE);
        expect(seeded.attProposalRes.tier_source).toBe('pending');
        expect(seeded.attInvoiceRes.saved_at).toBe(seeded.emailDate);
        expect(seeded.attProposalRes.saved_at).toBe(seeded.emailDate);

        const dayStart = Date.UTC(2026, 5, 15, 0, 0);
        const dayEnd = Date.UTC(2026, 5, 15, 23, 59);

        const bySenderAndDate = await store.listItems(privateScope, {
          filter: {
            author: 'Alice Vance',
            date_field: 'authored_at',
            after: dayStart,
            before: dayEnd,
          },
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        const foundIds = bySenderAndDate.items.map((i) => i.id).sort();
        expect(foundIds).toEqual(
          [seeded.emailWithAttId, seeded.attInvoiceId, seeded.attProposalId].sort(),
        );
        expect(foundIds).not.toContain(seeded.emailPlainId);

        const docsBySenderAndDate = await store.listItems(privateScope, {
          filter: {
            author: 'Alice Vance',
            media_kind: 'document',
            date_field: 'authored_at',
            after: dayStart,
            before: dayEnd,
          },
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(docsBySenderAndDate.items.map((i) => i.id).sort()).toEqual(
          [seeded.attInvoiceId, seeded.attProposalId].sort(),
        );

        const byRecipient = new Set(
          (
            await store.listItems(privateScope, {
              filter: { person: 'Bob Chen' },
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            })
          ).items.map((i) => i.id),
        );
        expect(byRecipient.has(seeded.attInvoiceId)).toBe(true);
        expect(byRecipient.has(seeded.attProposalId)).toBe(true);

        const byFolder = new Set(
          (
            await store.listItems(privateScope, {
              filter: { folder: 'Finance' },
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            })
          ).items.map((i) => i.id),
        );
        expect(byFolder.has(seeded.attInvoiceId)).toBe(true);
        expect(byFolder.has(seeded.attProposalId)).toBe(true);

        const byConversation = new Set(
          (
            await store.listItems(privateScope, {
              filter: { conversation_id: seeded.convId },
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            })
          ).items.map((i) => i.id),
        );
        expect(byConversation.has(seeded.attInvoiceId)).toBe(true);
        expect(byConversation.has(seeded.attProposalId)).toBe(true);
      } finally {
        await store.close();
      }
    });
  });

  test('A4: parent_item_id lists exactly the two attachments; level-0 sees names not text; batched getItemAttachments fills parent and children', async () => {
    await withTempDir('olympus-store-a4-parent-batch-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const seeded = await seedEmailWithTwoAttachments(store, helpers);
        const privateScope = createPrivateReadScope('conformance-a4-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-a4-sec',
          reason: 'verify level-10 reads attachment text while level-0 withholds it',
        });

        // 1. parent_item_id filter lists exactly the two attachments; level-0 sees names/kinds and not text.
        const privChildren = await store.listItems(privateScope, {
          filter: { parent_item_id: seeded.emailWithAttId },
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(privChildren.items).toHaveLength(2);
        expect(privChildren.items.map((i) => i.id).sort()).toEqual(
          [seeded.attInvoiceId, seeded.attProposalId].sort(),
        );
        expect(privChildren.items.map((i) => i.title).sort()).toEqual([
          'invoice-2026-q4.pdf',
          'proposal-v2.pdf',
        ]);
        for (const child of privChildren.items) {
          expect(child.parent_item_id).toBe(seeded.emailWithAttId);
          expect(child.media_kind).toBe('document');
          expect(child.body_text).toBeNull();
          expect(child.content_withheld).toBe(true);
        }
        const serializedPriv = JSON.stringify(privChildren);
        expect(serializedPriv).not.toContain(INVOICE_CANARY);
        expect(serializedPriv).not.toContain(PROPOSAL_CANARY);

        // 2. level-10 scope reads attachment text.
        const secChildren = await store.listItems(elevatedScope, {
          filter: { parent_item_id: seeded.emailWithAttId },
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(secChildren.items).toHaveLength(2);
        const byId = new Map(secChildren.items.map((i) => [i.id, i]));
        expect(byId.get(seeded.attInvoiceId)?.body_text).toBe(INVOICE_CANARY);
        expect(byId.get(seeded.attInvoiceId)?.content_withheld).toBe(false);
        expect(byId.get(seeded.attProposalId)?.body_text).toBe(PROPOSAL_CANARY);
        expect(byId.get(seeded.attProposalId)?.content_withheld).toBe(false);

        // 3. One batched read fills parent metadata and attachment summaries for a whole page at level-0.
        const batch = await store.getItemAttachments(privateScope, [
          seeded.emailWithAttId,
          seeded.emailPlainId,
          seeded.attInvoiceId,
          seeded.attProposalId,
        ]);
        expect(batch.size).toBe(4);
        const serializedBatch = JSON.stringify([...batch.values()]);
        expect(serializedBatch).not.toContain(INVOICE_CANARY);
        expect(serializedBatch).not.toContain(PROPOSAL_CANARY);

        const emailInfo = batch.get(seeded.emailWithAttId);
        expect(emailInfo?.parent_item_id).toBeNull();
        expect(emailInfo?.parent_title).toBeNull();
        expect(emailInfo?.attachment_count).toBe(2);
        expect(emailInfo?.attachments).toHaveLength(2);
        const attById = new Map((emailInfo?.attachments ?? []).map((a) => [a.item_id, a]));
        expect(attById.get(seeded.attInvoiceId)).toEqual({
          item_id: seeded.attInvoiceId,
          title: 'invoice-2026-q4.pdf',
          media_kind: 'document',
          extract_status: 'ready',
          secure: true,
        });
        expect(attById.get(seeded.attProposalId)).toEqual({
          item_id: seeded.attProposalId,
          title: 'proposal-v2.pdf',
          media_kind: 'document',
          extract_status: 'ready',
          secure: true,
        });

        const plainInfo = batch.get(seeded.emailPlainId);
        expect(plainInfo?.parent_item_id).toBeNull();
        expect(plainInfo?.parent_title).toBeNull();
        expect(plainInfo?.attachment_count).toBe(0);
        expect(plainInfo?.attachments).toHaveLength(0);

        for (const attId of [seeded.attInvoiceId, seeded.attProposalId]) {
          const info = batch.get(attId);
          expect(info?.parent_item_id).toBe(seeded.emailWithAttId);
          expect(info?.parent_title).toBe('Q4 Invoice and Proposal');
          expect(info?.attachment_count).toBe(0);
          expect(info?.attachments).toHaveLength(0);
        }

        // Empty batch returns an empty map without error on a minted scope.
        const emptyBatch = await store.getItemAttachments(privateScope, []);
        expect(emptyBatch.size).toBe(0);

        // 4. P10: A Secret attachment stays invisible in parent_item_id filter and batched getItemAttachments at all scopes.
        const secretAtt = await store.upsertItem({
          account_id: seeded.accountId,
          source: 'synthetic-source',
          external_id: 'att-secret-key',
          parent_item_id: seeded.emailWithAttId,
          media_kind: 'document',
          title: `secret-key-${SCRIPTED_SECRET_CANARY}.txt`,
          body_text: `token=${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'hash-att-secret',
          extract_status: 'ready',
        });
        expect(secretAtt.tier).toBe(LEVEL_SECRET);

        // Mark one non-secret attachment Private to confirm `secure: false` when settled Private.
        await helpers.settlePrivateViaJudge(store, seeded.attInvoiceId, 'hash-att-invoice');

        for (const scope of [privateScope, elevatedScope]) {
          const listed = await store.listItems(scope, {
            filter: { parent_item_id: seeded.emailWithAttId },
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          expect(listed.items.map((i) => i.id).sort()).toEqual(
            [seeded.attInvoiceId, seeded.attProposalId].sort(),
          );
          const afterBatch = await store.getItemAttachments(scope, [
            seeded.emailWithAttId,
            secretAtt.item_id,
          ]);
          expect(afterBatch.has(secretAtt.item_id)).toBe(false);
          const refreshedEmail = afterBatch.get(seeded.emailWithAttId);
          expect(refreshedEmail?.attachment_count).toBe(2);
          const refreshedMap = new Map(
            (refreshedEmail?.attachments ?? []).map((a) => [a.item_id, a]),
          );
          expect(refreshedMap.get(seeded.attInvoiceId)?.secure).toBe(false);
          expect(refreshedMap.get(seeded.attProposalId)?.secure).toBe(true);
        }
      } finally {
        await store.close();
      }
    });
  });

  registerStoreAttachmentRulesConformance(helpers);
}
