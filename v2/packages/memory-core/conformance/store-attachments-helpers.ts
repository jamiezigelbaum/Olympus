// Shared fixtures and helpers for attachment and parent-child Store conformance cases (A4 & A5).

import { expect, withTempDir } from '../../../testkit.ts';
import type { Store, UpsertChunkInput } from '../src/contracts/store.ts';
import { LEVEL_SECURE, createElevatedReadScope, type ReadScope } from '../src/types.ts';
import type { StoreFactory, StoreFactoryOptions } from './store.ts';

export interface StoreAttachmentsHelpers {
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
  readonly makeChunk: (text: string, hash: string) => UpsertChunkInput;
}

export const INVOICE_CANARY = 'CONFIDENTIAL_INVOICE_AMOUNT_42000';
export const PROPOSAL_CANARY = 'CONFIDENTIAL_PROPOSAL_TERMS_OMEGA';
export const JUDGED_SECURE_CANARY = 'CONFIDENTIAL_BOARD_MEMO_GAMMA';

export async function settleSecureViaJudge(
  store: Store,
  itemId: string,
  bodyHash: string,
): Promise<void> {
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

export interface SeededEmailScenario {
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

export async function seedEmailWithTwoAttachments(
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
    link_reason: 'shared_email',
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

export function withAttachmentStore(
  helpers: Pick<StoreAttachmentsHelpers, 'makeStore' | 'makeOptions'>,
  prefix: string,
  fn: (store: Store, dir: string) => Promise<void>,
): Promise<void> {
  return withTempDir(prefix, async (dir) => {
    const store = await helpers.makeStore(dir, helpers.makeOptions());
    try {
      await fn(store, dir);
    } finally {
      await store.close();
    }
  });
}

export async function withAttachmentReader(
  helpers: Pick<StoreAttachmentsHelpers, 'makeStore' | 'makeOptions'>,
  dir: string,
  fn: (reader: Store) => Promise<void>,
): Promise<void> {
  const reader = await helpers.makeStore(dir, helpers.makeOptions());
  try {
    await fn(reader);
  } finally {
    await reader.close();
  }
}

export function makeElevatedAttachmentScope(callerId: string, reason: string): ReadScope {
  return createElevatedReadScope({ maxLevel: LEVEL_SECURE, callerId, reason });
}
