import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ImportSettledItemInput,
  type IdentityKey,
  LEVEL_SECRET,
  type UpsertItemResult,
} from '@olympus/memory-core';
import { accountOriginalPath } from '../../../packages/memory-core/src/account-files.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { writeFiles, setFolderMode } from './file-state-fixtures.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  archive,
  digest,
  mapBatches,
  migrationDoor,
  paths,
  successful,
  watchStore,
} from './write-door-fixtures.ts';
import { evidenceScope, inspectDb, withEvidenceStore } from './write-store-evidence.ts';

const forbiddenWrites = new Set(['upsertItem', 'recordExtractResult', 'recordJudgeVerdict']);
const parentKey = 'gm-e2-parent';
const childKey = parentKey + '#part:1';

test('Store doors: settled import, owner rules and explicit people corrections, with the parent committed first', () =>
  withTempDir('l14-store-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    const calls = new Set<string>();
    const lookedUp = new Set<string>();
    const committed = new Map<string, string>();
    const keyOf = (key: IdentityKey) => JSON.stringify([key.kind, key.value_norm, key.source]);
    await successful(p, {
      openStore: watchStore(
        (method, [input]) => {
          calls.add(method);
          assert.ok(!forbiddenWrites.has(method), method);
          if (method === 'findIdentity') lookedUp.add(keyOf(input as IdentityKey));
          if (method === 'upsertIdentity') {
            const key = input as IdentityKey;
            assert.ok(lookedUp.has(keyOf(key)), 'identity must use the keyed Store lookup first');
          }
          if (method !== 'importSettledItem') return;
          const item = input as ImportSettledItemInput;
          if (item.external_id === childKey) {
            assert.ok(committed.has(parentKey), 'attachment arrived before its parent committed');
            assert.equal(item.parent_item_id, committed.get(parentKey));
          }
        },
        (method, [input], result) => {
          if (method === 'importSettledItem') {
            committed.set(
              (input as ImportSettledItemInput).external_id,
              (result as UpsertItemResult).item_id,
            );
          }
        },
      ),
    });
    for (const method of [
      'importSettledItem',
      'upsertOwnerRule',
      'upsertPerson',
      'upsertIdentity',
      'findIdentity',
      'joinPeople',
      'addPeopleExclusion',
    ])
      assert.ok(calls.has(method), method);
    const items = (await inspectDb(p.dataDir)).items;
    const parent = items.find((item) => item.external_id === parentKey);
    const child = items.find((item) => item.external_id === childKey);
    assert.ok(parent && child);
    assert.equal(child.parent_item_id, parent.id);
  }));

test('Chunk membership names the exact item ids and body hashes, even for an unrelated date neighbor', () =>
  withTempDir('l14-members-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    const committed = new Map<string, UpsertItemResult>();
    let mixedText: string | undefined;
    let observed: readonly { item_id: string; body_hash: string }[] | undefined;
    let target: { anchor: string; member: string } | undefined;
    await successful(p, {
      createReader(deps) {
        const reader = createV1Reader(deps);
        return {
          ...reader,
          readDataRoot(root, options) {
            const snapshot = reader.readDataRoot(root, options);
            function* pages() {
              for (const page of snapshot.pages()) {
                if (!('batch' in page) || target) {
                  yield page;
                  continue;
                }
                const ready = page.batch.items.filter(
                  (item) =>
                    item.body_text &&
                    item.conversation_external_id &&
                    page.settlements.some(
                      (s) => s.external_id === item.external_id && s.chunks.length,
                    ),
                );
                const anchor = ready.at(-1);
                const member = ready.find(
                  (item) =>
                    item !== anchor &&
                    item.conversation_external_id === anchor?.conversation_external_id,
                );
                if (!anchor || !member) {
                  yield page;
                  continue;
                }
                target = { anchor: anchor.external_id, member: member.external_id };
                const settlements = page.settlements.map((settlement) =>
                  settlement.external_id === anchor.external_id
                    ? {
                        ...settlement,
                        chunks: settlement.chunks.map((chunk, index) => {
                          if (index !== 0) return chunk;
                          const text = chunk.text + '\n' + member.body_text;
                          mixedText = text;
                          return {
                            ...chunk,
                            text,
                            text_hash: digest(Buffer.from(text)),
                            embedding: null,
                            members: [
                              {
                                external_id: anchor.external_id,
                                body_hash: digest(Buffer.from(anchor.body_text!)),
                              },
                              {
                                external_id: member.external_id,
                                body_hash: digest(Buffer.from(member.body_text!)),
                              },
                            ],
                          };
                        }),
                      }
                    : settlement,
                );
                yield { ...page, settlements };
              }
            }
            return {
              ...snapshot,
              pages,
              *batches() {
                for (const page of pages()) if ('batch' in page) yield page;
              },
            };
          },
        };
      },
      openStore: watchStore(
        (method, [input]) => {
          if (method !== 'replaceChunks' && method !== 'importSettledItem') return;
          const piece = (input as ImportSettledItemInput).chunks?.find(
            ({ text }) => text === mixedText,
          );
          if (piece) observed = piece.members;
        },
        (method, [input], outcome) => {
          if (method === 'importSettledItem') {
            committed.set(
              (input as ImportSettledItemInput).external_id,
              outcome as UpsertItemResult,
            );
          }
        },
      ),
    });
    assert.ok(target && observed);
    const expected = [target.anchor, target.member].map((id) => {
      const row = committed.get(id);
      assert.ok(row, id);
      return { item_id: row.item_id, body_hash: row.body_hash };
    });
    const byId = (a: { item_id: string }, b: { item_id: string }) =>
      a.item_id.localeCompare(b.item_id);
    assert.deepEqual([...observed].sort(byId), expected.sort(byId));
    // A real reader has no membership field on this head. Only this hand-over is supplied here.
  }));

