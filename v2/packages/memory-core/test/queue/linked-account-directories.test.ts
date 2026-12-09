import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createConnectorContext } from '../../src/connectors/context.ts';
import { dirname, join, relative, sep } from 'node:path';
import { expect, test, withTempDir } from '../../../../testkit.ts';
import { accountHelperFolder, accountOriginalPath } from '../../src/account-files.ts';
import type { ConnectorContext } from '../../src/contracts/connector.ts';
import { withHttp } from '../connectors/local-http-fixture.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  descriptor,
  item,
  queueDeps,
  scriptedConnector,
  source,
  elevatedScope,
  epoch,
  until,
  withStore,
} from './fixture.ts';

const local = { helper: 'fixture-bridge', handover: 'spool/inbox' };
const attachment = 'parcel.txt';
const bytes = 'synthetic parcel';
const targets = ['outside', 'inside', 'missing'] as const;
const phases = ['first use', 'between uses'] as const;

async function snapshot(dir: string): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    names.push(entry.name);
    if (entry.isDirectory()) {
      names.push(...(await snapshot(join(dir, entry.name))).map((name) => join(entry.name, name)));
    }
  }
  return names.sort();
}

async function linkAt(path: string, target: string) {
  await mkdir(dirname(path), { recursive: true });
  const heldPath = `${path}.fixture-real`;
  const exists = await lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
  if (exists) await rename(path, heldPath);
  await symlink(target, path, 'dir');
  return exists ? heldPath : undefined;
}

async function localOperations(ctx: ConnectorContext) {
  const handle = ctx.local!;
  return {
    list: (await handle.list(local.handover)).outcome,
    read: (await handle.read(`${local.handover}/${attachment}`)).outcome,
    run: (await handle.run('probe')).outcome,
    remove: (await handle.remove(`${local.handover}/discard.txt`)).outcome,
  };
}

async function emitOriginal(ctx: ConnectorContext, id: string) {
  // Either a refused batch or a per-item refusal counts; the caller checks the file as well.
  try {
    return (
      await ctx.emit({
        items: [
          {
            ...item(id),
            body_text: null,
            media_kind: 'document',
            attachment_ref: {
              local_path: `${local.handover}/${attachment}`,
              mime_type: 'text/plain',
            },
          },
        ],
      })
    ).accepted;
  } catch {
    return 0;
  }
}

function keptOriginal(path: string) {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  });
}

