// Attachment and parent-child conformance cases for Store (L0 Amendments 4 & 5).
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
import {
  SCRIPTED_SECRET_CANARY,
  type StoreFactory,
  type StoreFactoryOptions,
} from './store.ts';

export interface StoreAttachmentsHelpers {
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
  readonly makeChunk: (text: string, hash: string) => UpsertChunkInput;
}

const INVOICE_CANARY = 'CONFIDENTIAL_INVOICE_AMOUNT_42000';
const PROPOSAL_CANARY = 'CONFIDENTIAL_PROPOSAL_TERMS_OMEGA';
const JUDGED_SECURE_CANARY = 'CONFIDENTIAL_BOARD_MEMO_GAMMA';

async function settleSecureViaJudge(store: Store, itemId: string, bodyHash: string): Promise<void> {
  const verdict = await store.recordJudgeVerdict({
    item_id: itemId,
    judged_hash: bodyHash,
    level: LEVEL_SECURE,
    judge_version: 'conformance-v1',
    model: 'synthetic-judge',
  });
  expect(verdict.applied).toBe(true);
  expect(verdict.tier).toBe(LEVEL_SECURE);
  expect(verdict.tier_source).toBe('judge');
}

interface SeededEmailScenario {
  readonly accountId: string;
  readonly convId: string;
  readonly emailDate: number;
  readonly emailWithAttId: string;
  readonly emailPlainId: string;
  readonly attInvoiceId: string;
  readonly attProposalId: string;
  readonly attInvoiceRes: Awaited<ReturnType<Store['upsertItem']>>;
  readonly attProposalRes: Awaited<ReturnType<Store['upsertItem']>>;
}

