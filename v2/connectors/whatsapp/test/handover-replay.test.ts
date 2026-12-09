import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConnectorContext, NormalizedBatch } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector } from '../src/index.ts';
import { fixtureId, handover, handoverContext, writeBridgeHandover } from './handover-fixture.ts';

// The lane has no Olympus Store implementation. Persist complete normalized
// batches, including any cursor, so a replay cannot hide changed batch data.
function batchStore(dir: string) {
  const cursorPath = join(dir, 'cursor.json');
  const knownIds = new Set<string>();
  return {
    async isKnownExternalId(id: string) {
      return knownIds.has(id);
    },
    async getCursor(): ReturnType<ConnectorContext['getCursor']> {
      return JSON.parse(await readFile(cursorPath, 'utf8'));
    },
    async emit(batch: NormalizedBatch) {
      const encoded = JSON.stringify(batch);
      const key = createHash('sha256').update(encoded).digest('hex');
      await writeFile(join(dir, key), encoded);
      if (batch.cursor !== undefined) await writeFile(cursorPath, JSON.stringify(batch.cursor));
      for (const item of batch.items) knownIds.add(item.external_id);
      return { accepted: batch.items.length };
    },
    async snapshot() {
      const names = await readdir(dir);
      return Promise.all(names.sort().map(async (name) => [name, await readFile(join(dir, name))]));
    },
  };
}

test('A failed remove replays identical batch bytes after the connector clock advances', async () => {
  await withTempDir('l7-handover-replay-', async (dir) => {
    const helper = await writeBridgeHandover(dir);
    const storeDir = join(dir, 'store');
    await mkdir(storeDir);
    await writeFile(join(storeDir, 'cursor.json'), '{}');
    const store = batchStore(storeDir);
    let attempts = 0;
    const beforeRemove = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('injected remove failure after emit');
    };
    async function sync(nowMs: number, checkKnown = true) {
      const ctx = handoverContext(helper, beforeRemove).ctx;
      const batches: NormalizedBatch[] = [];
      const result = await createWhatsAppConnector()
        .sync({
          ...ctx,
          nowMs: () => nowMs,
          getCursor: store.getCursor,
          isKnownExternalId: checkKnown ? store.isKnownExternalId : async () => false,
          async emit(batch) {
            const receipt = await store.emit(batch);
            batches.push(structuredClone(batch));
            return receipt;
          },
        })
        .catch((error: unknown) => ({ error }));
      return { result, batches };
    }

    const first = await sync(Date.parse('2026-12-08T11:00:00Z'));
    expect(attempts).toBe(1);
    expect(first.batches.flatMap((batch) => batch.items).map((item) => item.external_id)).toEqual([
      fixtureId,
    ]);
    expect(await readdir(join(helper, handover))).not.toEqual([]);
    const before = await store.snapshot();

    // Uncommitted replay at a later clock emits identical batch bytes.
    attempts = 0;
    const uncommitted = await sync(Date.parse('2026-12-09T12:00:00Z'), false);
    expect(uncommitted.batches.map((batch) => JSON.stringify(batch))).toEqual(
      first.batches.map((batch) => JSON.stringify(batch)),
    );

    // Committed replay skips already-known plain messages, preserves the store, and drains the hand-over.
    const replay = await sync(Date.parse('2026-12-09T12:00:00Z'), true);

    if ('error' in replay.result) throw replay.result.error;
    expect(replay.result.outcome).toBe('ok');
    expect(await store.snapshot()).toEqual(before);
    expect((await readdir(join(helper, handover))).filter((n) => !n.startsWith('.'))).toEqual([]);
  });
});