const components = [
  'accounts',
  'account',
  'helper',
  'handover parent',
  'handover',
  'originals',
] as const;
for (const [index, component] of components.entries()) {
  for (const kind of targets) {
    for (const phase of phases) {
      test(`queue refuses a ${kind} directory link at ${component} on ${phase}`, async () => {
        await withTempDir('olympus-link-outside-', async (outside) => {
          await withStore(async (store, rawDataDir) => {
            const dataDir = await realpath(rawDataDir);
            const account = await addAccount(store);
            const helper = accountHelperFolder(dataDir, account.id);
            const handover = join(helper, local.handover);
            const path =
              index === 5
                ? dirname(accountOriginalPath(dataDir, account.id, 'sample'))
                : join(
                    dataDir,
                    ...relative(dataDir, handover)
                      .split(sep)
                      .slice(0, index + 1),
                  );
            const testedOriginal = join(handover, attachment);
            const localPath = relative(path, handover);
            const target =
              kind === 'outside'
                ? outside
                : kind === 'inside'
                  ? join(dataDir, 'separate-fixture')
                  : join(outside, 'absent');

            const fillHandover = async () => {
              await mkdir(handover, { recursive: true });
              await writeFile(testedOriginal, bytes);
              await writeFile(join(handover, 'discard.txt'), 'discard fixture');
            };
            await writeFile(join(outside, 'sentinel'), 'outside fixture');
            if (kind === 'inside') await mkdir(target);
            if (kind !== 'missing' && index !== 5) {
              const donor = join(target, localPath);
              await mkdir(donor, { recursive: true });
              await writeFile(join(donor, attachment), bytes);
              await writeFile(join(donor, 'discard.txt'), 'discard fixture');
            }

            await fillHandover();
            let held = phase === 'first use' ? await linkAt(path, target) : undefined;
            const outsideBefore = await snapshot(outside);
            const insideBefore = kind === 'inside' ? await snapshot(target) : undefined;
            let operations: Awaited<ReturnType<typeof localOperations>> | undefined;
            let accepted: number | undefined;
            let healthy: typeof operations;
            let healthyOriginal: number | undefined;
            const connector = scriptedConnector(
              async (ctx) => {
                if (phase === 'between uses') {
                  healthy = await localOperations(ctx);
                  healthyOriginal = await emitOriginal(ctx, 'warm-up');
                  await fillHandover();
                  held = await linkAt(path, target);
                }
                if (index !== 5) operations = await localOperations(ctx);
                accepted = await emitOriginal(ctx, 'under-test');
                return { outcome: 'ok', items_emitted: accepted };
              },
              { ...descriptor, local },
            );
            const helpers = {
              [local.helper]: {
                program: process.execPath,
                actions: {
                  probe: { args: ['-e', 'process.stdout.write("fixture")'], wait: true },
                },
              },
            };
            const queue = createQueue({ ...queueDeps(store, [connector]), dataDir, helpers });
            let outerError: string | undefined;
            try {
              await queue.requestFreshness({ source }, { force: true });
            } catch (error) {
              outerError = String(error);
            } finally {
              await queue.stop();
            }

            if (phase === 'between uses') {
              expect({ healthy, healthyOriginal }).toEqual({
                healthy: { list: 'ok', read: 'ok', run: 'ok', remove: 'ok' },
                healthyOriginal: 1,
              });
            }
            if (index !== 5) {
              const ctx = createConnectorContext({
                ...queueDeps(store, [connector]),
                account,
                descriptor: connector.descriptor,
                dataDir,
                signal: new AbortController().signal,
                helpers,
              });
              expect(await localOperations(ctx)).toEqual({
                list: 'item_bad',
                read: 'item_bad',
                run: 'item_bad',
                remove: 'item_bad',
              });
            }
            const original = index === 5 ? testedOriginal : join(held!, localPath, attachment);
            expect({
              accepted,
              operations,
              outerError,
              original: await keptOriginal(original),
              outside: await snapshot(outside),
              inside: kind === 'inside' ? await snapshot(target) : undefined,
            }).toEqual({
              accepted: 0,
              operations:
                index === 5
                  ? undefined
                  : {
                      list: 'item_bad',
                      read: 'item_bad',
                      run: 'item_bad',
                      remove: 'item_bad',
                    },
              outerError: undefined,
              original: bytes,
              outside: outsideBefore,
              inside: insideBefore,
            });
          });
        });
      });
    }
  }
}