async function seedEmailWithTwoAttachments(
  store: Store,
  helpers: Pick<StoreAttachmentsHelpers, 'seedAccount' | 'settlePrivateViaJudge' | 'makeChunk'>,
): Promise<SeededEmailScenario> {
  const accountId = await helpers.seedAccount(store);
  const conv = await store.upsertConversation({
    account_id: accountId,
    external_id: 'thread-q4-vendor',
    kind: 'thread',
    title: 'Vendor Q4 Thread',
  });
  const folder = await store.upsertFolder({
    account_id: accountId,
    external_id: 'fld-finance',
    grouping_kind: 'folder',
    name: 'Finance',
  });
  const alice = await store.upsertPerson({ display_name: 'Alice Vance', is_exchanged: true });
  const bob = await store.upsertPerson({ display_name: 'Bob Chen', is_exchanged: true });
  const aliceId = await store.upsertIdentity({
    person_id: alice.id,
    kind: 'email',
    value_norm: 'alice@example.test',
    display_name: 'Alice Vance',
    name_source: 'contact',
    link_reason: 'exact_email',
    source: 'synthetic-source',
  });

  const emailDate = Date.UTC(2026, 5, 15, 10, 0);
  const plainDate = Date.UTC(2026, 5, 20, 10, 0);

  const emailWithAtt = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'email-with-att',
    conversation_id: conv.id,
    sender_identity_id: aliceId.id,
    is_from_me: false,
    media_kind: 'email',
    title: 'Q4 Invoice and Proposal',
    body_text: 'Please see the attached invoice and proposal.',
    body_hash: 'hash-email-with-att',
    authored_at: emailDate,
    saved_at: emailDate,
    extract_status: 'ready',
    folder_ids: [folder.id],
    people: [
      { person_id: alice.id, role: 'sender' },
      { person_id: bob.id, role: 'recipient' },
    ],
  });
  await helpers.settlePrivateViaJudge(store, emailWithAtt.item_id, 'hash-email-with-att');

  const emailPlain = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'email-plain',
    conversation_id: conv.id,
    sender_identity_id: aliceId.id,
    is_from_me: false,
    media_kind: 'email',
    title: 'Quick Follow-up',
    body_text: 'Following up without attachments.',
    body_hash: 'hash-email-plain',
    authored_at: plainDate,
    saved_at: plainDate,
    extract_status: 'ready',
  });
  await helpers.settlePrivateViaJudge(store, emailPlain.item_id, 'hash-email-plain');

  // Children omit conversation, sender, recipients, folders, and dates: Store inherits them from the parent
  // at write time, while leaving each child's privacy level to be judged on its own content.
  const attInvoiceRes = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'att-invoice',
    parent_item_id: emailWithAtt.item_id,
    media_kind: 'document',
    title: 'invoice-2026-q4.pdf',
    body_text: INVOICE_CANARY,
    body_hash: 'hash-att-invoice',
    extract_status: 'ready',
    chunks: [helpers.makeChunk(INVOICE_CANARY, 'ch-att-invoice')],
  });

  const attProposalRes = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: 'att-proposal',
    parent_item_id: emailWithAtt.item_id,
    media_kind: 'document',
    title: 'proposal-v2.pdf',
    body_text: PROPOSAL_CANARY,
    body_hash: 'hash-att-proposal',
    extract_status: 'ready',
    chunks: [helpers.makeChunk(PROPOSAL_CANARY, 'ch-att-proposal')],
  });

  return {
    accountId,
    convId: conv.id,
    emailDate,
    emailWithAttId: emailWithAtt.item_id,
    emailPlainId: emailPlain.item_id,
    attInvoiceId: attInvoiceRes.item_id,
    attProposalId: attProposalRes.item_id,
    attInvoiceRes,
    attProposalRes,
  };
}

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

        const matchingWithAtt = await store.listMatchingItemIds(privateScope, {
          has_attachment: true,
        });
        expect(matchingWithAtt.has(seeded.emailWithAttId)).toBe(true);
        expect(matchingWithAtt.has(seeded.emailPlainId)).toBe(false);
        expect(matchingWithAtt.has(seeded.attInvoiceId)).toBe(false);
        expect(matchingWithAtt.has(seeded.attProposalId)).toBe(false);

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

        const byRecipient = await store.listMatchingItemIds(privateScope, { person: 'Bob Chen' });
        expect(byRecipient.has(seeded.attInvoiceId)).toBe(true);
        expect(byRecipient.has(seeded.attProposalId)).toBe(true);

        const byFolder = await store.listMatchingItemIds(privateScope, { folder: 'Finance' });
        expect(byFolder.has(seeded.attInvoiceId)).toBe(true);
        expect(byFolder.has(seeded.attProposalId)).toBe(true);

        const byConversation = await store.listMatchingItemIds(privateScope, {
          conversation_id: seeded.convId,
        });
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
          const refreshedMap = new Map((refreshedEmail?.attachments ?? []).map((a) => [a.item_id, a]));
          expect(refreshedMap.get(seeded.attInvoiceId)?.secure).toBe(false);
          expect(refreshedMap.get(seeded.attProposalId)?.secure).toBe(true);
        }
      } finally {
        await store.close();
      }
    });
  });

  const withStore = (prefix: string, fn: (store: Store, dir: string) => Promise<void>): Promise<void> =>
    withTempDir(prefix, async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        await fn(store, dir);
      } finally {
        await store.close();
      }
    });

  const withReader = async (dir: string, fn: (reader: Store) => Promise<void>): Promise<void> => {
    const reader = await makeStore(dir, makeOptions());
    try {
      await fn(reader);
    } finally {
      await reader.close();
    }
  };

  const makeElevated = (callerId: string, reason: string) =>
    createElevatedReadScope({ maxLevel: LEVEL_SECURE, callerId, reason });

  test('A5: moving an email under a Secure label and new conversation updates following children and reapplies owner rules in the same transaction', async () => {
    await withStore('olympus-store-a5-moved-email-', async (store, dir) => {
      const accountId = await helpers.seedAccount(store);
      const privateScope = createPrivateReadScope('conformance-a5-moved-priv');
      const elevatedScope = makeElevated('conformance-a5-moved-sec', 'verify moved-email child content stays intact at level 10');

      const inboxLabel = await store.upsertFolder({ account_id: accountId, external_id: 'lbl-inbox', grouping_kind: 'label', name: 'Inbox' });
      const secureLabel = await store.upsertFolder({ account_id: accountId, external_id: 'lbl-tax-secure', grouping_kind: 'label', name: 'Tax' });
      const ownLabel = await store.upsertFolder({ account_id: accountId, external_id: 'lbl-own-archive', grouping_kind: 'label', name: 'Archive' });
      const convInitial = await store.upsertConversation({ account_id: accountId, external_id: 'thread-initial', kind: 'thread', title: 'Initial Thread' });
      const convMoved = await store.upsertConversation({ account_id: accountId, external_id: 'thread-moved', kind: 'thread', title: 'Tax Filing Thread' });
      const convOwn = await store.upsertConversation({ account_id: accountId, external_id: 'thread-own', kind: 'thread', title: 'Own Attachment Thread' });

      // Owner rule set beforehand: this label is always Secure.
      await store.upsertOwnerRule({ target_kind: 'label', target_id: secureLabel.id, rule_kind: 'tier', tier: LEVEL_SECURE, source_origin: 'dashboard' });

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
      const email = await store.upsertItem({ ...baseEmail, conversation_id: convInitial.id, folder_ids: [inboxLabel.id] });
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
      const movedEmail = await store.upsertItem({ ...baseEmail, conversation_id: convMoved.id, folder_ids: [secureLabel.id] });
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

        const underTax = await reader.listMatchingItemIds(privateScope, { folder: 'Tax' });
        expect(underTax.has(email.item_id)).toBe(true);
        expect(underTax.has(pdfFollowing.item_id)).toBe(true);
        expect(underTax.has(attWithOwn.item_id)).toBe(false);

        const underInbox = await reader.listMatchingItemIds(privateScope, { folder: 'Inbox' });
        expect(underInbox.has(email.item_id)).toBe(false);
        expect(underInbox.has(pdfFollowing.item_id)).toBe(false);

        const inMovedConv = await reader.listMatchingItemIds(privateScope, { conversation_id: convMoved.id });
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
      const elevatedScope = makeElevated('conformance-a5-orphan-check', 'verify refused child leaves no orphan row');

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

      const listed = await store.listItems(elevatedScope, { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT });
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
      expect((await store.getItem(elevatedScope, child.item_id))?.parent_item_id).toBe(parent.item_id);
    });
  });

  test('A5: an item rule marking a parent Secure raises both attachments in the same transaction and its removal restores their own levels', async () => {
    await withStore('olympus-store-a5-item-rule-raise-', async (store, dir) => {
      const seeded = await seedEmailWithTwoAttachments(store, helpers);
      const privateScope = createPrivateReadScope('conformance-a5-raise-priv');
      const elevatedScope = makeElevated('conformance-a5-raise-sec', 'verify attachment text intact while raised by parent item rule');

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

      expect((await store.getItem(privateScope, seeded.attInvoiceId))?.body_text).toBe(INVOICE_CANARY);
      expect((await store.getItem(privateScope, seeded.attProposalId))?.body_text).toBe(PROPOSAL_CANARY);
      expect((await store.getItem(privateScope, attAlreadySecure.item_id))?.content_withheld).toBe(true);

      const ruleRes = await store.upsertOwnerRule({ target_kind: 'item', target_id: seeded.emailWithAttId, rule_kind: 'tier', tier: LEVEL_SECURE, source_origin: 'dashboard' });
      expect(ruleRes.affected_item_count).toBeGreaterThanOrEqual(3);

      await withReader(dir, async (reader) => {
        for (const id of [seeded.emailWithAttId, seeded.attInvoiceId, seeded.attProposalId, attAlreadySecure.item_id]) {
          const itemPriv = await reader.getItem(privateScope, id);
          expect(itemPriv?.tier).toBe(LEVEL_SECURE);
          expect(itemPriv?.body_text).toBeNull();
          expect(itemPriv?.content_withheld).toBe(true);
        }
        expect((await reader.getItem(elevatedScope, seeded.attInvoiceId))?.body_text).toBe(INVOICE_CANARY);
        expect((await reader.getItem(elevatedScope, seeded.attProposalId))?.body_text).toBe(PROPOSAL_CANARY);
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
      const elevatedScope = makeElevated('conformance-a5-lower-sec', 'verify Secure attachment stays readable only at level 10 after parent is lowered');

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

      const lowerRes = await store.upsertOwnerRule({ target_kind: 'item', target_id: emailSecure.item_id, rule_kind: 'tier', tier: LEVEL_PRIVATE, source_origin: 'dashboard' });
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
