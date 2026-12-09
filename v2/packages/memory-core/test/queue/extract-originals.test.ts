import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { expect, test } from '../../../../testkit.ts';
import { openOwnedDir } from '../../src/owned-dir.ts';
import { accountOriginalPath } from '../../src/account-files.ts';
import type { Extractor, ExtractRequest } from '../../src/contracts/extractor.ts';
import type { ItemOriginal, Store } from '../../src/contracts/store.ts';
import { createQueue } from '../../src/queue/index.ts';
import { withHttp } from '../connectors/local-http-fixture.ts';
import {
  addAccount,
  descriptor,
  elevatedScope,
  epoch,
  item,
  limits,
  queueDeps,
  scriptedConnector,
  source,
  until,
  withStore,
} from './fixture.ts';

const payload = 'made-up attachment contents';
const mimeType = 'text/plain';
const keyHeader = 'x-fixture-key';
const syntheticKey = 'synthetic-sign-in';
const localOriginal = { kind: 'local', mime_type: mimeType } as const;

async function seedOriginal(store: Store, accountId: string, original: ItemOriginal) {
  return store.upsertItem({
    ...item('to-extract'),
    source,
    account_id: accountId,
    media_kind: 'document',
    body_text: null,
    extract_status: 'pending',
    original,
  });
}

function extractor(extract: Extractor['extract']): Extractor {
  return {
    name: 'fixture-extractor',
    supportedMimeTypes: [mimeType],
    supports: (type) => type === mimeType,
    extract,
  };
}

const ready = { status: 'ready', text: 'synthetic extracted text', partial: false } as const;

test('10(d,e) queue extracts from the kept local original and leaves the file in place', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    const saved = await seedOriginal(store, account.id, localOriginal);
    const path = accountOriginalPath(dataDir, account.id, saved.item_id);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, payload);
    const reads: { path: string; text: string; itemId: string }[] = [];
    const deps = {
      ...queueDeps(store),
      dataDir,
      extractors: [
        extractor(async (req) => {
          reads.push({
            path: req.file_path,
            text: await readFile(req.file_path, 'utf8'),
            itemId: req.item_id,
          });
          return ready;
        }),
      ],
    };
    const queue = createQueue(deps);
    try {
      await queue.start();
      await until(
        async () =>
          (await store.getItem(elevatedScope, saved.item_id))?.extract_status !== 'pending',
        'local extract result',
      );
      expect({
        status: (await store.getItem(elevatedScope, saved.item_id))?.extract_status,
        reads,
      }).toEqual({ status: 'ready', reads: [{ path, text: payload, itemId: saved.item_id }] });
      expect(await readFile(path, 'utf8')).toBe(payload);
    } finally {
      await queue.stop();
    }
  });
});

test('10(d) queue retries a missing local original', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    const saved = await seedOriginal(store, account.id, localOriginal);
    const deps = { ...queueDeps(store), dataDir, nowMs: () => epoch };
    const queue = createQueue(deps);
    try {
      await queue.start();
      await until(
        async () =>
          (await store.listWorkFailures({ stage: 'extract' })).length > 0 ||
          (await store.getItem(elevatedScope, saved.item_id))?.extract_status !== 'pending',
        'missing original outcome',
      );
      expect({
        status: (await store.getItem(elevatedScope, saved.item_id))?.extract_status,
        retries: (await store.listWorkFailures({ stage: 'extract' })).map(
          ({ item_id, attempts, parked }) => ({ item_id, attempts, parked }),
        ),
      }).toEqual({
        status: 'pending',
        retries: [{ item_id: saved.item_id, attempts: 1, parked: false }],
      });
    } finally {
      await queue.stop();
    }
  });
});

const cleanupCases = ['ready', 'skipped', 'failed', 'retry', 'throw', 'cancelled'] as const;

