import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test } from '../../../../testkit.ts';
import { accountOriginalPath } from '../../src/account-files.ts';
import type { Queue } from '../../src/contracts/queue.ts';
import type { Store } from '../../src/contracts/store.ts';
import { ModelCallError } from '../../src/contracts/model-provider.ts';
import { createQueue } from '../../src/queue/index.ts';
import { ACCOUNT_ERROR_CODES, EXTRACT_ERROR_CODES, WORK_FAILURE_CODES } from '../../src/types.ts';
import { observeStore } from './class-store.ts';
import {
  addAccount,
  elevatedScope,
  epoch,
  item,
  queueDeps,
  scriptedConnector,
  signal,
  source,
  withStore,
} from './fixture.ts';
import { filesWithMarker } from './stored-marker.ts';

const mimeType = 'text/plain';

function observeWrite(store: Store, door: 'recordExtractResult' | 'recordWorkFailure') {
  const attempted = signal();
  const recorded = observeStore(store, async (method, _args, run) => {
    try {
      return await run();
    } finally {
      if (method === door) attempted.resolve();
    }
  });
  return { recorded, attempted: attempted.promise };
}

async function checkAfterWrite(
  queue: Queue,
  attempted: Promise<void>,
  store: Store,
  dataDir: string,
  marker: string,
) {
  try {
    await queue.start();
    await attempted;
  } finally {
    const [stopped] = await Promise.allSettled([queue.stop()]);
    await store.settleJournal();
    expect(await filesWithMarker(dataDir, marker)).toEqual([]);
    if (stopped.status === 'rejected') throw stopped.reason;
  }
}

for (const result of ['skipped', 'failed'] as const) {
  test(`A42: a terminal extractor ${result} result only persists an extract code`, async () => {
    await withStore(async (store, dataDir) => {
      const marker = `made-up-extractor-${result}-marker`;
      const account = await addAccount(store);
      const saved = await store.upsertItem({
        ...item('document'),
        source,
        account_id: account.id,
        media_kind: 'document',
        body_text: null,
        extract_status: 'pending',
        original: { kind: 'local', mime_type: mimeType },
      });
      const path = accountOriginalPath(dataDir, account.id, saved.item_id);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, 'synthetic original');

      const { recorded, attempted } = observeWrite(store, 'recordExtractResult');
      const queue = createQueue({
        ...queueDeps(recorded),
        dataDir,
        installBinDir: join(dataDir, 'bin'),
        nowMs: () => epoch,
        extractors: [
          {
            name: 'fixture-extractor',
            supportedMimeTypes: [mimeType],
            supports: (type) => type === mimeType,
            async extract() {
              return result === 'skipped'
                ? { status: result, reason: marker }
                : { status: result, error: marker, retryable: false };
            },
          },
        ],
      });
      await checkAfterWrite(queue, attempted, store, dataDir, marker);
      const row = await store.getItem(elevatedScope, saved.item_id);
      expect(row?.extract_status).toBe(result);
      expect(Object.keys(EXTRACT_ERROR_CODES)).toContain(row?.extract_error);
    });
  });
}

for (const failure of ['thrown error', 'model provider'] as const) {
  test(`A42: a failure from a ${failure} only persists a work code`, async () => {
    await withStore(async (store, dataDir) => {
      const marker = `made-up-${failure}-marker`;
      const account = await addAccount(store);
      const saved = await store.upsertItem({
        ...item('to-judge'),
        source,
        account_id: account.id,
        extract_status: 'ready',
      });
      const { recorded, attempted } = observeWrite(store, 'recordWorkFailure');
      const queue = createQueue({
        ...queueDeps(recorded),
        dataDir,
        installBinDir: join(dataDir, 'bin'),
        nowMs: () => epoch,
        sortStage: {
          async sort() {
            if (failure === 'thrown error') throw new Error(marker);
            throw new ModelCallError(marker, {
              kind: 'provider_error',
              provider: 'fixture-provider',
              model_short_name: 'fixture-model',
              retryable: true,
            });
          },
        },
      });
      await checkAfterWrite(queue, attempted, store, dataDir, marker);
      const rows = await store.listWorkFailures({ stage: 'judge' });
      const failureRow = rows.find(({ item_id }) => item_id === saved.item_id);
      expect(Object.keys(WORK_FAILURE_CODES)).toContain(failureRow?.last_error);
    });
  });
}

test('A42: a connector provider failure only persists an account code', async () => {
  await withStore(async (store, dataDir) => {
    const marker = 'made-up-connector-provider-failure-marker';
    const account = await addAccount(store);
    const connector = scriptedConnector(async () => ({
      outcome: 'transient',
      items_emitted: 0,
      message: marker,
    }));
    const queue = createQueue({
      ...queueDeps(store, [connector]),
      dataDir,
      installBinDir: join(dataDir, 'bin'),
    });
    try {
      const report = await queue.requestFreshness({ account_id: account.id }, { force: true });
      const entry = report.sources[0];
      expect(entry?.outcome).toBe('failed');
      expect(Object.keys(ACCOUNT_ERROR_CODES)).toContain(entry?.error);
      expect(JSON.stringify(report)).not.toContain(marker);
    } finally {
      await queue.stop();
    }
    await store.settleJournal();
    expect(Object.keys(ACCOUNT_ERROR_CODES)).toContain(
      (await store.getAccount(account.id))?.last_error,
    );
    expect(await filesWithMarker(dataDir, marker)).toEqual([]);
  });
});