for (const kind of targets) {
  for (const phase of phases) {
    test(`queue refuses a ${kind} directory link at extract work on ${phase}`, async () => {
      await withTempDir('olympus-extract-outside-', async (outside) => {
        await withStore(async (store, rawDataDir) => {
          const dataDir = await realpath(rawDataDir);
          const account = await addAccount(store);
          const work = join(dataDir, 'extract-work');
          const target =
            kind === 'outside'
              ? outside
              : kind === 'inside'
                ? join(dataDir, 'separate-fixture')
                : join(outside, 'absent');
          if (kind === 'inside') await mkdir(target);
          await writeFile(join(outside, 'sentinel'), 'outside fixture');
          const before = await snapshot(outside);
          await withHttp(
            (_request, response) => response.writeHead(200).end(bytes),
            async (origin) => {
              let externalId = 'warm-up';
              const original = (id: string) => ({
                ...item(id),
                media_kind: 'document' as const,
                body_text: null,
                attachment_ref: { url: `${origin}/parcel`, mime_type: 'text/plain' },
              });
              const connector = scriptedConnector(
                async (ctx) => {
                  const { accepted } = await ctx.emit({ items: [original(externalId)] });
                  return { outcome: 'ok', items_emitted: accepted };
                },
                { ...descriptor, http: { signed: [origin] } },
              );
              const extracted: string[] = [];
              const queue = createQueue({
                ...queueDeps(store, [connector]),
                dataDir,
                nowMs: () => epoch,
                extractors: [
                  {
                    name: 'fixture-extractor',
                    supportedMimeTypes: ['text/plain'],
                    supports: () => true,
                    async extract(request) {
                      extracted.push(request.item_id);
                      return { status: 'ready', text: 'synthetic text', partial: false };
                    },
                  },
                ],
              });
              const saved = async (id: string) =>
                (
                  await store.listItems(elevatedScope, {
                    filter: { account_id: account.id },
                    limit: 2,
                  })
                ).items.find(({ external_id }) => external_id === id);
              try {
                if (phase === 'first use') {
                  await linkAt(work, target);
                  await expect(queue.start()).rejects.toThrow();
                } else {
                  await queue.start();
                  await queue.requestFreshness({ source }, { force: true });
                  await until(
                    async () => (await saved('warm-up'))?.extract_status === 'ready',
                    'warm-up extract',
                  );
                  await until(
                    async () => (await queue.status()).stages.extract.in_flight === 0,
                    'warm-up release',
                  );
                  expect(extracted).toEqual([(await saved('warm-up'))?.id]);
                  extracted.length = 0;
                  await linkAt(work, target);
                  externalId = 'under-test';
                  await queue.requestFreshness({ source }, { force: true });
                  const refused = async () => {
                    const row = await saved(externalId);
                    if (!row) return false;
                    return (
                      row.extract_status === 'failed' ||
                      row.extract_status === 'skipped' ||
                      (await store.listWorkFailures({ stage: 'extract' })).some(
                        ({ item_id }) => item_id === row.id,
                      )
                    );
                  };
                  await until(
                    async () => extracted.length > 0 || (await refused()),
                    'extract refusal',
                  );
                  expect(await refused()).toBe(true);
                }
              } finally {
                await queue.stop();
              }
              expect({ extracted, outside: await snapshot(outside) }).toEqual({
                extracted: [],
                outside: before,
              });
            },
          );
        });
      });
    });
  }
}

for (const door of ['context', 'queue'] as const) {
  for (const rootIsLink of [true, false]) {
    test(`${door} ${rootIsLink ? 'refuses a linked data folder' : 'allows a link above the data folder'}`, async () => {
      await withTempDir('olympus-link-parent-', async (parent) => {
        await withStore(async (store, actual) => {
          const link = join(parent, 'alias');
          await symlink(rootIsLink ? actual : dirname(actual), link, 'dir');
          const dataDir = rootIsLink ? link : join(link, relative(dirname(actual), actual));
          const account = await addAccount(store);
          const handover = join(accountHelperFolder(actual, account.id), local.handover);
          await mkdir(handover, { recursive: true });
          await writeFile(join(handover, attachment), bytes);
          const discard = join(handover, 'discard.txt');
          await writeFile(discard, 'keep if refused');
          const helpers = {
            [local.helper]: {
              program: process.execPath,
              actions: { probe: { args: ['-e', 'process.stdout.write("fixture")'], wait: true } },
            },
          };
          const before = await snapshot(actual);
          let operations: Awaited<ReturnType<typeof localOperations>> | undefined;
          let kept: number | undefined;
          const connector = scriptedConnector(
            async (ctx) => {
              operations = await localOperations(ctx);
              kept = await emitOriginal(ctx, 'fixture');
              return { outcome: 'ok', items_emitted: kept };
            },
            { ...descriptor, local },
          );
          const deps = { ...queueDeps(store, [connector]), dataDir, helpers };
          if (door === 'context') {
            const ctx = createConnectorContext({
              ...deps,
              account,
              descriptor: connector.descriptor,
              signal: new AbortController().signal,
            });
            await connector.sync(ctx);
          } else {
            const queue = createQueue(deps);
            try {
              await queue.requestFreshness({ source }, { force: true });
            } finally {
              await queue.stop();
            }
          }
          const outcome = rootIsLink ? 'item_bad' : 'ok';
          expect({ operations, kept }).toEqual({
            operations: { list: outcome, read: outcome, run: outcome, remove: outcome },
            kept: rootIsLink ? 0 : 1,
          });
          if (rootIsLink) {
            expect(await snapshot(actual)).toEqual(before);
            expect(await readFile(discard, 'utf8')).toBe('keep if refused');
            expect(await readFile(join(handover, attachment), 'utf8')).toBe(bytes);
          } else {
            await expect(lstat(discard)).rejects.toThrow('ENOENT');
          }
        });
      });
    });
  }
}