test('Originals use placeOriginal after commit, preserve v1 bytes and count missing and Secret files', () =>
  withTempDir('l14-originals-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    const original = join(p.root, 'l14-kept-original.txt');
    const missing = join(p.root, 'l14-missing-original.txt');
    const bytes = 'made-up kept original';
    writeFileSync(original, bytes);
    const committed = new Map<string, string>();
    let seenOriginal = false;
    const result = await successful(p, {
      createReader: mapBatches((batch) => ({
        ...batch,
        settlements: batch.settlements.map((settlement) => ({
          ...settlement,
          ...(settlement.external_id === parentKey
            ? { original_path: original }
            : settlement.external_id === childKey
              ? { original_path: missing }
              : settlement.external_id === 'case-secret-1'
                ? { original_path: original }
                : {}),
        })),
      })),
      openStore: watchStore(
        async (method, [input]) => {
          if (method !== 'placeOriginal') return;
          const { item_id } = input as { item_id: string };
          if (item_id !== committed.get(parentKey)) return;
          const row = await withEvidenceStore(p.dataDir, (store) =>
            store.getItem(evidenceScope, item_id),
          );
          assert.ok(row);
          assert.equal(existsSync(accountOriginalPath(p.dataDir, row.account_id, item_id)), false);
        },
        async (method, [input], outcome) => {
          if (method === 'importSettledItem') {
            const item = input as ImportSettledItemInput;
            committed.set(item.external_id, (outcome as UpsertItemResult).item_id);
            if (item.external_id === parentKey) assert.equal(item.original?.kind, 'local');
            if (item.settled_tier === LEVEL_SECRET) assert.equal(item.original ?? null, null);
          }
          if (method !== 'placeOriginal') return;
          const { item_id } = input as { item_id: string };
          if (item_id !== committed.get(parentKey)) return;
          assert.equal(outcome, 'placed');
          const row = await withEvidenceStore(p.dataDir, (store) =>
            store.getItem(evidenceScope, item_id),
          );
          assert.ok(row);
          const destination = accountOriginalPath(p.dataDir, row.account_id, row.id);
          assert.equal(readFileSync(destination, 'utf8'), bytes);
          assert.notEqual(statSync(destination).ino, statSync(original).ino);
          seenOriginal = true;
        },
      ),
    });
    assert.ok(seenOriginal);
    assert.equal(readFileSync(original, 'utf8'), bytes);
    assert.ok(result.counts.originalsCopied > 0);
    assert.ok(result.counts.originalsMissing > 0);
    assert.ok(result.counts.originalsSkippedSecret > 0);
  }));

test('Extract errors stop as closed codes, Secret metadata and hashes are stripped, and removed is deleted', () =>
  withTempDir('l14-errors-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    const fixtures = { root: p.root, workDir: p.workDir, v2DataDir: p.dataDir };
    const secret = 'fixture confidential document title and body';
    const rawError = 'made-up extraction error containing /fixture/private/location';
    writeFiles(fixtures, [
      { id: 'secret-keys', secret: true, body: secret },
      { id: 'removed-file', deleted: true, body: 'former file' },
      { id: 'failed-file', failedExtract: true },
      { id: 'name-only', namesOnly: true },
    ]);
    setFolderMode(fixtures);
    const captured: unknown[] = [];
    const result = await successful(p, {
      createReader: mapBatches((batch) => ({
        ...batch,
        batch: {
          ...batch.batch,
          items: batch.batch.items.map((item) =>
            item.external_id === 'secret-keys'
              ? {
                  ...item,
                  title: secret,
                  body_text: secret,
                  metadata: { fixture: secret },
                  body_hash: digest(Buffer.from(secret)),
                }
              : item,
          ),
        },
        settlements: batch.settlements.map((s) =>
          s.external_id === 'failed-file' ? { ...s, extract_error: rawError } : s,
        ),
      })),
      onParityRow: (row) => captured.push(row),
      openStore: watchStore((method, [input]) => {
        if (method !== 'importSettledItem') return;
        captured.push(input);
        const item = input as ImportSettledItemInput;
        if (item.external_id !== 'secret-keys') return;
        assert.equal(item.title ?? null, null);
        assert.equal(item.body_hash ?? null, null);
        assert.deepEqual(JSON.parse(item.metadata_json ?? '{}'), {});
      }),
    });
    const data = await inspectDb(p.dataDir);
    const find = (id: string) => {
      const row = data.items.find((item) => item.external_id === id);
      assert.ok(row, id);
      return row;
    };
    const tombstone = find('secret-keys');
    assert.equal(tombstone.tier, LEVEL_SECRET);
    assert.equal(tombstone.title, null);
    assert.equal(tombstone.body_text, null);
    assert.equal(tombstone.body_hash, null);
    assert.deepEqual(JSON.parse(tombstone.metadata_json), {});
    assert.ok(!data.chunks.some((chunk) => chunk.item_id === tombstone.id));
    assert.equal(find('removed-file').status, 'deleted');
    assert.notEqual(find('removed-file').tier, LEVEL_SECRET);
    assert.equal(find('failed-file').extract_status, 'failed');
    assert.equal(find('failed-file').extract_error, 'failed');
    assert.equal(find('name-only').extract_status, 'skipped');
    assert.equal(find('name-only').body_text, null);
    const outputs = JSON.stringify({ data, result, captured });
    assert.ok(!outputs.includes(rawError));
    assert.ok(!outputs.includes(secret));
  }));
