import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../testkit.ts';
import { accountHelperFolder } from '../../src/account-files.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  descriptor,
  limits,
  queueDeps,
  scriptedConnector,
  source,
  withStore,
} from './fixture.ts';

const local = { helper: 'fixture-bridge', handover: 'handover' };

for (const [label, operation, rel] of [
  ['helper root', 'list', ''],
  ['helper sibling', 'list', 'sibling'],
  ['handover subdirectory', 'list', 'handover/nested'],
  ['oversized file', 'read', 'handover/oversized.txt'],
] as const) {
  test(`queue local ${operation} refuses ${label} before reading it`, async () => {
    await withStore(async (store, dataDir) => {
      const account = await addAccount(store);
      const root = accountHelperFolder(dataDir, account.id);
      const target = join(root, rel);
      await mkdir(join(root, 'handover', 'nested'), { recursive: true });
      await mkdir(join(root, 'sibling'));
      await writeFile(join(root, 'handover', 'oversized.txt'), '01234');
      await writeFile(join(root, 'handover', 'within-cap.txt'), '0123');

      // Use atime as a filesystem read marker, calibrated against a real read of this path.
      // No wall-clock duration is measured.
      const markUnread = async () => {
        await utimes(target, 1, 2);
        return (await stat(target)).atimeMs;
      };
      const marker = await markUnread();
      if (operation === 'list') await readdir(target);
      else await readFile(target);
      const markerWorks = (await stat(target)).atimeMs !== marker;
      const before = await markUnread();
      const outcomes: string[] = [];
      const connector = scriptedConnector(
        async (ctx) => {
          outcomes.push((await ctx.local!.list(local.handover)).outcome);
          outcomes.push((await ctx.local!.read('handover/within-cap.txt')).outcome);
          outcomes.push((await ctx.local![operation](rel)).outcome);
          return { outcome: 'ok', items_emitted: 0 };
        },
        { ...descriptor, local },
      );
      const queue = createQueue({
        ...queueDeps(store, [connector]),
        dataDir,
        limits: { ...limits, EXTRACT_MAX_FILE_BYTES: 4 },
        helpers: { [local.helper]: { program: process.execPath, actions: {} } },
      });
      try {
        await queue.requestFreshness({ source }, { force: true });
      } finally {
        await queue.stop();
      }
      expect({
        outcomes,
        ...(markerWorks ? { read: (await stat(target)).atimeMs !== before } : {}),
      }).toEqual({
        outcomes: ['ok', 'ok', 'item_bad'],
        ...(markerWorks ? { read: false } : {}),
      });
    });
  });
}

test('queue local read refuses a growing file after reading at most cap plus one byte', async () => {
  await withStore(async (store, dataDir) => {
    const account = await addAccount(store);
    const handover = join(accountHelperFolder(dataDir, account.id), local.handover);
    const path = join(handover, 'growing.txt');
    const cap = 4;
    await mkdir(handover, { recursive: true });
    await writeFile(path, '1234');
    const { ino, dev } = await stat(path);

    const probe = await open(path);
    type FileHandle = typeof probe;
    const methods: FileHandle = Object.getPrototypeOf(probe);
    const original = { stat: methods.stat, read: methods.read, readFile: methods.readFile };
    await probe.close();
    const watched = new WeakSet<FileHandle>();
    let grew = false;
    let bytesRead = 0;
    let outcome: string | undefined;
    const connector = scriptedConnector(
      async (ctx) => {
        outcome = (await ctx.local!.read('handover/growing.txt')).outcome;
        return { outcome: 'ok', items_emitted: 0 };
      },
      { ...descriptor, local },
    );
    const queue = createQueue({
      ...queueDeps(store, [connector]),
      dataDir,
      limits: { ...limits, EXTRACT_MAX_FILE_BYTES: cap },
      helpers: { [local.helper]: { program: process.execPath, actions: {} } },
    });

    try {
      // Return the size the handle really saw, then grow that same inode before its first read.
      methods.stat = async function (this: FileHandle, ...args: unknown[]) {
        const size = await Reflect.apply(original.stat, this, args);
        if (!grew && size.ino === ino && size.dev === dev) {
          watched.add(this);
          grew = true;
          await appendFile(path, '567890abcdef');
        }
        return size;
      } as FileHandle['stat'];
      methods.read = async function (this: FileHandle, ...args: unknown[]) {
        const result = await Reflect.apply(original.read, this, args);
        if (watched.has(this)) bytesRead += result.bytesRead;
        return result;
      } as FileHandle['read'];
      methods.readFile = async function (this: FileHandle, ...args: unknown[]) {
        const result = await Reflect.apply(original.readFile, this, args);
        if (watched.has(this)) bytesRead += Buffer.byteLength(result);
        return result;
      } as FileHandle['readFile'];
      await queue.requestFreshness({ source }, { force: true });
    } finally {
      Object.assign(methods, original);
      await queue.stop();
    }
    expect({ grew, outcome }).toEqual({ grew: true, outcome: 'item_bad' });
    expect(bytesRead).toBeLessThanOrEqual(cap + 1);
  });
});
