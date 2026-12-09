// Must-hold tests for fix pass 1 items 3, 4, 5, and 8:
// - Audit #4: one embed predicate across regular and priority nextPendingWork('embed').
// - Audit #5: 0002 migration backfills existing 0001 chunks/names/items_without_chunks/verdicts,
//             and searchNames includes live non-Secret item titles.
// - Audit #8: searchFts has no 16-token truncation cap and returns exact character offsets.
// - Audit #3: Secret raise via owner rule purges chunks/stretches/vectors and scrubs raw bytes.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { createStoreEntities } from '../../src/store/entities.ts';
import { openStore } from '../../src/store/index.ts';
import { runMigrations } from '../../src/store/migrate.ts';
import { runItemWrite } from '../../src/store/write-path.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../../src/types.ts';

const opts = () => ({ secretScreen: createScriptedSecretScreen(), limits: DEFAULT_LIMITS });

describe('Fix pass 1 must-hold proofs (embed predicate, 0002 backfill, FTS offsets, Secret rule purge)', () => {
  test('Audit #4: regular and priority embed work both require complete active-version coverage', async () => {
    await withTempDir('l1-embed-predicate-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          source: 'syn-embed',
          external_account_id: 'emb-1',
          display_name: 'Embed Account',
        });
        const vec = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer);
        const now = Date.UTC(2026, 7, 1);

        // 1. No chunks -> pending embed
        const noChunks = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-embed',
          external_id: 'no-chunks',
          media_kind: 'text',
          body_text: 'Needs chunks',
          body_hash: 'h-nc',
          authored_at: now + 1,
          saved_at: now + 1,
          extract_status: 'ready',
        });

        // 2. Unembedded chunk -> pending embed
        const unembedded = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-embed',
          external_id: 'unembedded',
          media_kind: 'text',
          body_text: 'Unembedded chunk',
          body_hash: 'h-unemb',
          authored_at: now + 2,
          saved_at: now + 2,
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: 16,
              text: 'Unembedded chunk',
              text_hash: 'ch-unemb',
              index_version: 'v2',
            },
          ],
        });

        // 3. Stale version embedded chunk -> pending embed for active version 'v2'
        const staleVer = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-embed',
          external_id: 'stale-ver',
          media_kind: 'text',
          body_text: 'Stale embedding version',
          body_hash: 'h-stale',
          authored_at: now + 3,
          saved_at: now + 3,
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: 23,
              text: 'Stale embedding version',
              text_hash: 'ch-stale',
              embedding: vec,
              embedding_dim: 4,
              index_version: 'v1',
            },
          ],
        });

        // 4. Current-version embedded chunk -> NOT pending (neither regular nor priority)
        const fullyEmbedded = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-embed',
          external_id: 'fully-emb',
          media_kind: 'text',
          body_text: 'Already embedded at v2',
          body_hash: 'h-full',
          authored_at: now + 4,
          saved_at: now + 4,
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: 22,
              text: 'Already embedded at v2',
              text_hash: 'ch-full',
              embedding: vec,
              embedding_dim: 4,
              index_version: 'v2',
            },
          ],
        });

        // 5. A current-version vector for only one chunk leaves the item owed.
        const hasCurrentPlusNull = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-embed',
          external_id: 'mixed-emb',
          media_kind: 'text',
          body_text: 'Part one. Part two.',
          body_hash: 'h-mix',
          authored_at: now + 5,
          saved_at: now + 5,
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: 9,
              text: 'Part one.',
              text_hash: 'ch-m0',
              embedding: vec,
              embedding_dim: 4,
              index_version: 'v2',
            },
            {
              chunk_index: 1,
              start_char: 10,
              end_char: 19,
              text: 'Part two.',
              text_hash: 'ch-m1',
              index_version: 'v2',
            },
          ],
        });

        await store.setActiveIndexVersion('v2');
        const regular = await store.nextPendingWork('embed', {
          limit: 20,
          now_ms: now + 100,
        });
        expect(regular.map((w) => w.item_id)).toEqual([
          hasCurrentPlusNull.item_id,
          staleVer.item_id,
          unembedded.item_id,
          noChunks.item_id,
        ]);

        // Priority uses the same completeness rule as the ordinary queue.
        const priority = await store.nextPendingWork('embed', {
          limit: 20,
          now_ms: now + 100,
          priority_item_ids: [fullyEmbedded.item_id, hasCurrentPlusNull.item_id, noChunks.item_id],
        });
        expect(priority.filter((w) => w.priority).map((w) => w.item_id)).toEqual([
          hasCurrentPlusNull.item_id,
          noChunks.item_id,
        ]);
        expect(priority.some((w) => w.item_id === fullyEmbedded.item_id)).toBe(false);
      } finally {
        await store.close();
      }
    });
  });

  test('Audit #5: 0002 migration backfills existing 0001 chunks and names, and searchNames includes item titles', async () => {
    await withTempDir('l1-0002-backfill-', async (dir) => {
      const dbPath = join(dir, 'olympus.db');
      const rawDb = await openDatabase(dbPath, { limits: DEFAULT_LIMITS });
      const screen = createScriptedSecretScreen();
      let liveItemId = '';
      let noChunkItemId = '';
      let personId = '';
      let convId = '';
      let folderId = '';
      try {
        expect(runMigrations(rawDb, 1)).toBe(1);
        const entities = createStoreEntities(rawDb, DEFAULT_LIMITS);
        const acct = await entities.upsertAccount({
          source: 'syn-backfill',
          external_account_id: 'ext-acct-bf',
          display_name: 'Backfill Account',
        });
        const person = await entities.upsertPerson({
          display_name: 'Nadia Backfill',
          is_exchanged: true,
        });
        personId = person.id;
        const ident = await entities.upsertIdentity({
          person_id: person.id,
          kind: 'handle',
          value_norm: '@nadiabf',
          display_name: 'Nadia Alias',
          name_source: 'contact',
          link_reason: 'exact',
          source: 'syn-backfill',
        });
        const conv = await entities.upsertConversation({
          account_id: acct.id,
          external_id: 'ext-conv-bf',
          kind: 'group',
          title: 'Migration Planning Room',
        });
        convId = conv.id;
        const folder = await entities.upsertFolder({
          account_id: acct.id,
          external_id: 'ext-fld-bf',
          name: 'Quarterly Ledger',
        });
        folderId = folder.id;

        const liveBody = 'Pre-migration body containing ZIRCON_BACKFILL_TOKEN';
        liveItemId = runItemWrite(rawDb, DEFAULT_LIMITS, screen, {
          kind: 'import_settled',
          input: {
            account_id: acct.id,
            source: 'syn-backfill',
            external_id: 'ext-live',
            conversation_id: conv.id,
            sender_identity_id: ident.id,
            media_kind: 'document',
            title: 'Aurora Backfill Spec',
            body_text: liveBody,
            body_hash: 'hash-bf-live',
            authored_at: 1700000001000,
            saved_at: 1700000001000,
            extract_status: 'ready',
            folder_ids: [folder.id],
            chunks: [
              {
                id: 'chunk-bf-live',
                chunk_index: 0,
                start_char: 0,
                end_char: liveBody.length,
                heading: 'Backfill Heading',
                text: liveBody,
                text_hash: 'ch-hash-bf-live',
                index_version: 'v1',
              },
            ],
            settled_tier: LEVEL_PRIVATE,
            settled_tier_source: 'manual',
            screened_hash: 'hash-bf-live',
          },
        }).item_id;

        noChunkItemId = runItemWrite(rawDb, DEFAULT_LIMITS, screen, {
          kind: 'import_settled',
          input: {
            account_id: acct.id,
            source: 'syn-backfill',
            external_id: 'ext-nochunks',
            conversation_id: conv.id,
            media_kind: 'text',
            title: 'Unchunked Backfill Note',
            body_text: 'Needs chunks after migration',
            body_hash: 'hash-bf-nc',
            authored_at: 1700000002000,
            saved_at: 1700000002000,
            extract_status: 'ready',
            settled_tier: LEVEL_PRIVATE,
            settled_tier_source: 'manual',
            screened_hash: 'hash-bf-nc',
          },
        }).item_id;

        runItemWrite(rawDb, DEFAULT_LIMITS, screen, {
          kind: 'import_settled',
          input: {
            account_id: acct.id,
            source: 'syn-backfill',
            external_id: 'ext-secret',
            media_kind: 'text',
            title: 'FORBIDDEN_SECRET_TITLE_TOKEN',
            body_text: null,
            body_hash: 'hash-bf-sec',
            authored_at: 1700000003000,
            saved_at: 1700000003000,
            extract_status: 'ready',
            settled_tier: LEVEL_SECRET,
            settled_tier_source: 'secret_screen',
            screened_hash: 'hash-bf-sec',
          },
        });
      } finally {
        rawDb.close();
      }

      // Opening the Store applies 0002_fts_and_indexes.sql on top of the pre-populated 0001 DB.
      const store = await openStore(dir, opts());
      try {
        const scope = createPrivateReadScope('backfill-check');
        const fts = await store.searchFts(scope, {
          query: 'ZIRCON_BACKFILL_TOKEN',
          limit: 10,
        });
        expect(fts.hits.map((h) => h.item_id)).toEqual([liveItemId]);
        expect(fts.hits[0]?.heading).toBe('Backfill Heading');

        const personHit = await store.searchNames(scope, 'Nadia Back');
        expect(personHit.some((c) => c.kind === 'person' && c.id === personId)).toBe(true);

        const identHit = await store.searchNames(scope, 'Nadia Ali');
        expect(identHit.some((c) => c.kind === 'person' && c.id === personId)).toBe(true);

        const convHit = await store.searchNames(scope, 'Migration Plan');
        expect(convHit.some((c) => c.kind === 'conversation' && c.id === convId)).toBe(true);

        const folderHit = await store.searchNames(scope, 'Quarterly Led');
        expect(folderHit.some((c) => c.kind === 'folder' && c.id === folderId)).toBe(true);

        // Item titles are indexed and returned by searchNames.
        const itemHit = await store.searchNames(scope, 'Aurora Backfill');
        expect(itemHit.some((c) => c.id === liveItemId && c.title === 'Aurora Backfill Spec')).toBe(
          true,
        );

        // Secret item title is never backfilled into searchNames.
        const secretHit = await store.searchNames(scope, 'FORBIDDEN_SECRET');
        expect(secretHit).toHaveLength(0);

        // Pre-existing chunkless item is backfilled into items_without_chunks.
        await store.setActiveIndexVersion('v1');
        const pendingEmbed = await store.nextPendingWork('embed', {
          limit: 10,
          now_ms: Date.now(),
        });
        expect(pendingEmbed.some((p) => p.item_id === noChunkItemId)).toBe(true);
      } finally {
        await store.close();
      }
    });
  });

  test('Audit #8: searchFts returns full chunk text (no 16-token truncation) with exact UTF-16 offsets', async () => {
    await withTempDir('l1-fts-no-16-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          source: 'syn-fts',
          external_account_id: 'fts-1',
          display_name: 'FTS Account',
        });
        const prefix = 'Intro paragraph before the second chunk.\n';
        const longWords = Array.from({ length: 35 }, (_, i) => `word${i}`).join(' ');
        const secondChunk = `OBSIDIAN_FULL_TEXT_CANARY ${longWords} END_MARKER_TOKEN`;
        const fullBody = prefix + secondChunk;
        const startChar = prefix.length;
        const endChar = fullBody.length;

        const item = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-fts',
          external_id: 'long-doc',
          media_kind: 'document',
          title: 'Long Spec',
          body_text: fullBody,
          body_hash: 'h-long',
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: prefix.length,
              text: prefix,
              text_hash: 'ch-0',
              index_version: 'v1',
            },
            {
              chunk_index: 1,
              start_char: startChar,
              end_char: endChar,
              heading: 'Detailed Section',
              text: secondChunk,
              text_hash: 'ch-1',
              index_version: 'v1',
            },
          ],
        });
        await store.recordJudgeVerdict({
          item_id: item.item_id,
          judged_hash: 'h-long',
          level: LEVEL_PRIVATE,
          judge_version: 'v1',
          model: 'syn-judge',
        });

        const scope = createPrivateReadScope('fts-no-16');
        const res = await store.searchFts(scope, {
          query: 'OBSIDIAN_FULL_TEXT_CANARY',
          limit: 5,
        });
        expect(res.hits).toHaveLength(1);
        expect(res.hits[0]?.start_char).toBe(startChar);
        expect(res.hits[0]?.end_char).toBe(endChar);
        expect(res.hits[0]?.snippet).toBe(secondChunk);
        expect(res.hits[0]?.snippet).toContain('END_MARKER_TOKEN');
        expect(fullBody.slice(res.hits[0]!.start_char, res.hits[0]!.end_char)).toBe(secondChunk);
      } finally {
        await store.close();
      }
    });
  });

  test('Audit #3: raising a folder rule to Secret purges chunks, stretches, vectors, and raw DB bytes', async () => {
    await withTempDir('l1-secret-rule-purge-', async (dir) => {
      const store = await openStore(dir, opts());
      try {
        const acct = await store.upsertAccount({
          source: 'syn-sec-rule',
          external_account_id: 'sr-1',
          display_name: 'Secret Rule Account',
        });
        const folder = await store.upsertFolder({
          account_id: acct.id,
          external_id: 'fld-secret-target',
          name: 'Vault Folder',
        });
        const conv = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'conv-sr',
          kind: 'group',
          title: 'Chat',
        });
        const token = 'RULE_SECRET_PURGE_CANARY_98412';
        const vec = new Float32Array([0, 1, 0, 0]);
        const vecBytes = new Uint8Array(vec.buffer);

        const anchor = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-sec-rule',
          external_id: 'anchor',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: 'Anchor text',
          body_hash: 'h-anchor',
          authored_at: 1000,
          saved_at: 1000,
          extract_status: 'ready',
        });
        const target = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-sec-rule',
          external_id: 'target',
          conversation_id: conv.id,
          media_kind: 'image',
          title: 'Vault Photo',
          body_text: `Caption ${token}`,
          body_hash: 'h-target',
          authored_at: 2000,
          saved_at: 2000,
          extract_status: 'ready',
          folder_ids: [folder.id],
          chunks: [
            {
              id: 'ch-sr-own',
              chunk_index: 0,
              start_char: 0,
              end_char: `Caption ${token}`.length,
              text: `Caption ${token}`,
              text_hash: 'chh-own',
              media_sha256: 'sha-vault-photo',
              embedding: vecBytes,
              embedding_dim: 4,
              index_version: 'v1',
            },
          ],
        });
        await store.replaceChunks({
          item_id: anchor.item_id,
          expected_body_hash: 'h-anchor',
          chunks: [
            {
              id: 'ch-sr-stretch',
              last_item_id: target.item_id,
              chunk_index: 0,
              start_char: 0,
              end_char: `Anchor text\nCaption ${token}`.length,
              text: `Anchor text\nCaption ${token}`,
              text_hash: 'chh-stretch',
              embedding: vecBytes,
              embedding_dim: 4,
              index_version: 'v1',
              members: [
                { item_id: anchor.item_id, body_hash: 'h-anchor' },
                { item_id: target.item_id, body_hash: 'h-target' },
              ],
            },
          ],
        });

        const ruleRes = await store.upsertOwnerRule({
          target_kind: 'folder',
          target_id: folder.id,
          rule_kind: 'tier',
          tier: LEVEL_SECRET,
          source_origin: 'dashboard',
        });
        expect(ruleRes.affected_item_count).toBe(1);

        const secScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'sr-check',
          reason: 'verify Secret rule purge',
        });
        expect(await store.getItem(secScope, target.item_id)).toBeNull();
        expect(await store.getChunksForItem(secScope, target.item_id, { limit: 20 })).toHaveLength(
          0,
        );
        expect(await store.getChunksForItem(secScope, anchor.item_id, { limit: 20 })).toHaveLength(
          0,
        );
        expect((await store.searchFts(secScope, { query: token, limit: 10 })).hits).toHaveLength(0);
        await store.setActiveIndexVersion('v1');
        expect((await store.searchVectors(secScope, { vector: vec, limit: 10 })).hits).toHaveLength(
          0,
        );

        const dbPath = join(dir, 'olympus.db');
        for (const suffix of ['', '-wal', '-shm']) {
          try {
            const bytes = await readFile(dbPath + suffix);
            expect(bytes.includes(Buffer.from(token))).toBe(false);
          } catch (err) {
            if (suffix === '' || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
        }
      } finally {
        await store.close();
      }
    });
  });
});
