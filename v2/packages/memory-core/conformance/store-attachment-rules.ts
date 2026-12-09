// Attachment propagation, missing-parent refusal, and parent item-rule conformance cases (L0 Amendment 5).
// Split from conformance/store-attachments.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE, createPrivateReadScope } from '../src/types.ts';
import {
  INVOICE_CANARY,
  JUDGED_SECURE_CANARY,
  PROPOSAL_CANARY,
  makeElevatedAttachmentScope,
  seedEmailWithTwoAttachments,
  settleSecureViaJudge,
  withAttachmentReader,
  withAttachmentStore,
  type StoreAttachmentsHelpers,
} from './store-attachments-helpers.ts';

export function registerStoreAttachmentRulesConformance(helpers: StoreAttachmentsHelpers): void {
  const withStore = (
    prefix: string,
    fn: (store: Store, dir: string) => Promise<void>,
  ): Promise<void> => withAttachmentStore(helpers, prefix, fn);

  const withReader = (dir: string, fn: (reader: Store) => Promise<void>): Promise<void> =>
    withAttachmentReader(helpers, dir, fn);

  const makeElevated = (callerId: string, reason: string) =>
    makeElevatedAttachmentScope(callerId, reason);

  test('A5: moving an email under a Secure label and new conversation updates following children and reapplies owner rules in the same transaction', async () => {
    await withStore('olympus-store-a5-moved-email-', async (store, dir) => {
      const accountId = await helpers.seedAccount(store);
      const privateScope = createPrivateReadScope('conformance-a5-moved-priv');
      const elevatedScope = makeElevated(
        'conformance-a5-moved-sec',
        'verify moved-email child content stays intact at level 10',
      );

      const inboxLabel = await store.upsertFolder({
        account_id: accountId,
        external_id: 'lbl-inbox',
        grouping_kind: 'label',
        name: 'Inbox',
      });
      const secureLabel = await store.upsertFolder({
        account_id: accountId,
        external_id: 'lbl-tax-secure',
        grouping_kind: 'label',
        name: 'Tax',
      });
      const ownLabel = await store.upsertFolder({
        account_id: accountId,
        external_id: 'lbl-own-archive',
        grouping_kind: 'label',
        name: 'Archive',
      });
      const convInitial = await store.upsertConversation({
        account_id: accountId,
        external_id: 'thread-initial',
        kind: 'thread',
        title: 'Initial Thread',
      });
      const convMoved = await store.upsertConversation({
        account_id: accountId,
        external_id: 'thread-moved',
        kind: 'thread',
        title: 'Tax Filing Thread',
      });
      const convOwn = await store.upsertConversation({
        account_id: accountId,
        external_id: 'thread-own',
        kind: 'thread',
        title: 'Own Attachment Thread',
      });

      // Owner rule set beforehand: this label is always Secure.
      await store.upsertOwnerRule({
        target_kind: 'label',
        target_id: secureLabel.id,
        rule_kind: 'tier',
        tier: LEVEL_SECURE,
        source_origin: 'dashboard',
      });

      const emailDate = Date.UTC(2026, 6, 1, 9, 0);
      const baseEmail = {
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'email-movable',
        media_kind: 'email' as const,
        title: 'Receipt email',
        body_text: 'Here is the PDF copy of the receipt.',
        body_hash: 'hash-a5-email',
        authored_at: emailDate,
        saved_at: emailDate,
        extract_status: 'ready' as const,
      };
      const email = await store.upsertItem({
        ...baseEmail,
        conversation_id: convInitial.id,
        folder_ids: [inboxLabel.id],
      });
      await helpers.settlePrivateViaJudge(store, email.item_id, 'hash-a5-email');

      // Child with no folders/conversation of its own follows the parent.
      const pdfFollowing = await store.upsertItem({
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'att-following-pdf',
        parent_item_id: email.item_id,
        media_kind: 'document',
        title: 'receipt.pdf',
        body_text: INVOICE_CANARY,
        body_hash: 'hash-a5-pdf',
        extract_status: 'ready',
        chunks: [helpers.makeChunk(INVOICE_CANARY, 'ch-a5-pdf')],
      });
      await helpers.settlePrivateViaJudge(store, pdfFollowing.item_id, 'hash-a5-pdf');

      // Child with its own explicit folder and conversation keeps its own.
      const attWithOwn = await store.upsertItem({
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'att-own-meta',
        parent_item_id: email.item_id,
        conversation_id: convOwn.id,
        media_kind: 'document',
        title: 'notes.pdf',
        body_text: PROPOSAL_CANARY,
        body_hash: 'hash-a5-own',
        extract_status: 'ready',
        folder_ids: [ownLabel.id],
      });
      await helpers.settlePrivateViaJudge(store, attWithOwn.item_id, 'hash-a5-own');

      const beforePdf = await store.getItem(privateScope, pdfFollowing.item_id);
      expect(beforePdf?.tier).toBe(LEVEL_PRIVATE);
      expect(beforePdf?.body_text).toBe(INVOICE_CANARY);
      expect(beforePdf?.content_withheld).toBe(false);
      expect(beforePdf?.folder_names).toContain('Inbox');
      expect(beforePdf?.folder_names).not.toContain('Tax');
      expect(beforePdf?.conversation_id).toBe(convInitial.id);

      // Move the email under the Secure label and into a new conversation (body unchanged).
      const movedEmail = await store.upsertItem({
        ...baseEmail,
        conversation_id: convMoved.id,
        folder_ids: [secureLabel.id],
      });
      expect(movedEmail.item_id).toBe(email.item_id);
      expect(movedEmail.tier).toBe(LEVEL_SECURE);

      await withReader(dir, async (reader) => {
        const afterPdfPriv = await reader.getItem(privateScope, pdfFollowing.item_id);
        expect(afterPdfPriv?.tier).toBe(LEVEL_SECURE);
        expect(afterPdfPriv?.body_text).toBeNull();
        expect(afterPdfPriv?.content_withheld).toBe(true);
        expect(afterPdfPriv?.folder_names).toContain('Tax');
        expect(afterPdfPriv?.folder_names).not.toContain('Inbox');
        expect(afterPdfPriv?.conversation_id).toBe(convMoved.id);

        const afterPdfSec = await reader.getItem(elevatedScope, pdfFollowing.item_id);
        expect(afterPdfSec?.body_text).toBe(INVOICE_CANARY);
        expect(afterPdfSec?.content_withheld).toBe(false);

        const underTax = new Set(
          (
            await reader.listItems(privateScope, {
              filter: { folder: 'Tax' },
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            })
          ).items.map((i) => i.id),
        );
        expect(underTax.has(email.item_id)).toBe(true);
        expect(underTax.has(pdfFollowing.item_id)).toBe(true);
        expect(underTax.has(attWithOwn.item_id)).toBe(false);

        const underInbox = new Set(
          (
            await reader.listItems(privateScope, {
              filter: { folder: 'Inbox' },
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            })
          ).items.map((i) => i.id),
        );
        expect(underInbox.has(email.item_id)).toBe(false);
        expect(underInbox.has(pdfFollowing.item_id)).toBe(false);

        const inMovedConv = new Set(
          (
            await reader.listItems(privateScope, {
              filter: { conversation_id: convMoved.id },
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            })
          ).items.map((i) => i.id),
        );
        expect(inMovedConv.has(email.item_id)).toBe(true);
        expect(inMovedConv.has(pdfFollowing.item_id)).toBe(true);
        expect(inMovedConv.has(attWithOwn.item_id)).toBe(false);

        const afterOwn = await reader.getItem(privateScope, attWithOwn.item_id);
        expect(afterOwn?.tier).toBe(LEVEL_PRIVATE);
        expect(afterOwn?.body_text).toBe(PROPOSAL_CANARY);
        expect(afterOwn?.content_withheld).toBe(false);
        expect(afterOwn?.folder_names).toContain('Archive');
        expect(afterOwn?.folder_names).not.toContain('Tax');
        expect(afterOwn?.conversation_id).toBe(convOwn.id);
      });
    });
  });

  test('A5: a child written before its parent exists in the store is refused and leaves no orphan', async () => {
    await withStore('olympus-store-a5-missing-parent-', async (store) => {
      const accountId = await helpers.seedAccount(store);
      const elevatedScope = makeElevated(
        'conformance-a5-orphan-check',
        'verify refused child leaves no orphan row',
      );

      await expect(
        store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orphan-att-1',
          parent_item_id: 'non-existent-parent-id',
          media_kind: 'document',
          title: 'orphan.pdf',
          body_text: 'ORPHAN_BODY_CANARY_NEVER_WRITTEN',
          body_hash: 'hash-orphan-1',
          saved_at: Date.UTC(2026, 6, 2),
          extract_status: 'ready',
          chunks: [helpers.makeChunk('ORPHAN_BODY_CANARY_NEVER_WRITTEN', 'ch-orphan-1')],
        }),
      ).rejects.toThrow();

      await expect(
        store.importSettledItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'orphan-att-settled',
          parent_item_id: 'non-existent-parent-id',
          media_kind: 'document',
          title: 'orphan-settled.pdf',
          body_text: 'ORPHAN_SETTLED_CANARY',
          body_hash: 'hash-orphan-settled',
          saved_at: Date.UTC(2026, 6, 2),
          extract_status: 'ready',
          settled_tier: LEVEL_PRIVATE,
          settled_tier_source: 'manual',
        }),
      ).rejects.toThrow();

      const listed = await store.listItems(elevatedScope, {
        limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
      });
      expect(listed.items).toHaveLength(0);
      const fts = await store.searchFts(elevatedScope, {
        query: 'ORPHAN_BODY_CANARY_NEVER_WRITTEN',
        limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
      });
      expect(fts.hits).toHaveLength(0);

      // Once the parent exists in the store, writing the child succeeds.
      const parent = await store.upsertItem({
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'parent-email-arrived',
        media_kind: 'email',
        title: 'Parent email',
        body_text: 'Parent arrived first.',
        body_hash: 'hash-parent-arrived',
        saved_at: Date.UTC(2026, 6, 2),
        extract_status: 'ready',
      });
      const child = await store.upsertItem({
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'orphan-att-1',
        parent_item_id: parent.item_id,
        media_kind: 'document',
        title: 'orphan.pdf',
        body_text: INVOICE_CANARY,
        body_hash: 'hash-child-ok',
        extract_status: 'ready',
      });
      expect((await store.getItem(elevatedScope, child.item_id))?.parent_item_id).toBe(
        parent.item_id,
      );
    });
  });

  test('A5: an item rule marking a parent Secure raises both attachments in the same transaction and its removal restores their own levels', async () => {
    await withStore('olympus-store-a5-item-rule-raise-', async (store, dir) => {
      const seeded = await seedEmailWithTwoAttachments(store, helpers);
      const privateScope = createPrivateReadScope('conformance-a5-raise-priv');
      const elevatedScope = makeElevated(
        'conformance-a5-raise-sec',
        'verify attachment text intact while raised by parent item rule',
      );

      await helpers.settlePrivateViaJudge(store, seeded.attInvoiceId, 'hash-att-invoice');
      await helpers.settlePrivateViaJudge(store, seeded.attProposalId, 'hash-att-proposal');
      const attAlreadySecure = await store.upsertItem({
        account_id: seeded.accountId,
        source: 'synthetic-source',
        external_id: 'att-judged-secure',
        parent_item_id: seeded.emailWithAttId,
        media_kind: 'document',
        title: 'board-memo.pdf',
        body_text: JUDGED_SECURE_CANARY,
        body_hash: 'hash-att-judged-secure',
        extract_status: 'ready',
      });
      await settleSecureViaJudge(store, attAlreadySecure.item_id, 'hash-att-judged-secure');

      expect((await store.getItem(privateScope, seeded.attInvoiceId))?.body_text).toBe(
        INVOICE_CANARY,
      );
      expect((await store.getItem(privateScope, seeded.attProposalId))?.body_text).toBe(
        PROPOSAL_CANARY,
      );
      expect((await store.getItem(privateScope, attAlreadySecure.item_id))?.content_withheld).toBe(
        true,
      );

      const ruleRes = await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: seeded.emailWithAttId,
        rule_kind: 'tier',
        tier: LEVEL_SECURE,
        source_origin: 'dashboard',
      });
      expect(ruleRes.affected_item_count).toBeGreaterThanOrEqual(3);

      await withReader(dir, async (reader) => {
        for (const id of [
          seeded.emailWithAttId,
          seeded.attInvoiceId,
          seeded.attProposalId,
          attAlreadySecure.item_id,
        ]) {
          const itemPriv = await reader.getItem(privateScope, id);
          expect(itemPriv?.tier).toBe(LEVEL_SECURE);
          expect(itemPriv?.body_text).toBeNull();
          expect(itemPriv?.content_withheld).toBe(true);
        }
        expect((await reader.getItem(elevatedScope, seeded.attInvoiceId))?.body_text).toBe(
          INVOICE_CANARY,
        );
        expect((await reader.getItem(elevatedScope, seeded.attProposalId))?.body_text).toBe(
          PROPOSAL_CANARY,
        );
      });

      const delRes = await store.deleteOwnerRule(ruleRes.rule.id);
      expect(delRes.deleted).toBe(true);
      expect(delRes.affected_item_count).toBeGreaterThanOrEqual(3);

      await withReader(dir, async (reader) => {
        const emailRestored = await reader.getItem(privateScope, seeded.emailWithAttId);
        expect(emailRestored?.tier).toBe(LEVEL_PRIVATE);
        expect(emailRestored?.content_withheld).toBe(false);

        const invRestored = await reader.getItem(privateScope, seeded.attInvoiceId);
        expect(invRestored?.tier).toBe(LEVEL_PRIVATE);
        expect(invRestored?.body_text).toBe(INVOICE_CANARY);
        expect(invRestored?.content_withheld).toBe(false);

        const propRestored = await reader.getItem(privateScope, seeded.attProposalId);
        expect(propRestored?.tier).toBe(LEVEL_PRIVATE);
        expect(propRestored?.body_text).toBe(PROPOSAL_CANARY);
        expect(propRestored?.content_withheld).toBe(false);

        const secStillSecure = await reader.getItem(privateScope, attAlreadySecure.item_id);
        expect(secStillSecure?.tier).toBe(LEVEL_SECURE);
        expect(secStillSecure?.body_text).toBeNull();
        expect(secStillSecure?.content_withheld).toBe(true);
      });
    });
  });

  test('A5: an item rule lowering a parent to Private lowers only the parent and leaves Secure attachments Secure', async () => {
    await withStore('olympus-store-a5-item-rule-lower-', async (store, dir) => {
      const accountId = await helpers.seedAccount(store);
      const privateScope = createPrivateReadScope('conformance-a5-lower-priv');
      const elevatedScope = makeElevated(
        'conformance-a5-lower-sec',
        'verify Secure attachment stays readable only at level 10 after parent is lowered',
      );

      const emailDate = Date.UTC(2026, 6, 3, 12, 0);
      const emailBody = 'Parent email body lowered by owner click.';
      const emailSecure = await store.upsertItem({
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'email-to-lower',
        media_kind: 'email',
        title: 'Summary email',
        body_text: emailBody,
        body_hash: 'hash-a5-lower-email',
        authored_at: emailDate,
        saved_at: emailDate,
        extract_status: 'ready',
      });
      await settleSecureViaJudge(store, emailSecure.item_id, 'hash-a5-lower-email');

      const attJudgedSecure = await store.upsertItem({
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'att-lower-judged-secure',
        parent_item_id: emailSecure.item_id,
        media_kind: 'document',
        title: 'tax-return.pdf',
        body_text: INVOICE_CANARY,
        body_hash: 'hash-a5-lower-att-1',
        extract_status: 'ready',
      });
      await settleSecureViaJudge(store, attJudgedSecure.item_id, 'hash-a5-lower-att-1');

      const attPendingSecure = await store.upsertItem({
        account_id: accountId,
        source: 'synthetic-source',
        external_id: 'att-lower-pending-secure',
        parent_item_id: emailSecure.item_id,
        media_kind: 'document',
        title: 'unjudged-contract.pdf',
        body_text: PROPOSAL_CANARY,
        body_hash: 'hash-a5-lower-att-2',
        extract_status: 'ready',
      });

      for (const id of [emailSecure.item_id, attJudgedSecure.item_id, attPendingSecure.item_id]) {
        const before = await store.getItem(privateScope, id);
        expect(before?.tier).toBe(LEVEL_SECURE);
        expect(before?.content_withheld).toBe(true);
      }

      const lowerRes = await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: emailSecure.item_id,
        rule_kind: 'tier',
        tier: LEVEL_PRIVATE,
        source_origin: 'dashboard',
      });
      expect(lowerRes.affected_item_count).toBeGreaterThanOrEqual(1);

      await withReader(dir, async (reader) => {
        const parentAfter = await reader.getItem(privateScope, emailSecure.item_id);
        expect(parentAfter?.tier).toBe(LEVEL_PRIVATE);
        expect(parentAfter?.body_text).toBe(emailBody);
        expect(parentAfter?.content_withheld).toBe(false);

        for (const [id, canary] of [
          [attJudgedSecure.item_id, INVOICE_CANARY],
          [attPendingSecure.item_id, PROPOSAL_CANARY],
        ] as const) {
          const attPriv = await reader.getItem(privateScope, id);
          expect(attPriv?.tier).toBe(LEVEL_SECURE);
          expect(attPriv?.body_text).toBeNull();
          expect(attPriv?.content_withheld).toBe(true);
          expect((await reader.getItem(elevatedScope, id))?.body_text).toBe(canary);
        }
      });
    });
  });
}