for (const ending of cleanupCases) {
  test(`10(d) queue removes signed remote work file after ${ending}`, async () => {
    await withStore(async (store, dataDir) => {
      const account = await addAccount(store);
      const requests: (string | undefined)[] = [];
      await withHttp(
        (req, res) => {
          requests.push(req.headers[keyHeader] === syntheticKey ? req.url : 'unsigned');
          res.writeHead(200).end(payload);
        },
        async (origin) => {
          const saved = await seedOriginal(store, account.id, {
            kind: 'remote',
            url: `${origin}/original`,
            mime_type: mimeType,
          });
          let read:
            | { req: ExtractRequest; text: string; dirMode: number; realWorkDir: string }
            | undefined;
          const connector = scriptedConnector(async () => ({ outcome: 'ok', items_emitted: 0 }), {
            ...descriptor,
            http: { signed: [origin] },
            auth: {
              kind: 'api_key',
              label: 'Fixture sign-in',
              placement: { in: 'header', name: keyHeader },
            },
          });
          const deps = {
            ...queueDeps(store, [connector]),
            dataDir,
            nowMs: () => epoch,
            extractors: [
              extractor(async (req) => {
                read = {
                  req,
                  text: await readFile(req.file_path, 'utf8'),
                  dirMode: (await lstat(dirname(req.file_path))).mode & 0o777,
                  // Amendment 27: the leaf is removed on release. Observe it while owned.
                  realWorkDir: await realpath(dirname(req.file_path)),
                };
                switch (ending) {
                  case 'ready':
                    return ready;
                  case 'skipped':
                    return { status: 'skipped', reason: 'fixture skip' };
                  case 'failed':
                    return {
                      status: 'failed',
                      error: 'fixture terminal failure',
                      retryable: false,
                    };
                  case 'retry':
                    return {
                      status: 'failed',
                      error: 'fixture retryable failure',
                      retryable: true,
                    };
                  case 'throw':
                    throw new Error('fixture extractor threw');
                  case 'cancelled':
                    const signal = req.signal;
                    if (!signal) throw new Error('Extractor did not receive a cancellation signal');
                    await new Promise<void>((resolve) => {
                      if (signal.aborted) resolve();
                      else signal.addEventListener('abort', () => resolve(), { once: true });
                    });
                    return ready;
                }
              }),
            ],
          };
          await deps.credentialStore.set(`${account.id}.api_key`, syntheticKey);
          const queue = createQueue(deps);
          try {
            await queue.start();
            const row = () => store.getItem(elevatedScope, saved.item_id);
            const failures = () => store.listWorkFailures({ stage: 'extract' });
            await until(
              async () =>
                Boolean(read) ||
                (await row())?.extract_status !== 'pending' ||
                (await failures()).length > 0,
              'remote extractor or terminal outcome',
            );
            expect({
              requests,
              extractorRead: read?.text,
            }).toEqual({ requests: ['/original'], extractorRead: payload });
            const { req, dirMode, realWorkDir } = read!;
            const root = await realpath(dataDir);
            const rel = relative(root, realWorkDir);
            expect(
              rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel),
            ).toBe(true);
            expect(dirMode).toBe(0o700);
            expect(req.item_id).toBe(saved.item_id);
            expect(req.mime_type).toBe(mimeType);
            if (ending === 'cancelled') {
              expect(req.signal).toBeDefined();
              await queue.stop();
            } else
              await until(
                async () => (await queue.status()).stages.extract.in_flight === 0,
                'remote extract to settle',
              );
            await expect(lstat(req.file_path)).rejects.toThrow('ENOENT');
            if (ending === 'retry' || ending === 'throw') {
              expect((await failures()).map(({ item_id, parked }) => [item_id, parked])).toEqual([
                [saved.item_id, false],
              ]);
            } else if (ending !== 'cancelled') {
              expect((await row())?.extract_status).toBe(ending);
            }

            // Recreate a leftover at the path this queue used, then open a fresh queue on that root.
            if (ending === 'ready') {
              await queue.stop();
              // Amendment 27: only a tagged leaf is eligible for crash cleanup.
              const work = openOwnedDir({
                parent: dataDir,
                name: 'extract-work',
                owner: '@olympus/memory-core/queue',
              });
              const leftover = work.makeLeaf('item');
              const leftoverFile = join(leftover, 'original.bin');
              await writeFile(leftoverFile, 'fixture left by an interrupted extract');
              const unrelated = join(dataDir, 'unrelated.txt');
              await writeFile(unrelated, 'keep');
              const reopened = createQueue(deps);
              try {
                await reopened.start();
                await expect(lstat(leftoverFile)).rejects.toThrow('ENOENT');
                expect(await readFile(unrelated, 'utf8')).toBe('keep');
              } finally {
                await reopened.stop();
              }
            }
          } finally {
            await queue.stop();
          }
        },
      );
    });
  });
}

test('10(d) queue skips an oversized original before invoking an extractor', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    const saved = await seedOriginal(store, account.id, localOriginal);
    const path = accountOriginalPath(dataDir, account.id, saved.item_id);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, payload);
    let calls = 0;
    const deps = {
      ...queueDeps(store),
      dataDir,
      limits: { ...limits, EXTRACT_MAX_FILE_BYTES: 3 },
      extractors: [
        extractor(async () => {
          calls += 1;
          return ready;
        }),
      ],
    };
    const queue = createQueue(deps);
    try {
      await queue.start();
      const row = () => store.getItem(elevatedScope, saved.item_id);
      await until(
        async () => (await row())?.extract_status !== 'pending',
        'oversized original outcome',
      );
      expect({
        status: (await row())?.extract_status,
        reason: (await row())?.extract_error,
        calls,
      }).toEqual({ status: 'skipped', reason: 'too_large', calls: 0 });
      expect(await readFile(path, 'utf8')).toBe(payload);
    } finally {
      await queue.stop();
    }
  });
});
