// Store contract conformance suite (Plan 3.1, 3.2, R8, R9, R10, R15, P10, P17, P21, freeze review A & D).
// Runs through v2/testkit.ts on both Bun and Node.

import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import type {
  SecretScreen,
  SecretScreenInput,
  SecretScreenResult,
} from '../src/contracts/secret-screen.ts';
import type {
  Store,
  StoreDeps,
  UpsertChunkInput,
  UpsertItemInput,
} from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../src/types.ts';
import { registerStoreA31Conformance } from './store-a31.ts';
import { registerStoreA32Conformance } from './store-a32.ts';
import { registerStoreA33Conformance } from './store-a33.ts';
import { registerStoreA37Conformance } from './store-a37.ts';
import { registerStoreA38Conformance } from './store-a38.ts';
import { registerStoreA39Conformance } from './store-a39.ts';
import { registerStoreA41Conformance } from './store-a41.ts';
import { registerStoreA42Conformance } from './store-a42.ts';
import { registerStoreA47Conformance } from './store-a47.ts';
import { registerStoreA48Conformance } from './store-a48.ts';
import { registerStoreA58Conformance } from './store-a58.ts';
import { registerStoreA60Conformance } from './store-a60.ts';
import { registerStoreActiveIndexConformance } from './store-active-index.ts';
import { registerStoreAliasesConformance } from './store-aliases.ts';
import { registerStoreAttachmentsConformance } from './store-attachments.ts';
import { registerStoreBoundsConformance } from './store-bounds.ts';
import { registerStoreEditsConformance } from './store-edits-reactions.ts';
import { registerStoreFoldersConformance } from './store-folders.ts';
import { registerStoreIdentitiesConformance } from './store-identities.ts';
import { registerStoreIsolationConformance } from './store-isolation.ts';
import { registerStorePeopleBoundsConformance } from './store-people-bounds.ts';
import { registerStoreMembersConformance } from './store-members.ts';
import { registerStoreMetadataScopeConformance } from './store-metadata-scope.ts';
import { registerStoreOriginalsConformance } from './store-originals.ts';
import { registerStorePagingConformance } from './store-paging.ts';
import { registerStoreRuleChangesConformance } from './store-rule-changes.ts';
import { registerStoreScopeDurabilityConformance } from './store-scope-durability.ts';
import { registerStoreScopeUnitsConformance } from './store-scope-units.ts';
import { registerStoreSearchDoorConformance } from './store-search-door.ts';
import { registerStoreSecretScreenConformance } from './store-secret-screen.ts';
import {
  assertStoreModuleExports,
  collectStoreModuleExportIssues,
  registerStoreWallsConformance,
  runStoreExportsConformance,
} from './store-walls.ts';

export { assertStoreModuleExports, collectStoreModuleExportIssues, runStoreExportsConformance };

export type StoreFactoryOptions = StoreDeps;

export type StoreFactory = (
  dataDir: string,
  options: StoreFactoryOptions,
) => Store | Promise<Store>;

export interface StoreCoreHelpers {
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
  readonly makeChunk: (text: string, hash: string) => UpsertChunkInput;
}

export const SCRIPTED_SECRET_CANARY = 'SECRET_CANARY_TOKEN_VALUE';

export function createScriptedSecretScreen(
  canary = SCRIPTED_SECRET_CANARY,
  rulesVersion = 'scripted-v1',
): SecretScreen {
  const maskString = (s: string): string => s.split(canary).join('[REDACTED]');
  const maskRecord = (
    rec: Readonly<Record<string, unknown>> | null,
  ): Readonly<Record<string, unknown>> | null => {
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

async function settlePrivateViaJudge(
  store: Store,
  itemId: string,
  bodyHash: string,
): Promise<void> {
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

export function runStoreConformance(makeStore: StoreFactory, label = 'Store'): void {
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
          expect(staleChunks.reason).toBe('stale_body');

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

    const shared = { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk };
    registerStoreSecretScreenConformance(shared);
    registerStoreScopeDurabilityConformance(shared);
    registerStorePagingConformance(shared);
    registerStoreAttachmentsConformance(shared);
    registerStoreEditsConformance(shared);
    registerStoreIsolationConformance({ ...shared, label });
    registerStoreMembersConformance(shared);
    registerStoreWallsConformance(shared);
    registerStoreFoldersConformance(shared);
    registerStoreAliasesConformance(shared);
    registerStoreOriginalsConformance(shared);
    registerStoreA32Conformance(shared);
    registerStoreA33Conformance(shared);
    registerStoreA37Conformance(shared);
    registerStoreA38Conformance(shared);
    registerStoreA39Conformance(shared);
    registerStoreA41Conformance(shared);
    registerStoreA42Conformance(shared);
    registerStoreA47Conformance(shared);
    registerStoreA48Conformance(shared);
    registerStoreA58Conformance(shared);
    registerStoreA60Conformance(shared);
    registerStoreScopeUnitsConformance(shared);
    registerStoreRuleChangesConformance(shared);
    registerStoreActiveIndexConformance(shared);
    registerStoreIdentitiesConformance(shared);
    registerStorePeopleBoundsConformance(shared);
    registerStoreSearchDoorConformance(shared);
    registerStoreMetadataScopeConformance(shared);
    registerStoreBoundsConformance(shared);
    registerStoreA31Conformance(shared);
  });
}
