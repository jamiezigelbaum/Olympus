// Unit tests for the Store single write path, owner rule precedence, character offsets,
// photo ref release, out-of-order edges, and SQLite-backed vector persistence.

import { strict as assert } from 'node:assert';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen, SCRIPTED_SECRET_CANARY } from '../fixtures/secret-screen.ts';
import { mediaCachePath } from '../../src/account-files.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openStore } from '../../src/store/index.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../../src/types.ts';

const opts = () => ({ secretScreen: createScriptedSecretScreen(), limits: DEFAULT_LIMITS });

describe('Store single write path and rule precedence', () => {
  test('owner rule precedence: manual > child folder > parent folder & max across groupings > account > source > judge', async () => {
    await withTempDir('olympus-precedence-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a1',
          display_name: 'Acct',
        });
        const parentFolder = await store.upsertFolder({
          account_id: acct.id,
          external_id: 'f-parent',
          name: 'Parent',
        });
        const childFolder = await store.upsertFolder({
          account_id: acct.id,
          external_id: 'f-child',
          name: 'Child',
          parent_folder_id: parentFolder.id,
        });
        const otherFolder = await store.upsertFolder({
          account_id: acct.id,
          external_id: 'f-other',
          name: 'Other',
        });
        const conv = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'c1',
          kind: 'group',
          title: 'Team',
        });
        const person = await store.upsertPerson({ display_name: 'Dana' });

        // 1. Source rule = Private
        await store.upsertOwnerRule({
          target_kind: 'source',
          target_id: 'syn-src',
          rule_kind: 'tier',
          tier: LEVEL_PRIVATE,
          source_origin: 'dashboard',
        });
        const i1 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'm1',
          media_kind: 'text',
          body_text: 'Source ruled',
          extract_status: 'ready',
        });
        expect(i1.tier).toBe(LEVEL_PRIVATE);
        expect(i1.tier_source).toBe('owner_rule');

        // 2. Account rule = Secure overrides source rule
        await store.upsertOwnerRule({
          target_kind: 'account',
          target_id: acct.id,
          rule_kind: 'tier',
          tier: LEVEL_SECURE,
          source_origin: 'dashboard',
        });
        const i2 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'm2',
          media_kind: 'text',
          body_text: 'Account ruled',
          extract_status: 'ready',
        });
        expect(i2.tier).toBe(LEVEL_SECURE);

        // 3. Narrowest grouping overrides account: parent=Secure, child=Private -> Private
        await store.upsertOwnerRule({
          target_kind: 'folder',
          target_id: parentFolder.id,
          rule_kind: 'tier',
          tier: LEVEL_SECURE,
          source_origin: 'dashboard',
        });
        await store.upsertOwnerRule({
          target_kind: 'folder',
          target_id: childFolder.id,
          rule_kind: 'tier',
          tier: LEVEL_PRIVATE,
          source_origin: 'dashboard',
        });
        const i3 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'm3',
          media_kind: 'text',
          body_text: 'Child folder ruled',
          extract_status: 'ready',
          folder_ids: [childFolder.id],
        });
        expect(i3.tier).toBe(LEVEL_PRIVATE);

        // 4. Multiple groupings: childFolder=Private AND conv=Secure -> MAX = Secure
        await store.upsertOwnerRule({
          target_kind: 'conversation',
          target_id: conv.id,
          rule_kind: 'tier',
          tier: LEVEL_SECURE,
          source_origin: 'dashboard',
        });
        const i4 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'm4',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Multi grouping',
          extract_status: 'ready',
          folder_ids: [childFolder.id, otherFolder.id],
          people: [{ person_id: person.id, role: 'sender' }],
        });
        expect(i4.tier).toBe(LEVEL_SECURE);

        // 5. Person rule = Secret overrides conversation/folder; purges body & chunks
        await store.upsertOwnerRule({
          target_kind: 'person',
          target_id: person.id,
          rule_kind: 'tier',
          tier: LEVEL_SECRET,
          source_origin: 'dashboard',
        });
        const i5 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'm5',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Person secret',
          extract_status: 'ready',
          people: [{ person_id: person.id, role: 'sender' }],
        });
        expect(i5.tier).toBe(LEVEL_SECRET);
        expect(i5.purged_derived).toBe(true);

        // 6. Manual per-item choice beats Secure grouping rule (while Secret i4 stays Secret, P10)
        const privScope = createPrivateReadScope('test-prec');
        expect(await store.getItem(privScope, i4.item_id)).toBeNull();
        const i6 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'm6',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Conversation secure item',
          extract_status: 'ready',
          folder_ids: [childFolder.id, otherFolder.id],
        });
        expect(i6.tier).toBe(LEVEL_SECURE);
        const manualRule = await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: i6.item_id,
          rule_kind: 'tier',
          tier: LEVEL_PRIVATE,
          source_origin: 'dashboard',
        });
        expect(manualRule.affected_item_count).toBe(1);
        const readI6 = await store.getItem(privScope, i6.item_id);
        expect(readI6?.tier).toBe(LEVEL_PRIVATE);
        expect(readI6?.tier_source).toBe('manual');

        // 7. Deleting manual rule falls back to grouping max (conv = Secure on i6)
        const del = await store.deleteOwnerRule(manualRule.rule.id);
        expect(del.deleted).toBe(true);
        expect(del.affected_item_count).toBe(1);
        const revertedI6 = await store.getItem(privScope, i6.item_id);
        expect(revertedI6?.tier).toBe(LEVEL_SECURE);
        expect(revertedI6?.content_withheld).toBe(true);
      } finally {
        await store.close();
      }
    });
  });

  test('UTF-16 character offset validation and deletion of unreferenced media files', async () => {
    await withTempDir('olympus-offsets-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a1',
          display_name: 'Acct',
        });
        // Emoji uses 2 UTF-16 code units; length === 8 ('H','i',' ',hi,lo,' ','o','k')
        const body = 'Hi 🚀 ok';
        expect(body.length).toBe(8);

        const itemA = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'a',
          media_kind: 'image',
          body_text: body,
          body_hash: 'h-a',
          extract_status: 'ready',
        });
        const itemB = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'b',
          media_kind: 'image',
          body_text: body,
          body_hash: 'h-b',
          extract_status: 'ready',
        });

        // Out-of-bounds, negative, inverted, and non-integer offsets must throw
        await expect(
          store.replaceChunks({
            item_id: itemA.item_id,
            expected_body_hash: 'h-a',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: 9,
                text: body,
                text_hash: 't',
                index_version: 'v1',
              },
            ],
          }),
        ).rejects.toThrow();
        await expect(
          store.replaceChunks({
            item_id: itemA.item_id,
            expected_body_hash: 'h-a',
            chunks: [
              {
                chunk_index: 0,
                start_char: -1,
                end_char: 3,
                text: 'Hi ',
                text_hash: 't',
                index_version: 'v1',
              },
            ],
          }),
        ).rejects.toThrow();
        await expect(
          store.replaceChunks({
            item_id: itemA.item_id,
            expected_body_hash: 'h-a',
            chunks: [
              {
                chunk_index: 0,
                start_char: 5,
                end_char: 2,
                text: '',
                text_hash: 't',
                index_version: 'v1',
              },
            ],
          }),
        ).rejects.toThrow();

        const sharedHash = 'a'.repeat(64);
        const onlyAHash = 'b'.repeat(64);
        const sharedPath = mediaCachePath(dir, sharedHash);
        const onlyAPath = mediaCachePath(dir, onlyAHash);
        await store.replaceChunks({
          item_id: itemA.item_id,
          expected_body_hash: 'h-a',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: 5,
              text: 'Hi 🚀',
              text_hash: 't1',
              media_sha256: sharedHash,
              index_version: 'v1',
            },
            {
              chunk_index: 1,
              start_char: 5,
              end_char: 8,
              text: ' ok',
              text_hash: 't2',
              media_sha256: onlyAHash,
              index_version: 'v1',
            },
          ],
        });
        await store.replaceChunks({
          item_id: itemB.item_id,
          expected_body_hash: 'h-b',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: 8,
              text: body,
              text_hash: 't3',
              media_sha256: sharedHash,
              index_version: 'v1',
            },
          ],
        });

        await mkdir(dirname(sharedPath), { recursive: true });
        await writeFile(sharedPath, 'shared photo fixture');
        await writeFile(onlyAPath, 'item A photo fixture');

        // The shared file survives as long as item B still uses it.
        const deletedA = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'a',
          media_kind: 'image',
          status: 'deleted',
          deleted_at: Date.now(),
        });
        expect(deletedA.purged_derived).toBe(true);
        const afterDeletingA = await store.settleJournal();
        await assert.rejects(stat(onlyAPath), { code: 'ENOENT' });
        expect(afterDeletingA.media_owed).toBe(0);
        expect(await readFile(sharedPath, 'utf8')).toBe('shared photo fixture');

        // A Secret hit on item B drops the last reference.
        const secretB = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'b',
          media_kind: 'image',
          body_text: `leaked ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-b-secret',
          extract_status: 'ready',
        });
        expect(secretB.tier).toBe(LEVEL_SECRET);
        const afterMakingBSecret = await store.settleJournal();
        await assert.rejects(stat(sharedPath), { code: 'ENOENT' });
        expect(afterMakingBSecret.media_owed).toBe(0);
      } finally {
        await store.close();
      }
    });
  });

  test('out-of-order reply edges resolve when target arrives, and SQLite vectors persist and purge', async () => {
    await withTempDir('olympus-edges-vec-', async (dir) => {
      const store = await openStore(dir, opts());
      await store.setActiveIndexVersion('v1');
      const acct = await store.upsertAccount({
        source: 'syn-src',
        external_account_id: 'a1',
        display_name: 'Acct',
      });

      // Child arrives BEFORE parent
      const child = await store.upsertItem({
        account_id: acct.id,
        source: 'syn-src',
        external_id: 'reply-2',
        media_kind: 'text',
        body_text: 'Reply text',
        body_hash: 'h-child',
        extract_status: 'ready',
        reply_to_external_ids: ['parent-1'],
        chunks: [
          {
            id: 'ch-child',
            chunk_index: 0,
            start_char: 0,
            end_char: 10,
            text: 'Reply text',
            text_hash: 'h-child',
            embedding: new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer),
            embedding_dim: 4,
            index_version: 'v1',
          },
        ],
      });
      await store.recordJudgeVerdict({
        item_id: child.item_id,
        judged_hash: 'h-child',
        level: LEVEL_PRIVATE,
        judge_version: 'v1',
        model: 'syn-judge',
      });

      const parent = await store.upsertItem({
        account_id: acct.id,
        source: 'syn-src',
        external_id: 'parent-1',
        media_kind: 'text',
        body_text: 'Parent text',
        body_hash: 'h-parent',
        extract_status: 'ready',
      });
      await store.recordJudgeVerdict({
        item_id: parent.item_id,
        judged_hash: 'h-parent',
        level: LEVEL_PRIVATE,
        judge_version: 'v1',
        model: 'syn-judge',
      });

      const scope = createPrivateReadScope('test-edge');
      const edges = await store.getReplyEdges(scope, [parent.item_id], 10);
      expect(edges).toHaveLength(1);
      expect(edges[0]?.src_id).toBe(child.item_id);
      expect(edges[0]?.dst_id).toBe(parent.item_id);
      expect(edges[0]?.effective_tier).toBe(LEVEL_PRIVATE);
      expect(edges[0]?.content_withheld).toBe(false);

      // Reopen store and verify vector persisted in chunks
      await store.close();
      const reopened = await openStore(dir, opts());
      try {
        const hits = await reopened.searchVectors(scope, {
          vector: new Float32Array([1, 0, 0, 0]),
          limit: 5,
        });
        expect(hits.hits.map((h) => h.item_id)).toEqual([child.item_id]);

        // Turning item Secret purges vector from both SQLite and in-memory index
        await reopened.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'reply-2',
          media_kind: 'text',
          body_text: `secret ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-child-secret',
          extract_status: 'ready',
        });
        const afterHits = await reopened.searchVectors(scope, {
          vector: new Float32Array([1, 0, 0, 0]),
          limit: 5,
        });
        expect(afterHits.hits).toHaveLength(0);

        // Secret parent hides edge even to level-10 scope
        const secScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'test-sec',
          reason: 'verify secret edge hidden',
        });
        expect(await reopened.getReplyEdges(secScope, [parent.item_id], 10)).toHaveLength(0);
      } finally {
        await reopened.close();
      }
    });
  });

  test('withWriteBatch: atomic commit, rollback on throw, savepoint isolation, Secret WAL settle, and outer write serialization', async () => {
    await withTempDir('olympus-write-batch-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          id: 'acct-batch',
          source: 'syn-src',
          external_account_id: 'u-batch',
          display_name: 'Batch Acct',
        });

        // 1. Atomic commit + inner savepoint isolation (bad item caught, good items kept)
        const ids = await store.withWriteBatch(async (tx) => {
          const a = await tx.upsertItem({
            account_id: acct.id,
            source: 'syn-src',
            external_id: 'batch-ok-1',
            media_kind: 'text',
            body_text: 'First batch item',
            body_hash: 'hb-1',
            extract_status: 'ready',
          });
          let caughtMissingParent = false;
          try {
            await tx.upsertItem({
              account_id: acct.id,
              source: 'syn-src',
              external_id: 'batch-bad-parent',
              parent_item_id: 'nonexistent-parent-id',
              media_kind: 'text',
              body_text: 'Should rollback only inner savepoint',
              body_hash: 'hb-bad',
              extract_status: 'ready',
            });
          } catch {
            caughtMissingParent = true;
          }
          expect(caughtMissingParent).toBe(true);
          const b = await tx.upsertItem({
            account_id: acct.id,
            source: 'syn-src',
            external_id: 'batch-secret-2',
            media_kind: 'text',
            body_text: `contains ${SCRIPTED_SECRET_CANARY}`,
            body_hash: 'hb-2',
            extract_status: 'ready',
          });
          expect(b.tier).toBe(LEVEL_SECRET);
          return [a.item_id, b.item_id] as const;
        });

        const secScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'test-batch',
          reason: 'verify committed batch',
        });
        expect((await store.getItem(secScope, ids[0]))?.body_text).toBe('First batch item');
        expect(await store.getItem(secScope, ids[1])).toBeNull();
        // Secret WAL settlement ran immediately after outer COMMIT (clear_owed_since === null)
        expect((await store.settleJournal()).clear_owed_since).toBeNull();

        // 2. Uncaught throw rolls back the whole batch cleanly
        let threw = false;
        try {
          await store.withWriteBatch(async (tx) => {
            await tx.upsertItem({
              account_id: acct.id,
              source: 'syn-src',
              external_id: 'batch-rollback-3',
              media_kind: 'text',
              body_text: 'Must be rolled back',
              body_hash: 'hb-3',
              extract_status: 'ready',
            });
            throw new Error('simulated_batch_failure');
          });
        } catch {
          threw = true;
        }
        expect(threw).toBe(true);
        const inspected = await store.inspectImportedItems([
          {
            account_id: acct.id,
            source: 'syn-src',
            part: 'default',
            external_id: 'batch-rollback-3',
          },
        ]);
        expect(inspected[0]).toBeNull();

        // 3. Concurrent external write waits for active batch and survives even if batch rolls back
        let externalDone = false;
        let externalPromise!: Promise<unknown>;
        try {
          await store.withWriteBatch(async (tx) => {
            await tx.upsertItem({
              account_id: acct.id,
              source: 'syn-src',
              external_id: 'batch-aborted-4',
              media_kind: 'text',
              body_text: 'Will roll back',
              body_hash: 'hb-4',
              extract_status: 'ready',
            });
            externalPromise = store
              .upsertItem({
                account_id: acct.id,
                source: 'syn-src',
                external_id: 'external-after-batch-5',
                media_kind: 'text',
                body_text: 'Must survive outer batch rollback',
                body_hash: 'hb-5',
                extract_status: 'ready',
              })
              .then((r) => {
                externalDone = true;
                return r;
              });
            await Promise.resolve();
            expect(externalDone).toBe(false);
            throw new Error('abort_outer_batch');
          });
        } catch {
          // expected
        }
        await externalPromise;
        expect(externalDone).toBe(true);
        const [aborted, survived] = await store.inspectImportedItems([
          {
            account_id: acct.id,
            source: 'syn-src',
            part: 'default',
            external_id: 'batch-aborted-4',
          },
          {
            account_id: acct.id,
            source: 'syn-src',
            part: 'default',
            external_id: 'external-after-batch-5',
          },
        ]);
        expect(aborted).toBeNull();
        expect(survived).not.toBeNull();
      } finally {
        await store.close();
      }
    });
  });
});
