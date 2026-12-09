import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../testkit.ts';
import { accountHelperFolder, accountOriginalPath } from '../../src/account-files.ts';
import { createIngestHandler, hashExternalItemId } from '../../src/connectors/ingest.ts';
import type { ConnectorContext, SourceLocalSpec } from '../../src/contracts/connector.ts';
import { createQueue } from '../../src/queue/index.ts';
import type { Store } from '../../src/contracts/store.ts';
import type {
  ItemOriginal,
  UpsertItemInput,
  UpsertItemResult,
} from '../../src/contracts/store-types.ts';
import { observeStore } from '../queue/class-store.ts';
import {
  addAccount,
  descriptor,
  epoch,
  item,
  part,
  queueDeps,
  scriptedConnector,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';
import { token } from './push-fixture.ts';

const localSpec: SourceLocalSpec = { helper: 'fixture-helper', handover: 'handover' };
const localDescriptor = { ...descriptor, local: localSpec };

async function setup(store: Store, dir: string) {
  const account = await addAccount(store);
  const localRoot = accountHelperFolder(dir, account.id);
  const handover = join(localRoot, localSpec.handover);
  const outside = join(dir, 'outside');
  await mkdir(handover, { recursive: true });
  await mkdir(outside);
  await writeFile(join(localRoot, 'inside.txt'), 'made-up inside data');
  await writeFile(join(handover, 'ready.txt'), 'made-up attachment');
  await writeFile(join(handover, '.pending.txt'), 'unfinished attachment');
  await symlink('ready.txt', join(handover, 'media-link.txt'));
  const outsideFile = join(outside, 'outside.txt');
  await writeFile(outsideFile, 'made-up outside data');
  await symlink(outside, join(localRoot, 'link'), 'dir');
  const helper = join(dir, 'fixture-helper.ts');
  await writeFile(helper, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n');
  const helpers = {
    [localSpec.helper]: {
      program: process.execPath,
      actions: {
        inspect: { args: [helper, 'fixed-argument'], wait: true },
      },
    },
  };
  return { localRoot, handover, outsideFile, account, helpers };
}

// Forced freshness is usable before start, so extraction cannot consume the originals under test.
async function syncLocal(
  store: Store,
  dataDir: string,
  helpers: Awaited<ReturnType<typeof setup>>['helpers'],
  check: (ctx: ConnectorContext) => Promise<void>,
) {
  let failure: { error: unknown } | undefined;
  const connector = scriptedConnector(async (ctx) => {
    try {
      await check(ctx);
    } catch (error) {
      failure = { error };
      return { outcome: 'item_bad', items_emitted: 0 };
    }
    return { outcome: 'ok', items_emitted: 0 };
  }, localDescriptor);
  const queue = createQueue({ ...queueDeps(store, [connector]), dataDir, helpers });
  try {
    const report = await queue.requestFreshness({ source }, { force: true });
    if (failure) throw failure.error;
    expect(report.sources.map(({ outcome }) => outcome)).toEqual(['synced']);
  } finally {
    await queue.stop();
  }
}

function requireLocal(ctx: ConnectorContext) {
  if (!ctx.local) {
    throw new Error('Configured helper did not get a local context');
  }
  return ctx.local;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

test('local read and list refuse traversal, absolute paths and symlink targets', async () => {
  await withStore(async (store, dir) => {
    const { helpers, outsideFile } = await setup(store, dir);
    await syncLocal(store, dir, helpers, async (ctx) => {
      const local = requireLocal(ctx);
      for (const bad of ['../outside/outside.txt', outsideFile]) {
        expect((await local.read(bad)).outcome).toBe('item_bad');
        expect((await local.list(bad)).outcome).toBe('item_bad');
      }
      expect((await local.read('link/outside.txt')).outcome).toBe('item_bad');
      expect((await local.list('link')).outcome).toBe('item_bad');

      // Amendment 35: only the declared handover can be listed.
      expect((await local.list('')).outcome).toBe('item_bad');
      const listing = await local.list(localSpec.handover);
      if (listing.outcome !== 'ok') throw new Error('Expected to list the handover');
      expect(listing.entries.map(({ name, kind }) => [name, kind])).toEqual([
        ['media-link.txt', 'other'],
        ['ready.txt', 'file'],
      ]);
      const result = await local.read('inside.txt');
      if (result.outcome !== 'ok') {
        throw new Error('Expected to read a regular account file');
      }
      expect(new TextDecoder().decode(result.bytes)).toBe('made-up inside data');
    });
  });
});

test('local run accepts a named table action using only its engine-supplied arguments', async () => {
  await withStore(async (store, dir) => {
    const { helpers } = await setup(store, dir);
    await syncLocal(store, dir, helpers, async (ctx) => {
      const local = requireLocal(ctx);
      expect(await local.run('inspect')).toEqual({
        outcome: 'ok',
        exit_code: 0,
        output: JSON.stringify(['fixed-argument']),
      });
      expect((await local.run('inspect connector-argument')).outcome).toBe('item_bad');
      expect((await local.run('unlisted')).outcome).toBe('item_bad');
    });
  });
});

function attachment(externalId: string, localPath: string) {
  return {
    ...item(externalId),
    body_text: null,
    media_kind: 'document' as const,
    attachment_ref: { local_path: localPath, mime_type: 'text/plain' },
  };
}

test('connector emit refuses attachments outside the hand-over and non-regular files', async () => {
  await withStore(async (store, dir) => {
    const { helpers, outsideFile } = await setup(store, dir);
    await syncLocal(store, dir, helpers, async (ctx) => {
      for (const path of [
        outsideFile,
        'link/outside.txt',
        'inside.txt',
        'handover/media-link.txt',
      ]) {
        const bad = attachment('outside-attachment', path);
        const result = await ctx.emit({ items: [bad] }).then(
          (receipt) => ({ kind: 'receipt' as const, receipt }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        );
        if (result.kind === 'error') {
          expect(String(result.error)).toMatch(/\blocal_path\b/);
        } else {
          expect(result.receipt.accepted).toBe(0);
        }
        expect(await storedItems(store)).toEqual([]);
      }
      const accepted = await ctx.emit({
        items: [attachment('inside-attachment', 'handover/ready.txt')],
      });
      expect(accepted.accepted).toBe(1);
    });
  });
});

test('the /v1/ingest handler refuses even an in-folder local attachment path', async () => {
  await withStore(async (store, dir) => {
    const { account } = await setup(store, dir);
    const handler = createIngestHandler(queueDeps(store));
    const bad = attachment('pushed-attachment', 'handover/ready.txt');
    const reply = await handler.ingest(
      { account_id: account.id, source, part },
      {
        items: [item('valid-first'), bad],
      },
      token,
    );
    expect(reply.accepted).toBe(0);
    expect(reply.errors?.find((error) => error.external_id === bad.external_id)?.message).toMatch(
      /\blocal_path\b/,
    );
    expect(await storedItems(store)).toEqual([]);
  });
});

test('10(a) lists finished hand-over files and removes only regular files in the hand-over', async () => {
  await withStore(async (store, dir) => {
    const { helpers, localRoot, handover } = await setup(store, dir);
    await syncLocal(store, dir, helpers, async (ctx) => {
      const local = requireLocal(ctx);
      const listing = await local.list(localSpec.handover);
      expect(listing.outcome === 'ok' && listing.entries.map(({ name }) => name)).toEqual([
        'media-link.txt',
        'ready.txt',
      ]);
      await mkdir(join(handover, 'subdir'));
      await writeFile(join(localRoot, 'handover-other.txt'), 'outside hand-over');
      for (const rel of [
        'inside.txt',
        'handover-other.txt',
        'handover',
        'handover/subdir',
        'handover/media-link.txt',
        'handover/../inside.txt',
      ]) {
        expect((await local.remove(rel)).outcome).toBe('item_bad');
        expect(await exists(join(localRoot, rel))).toBe(true);
      }
      expect(await local.remove('handover/ready.txt')).toEqual({ outcome: 'ok', removed: true });
      expect(await exists(join(handover, 'ready.txt'))).toBe(false);
      expect(await local.remove('handover/ready.txt')).toEqual({ outcome: 'ok', removed: false });
    });
  });
});

test('10(b) emit joins a stated alias and uses the returned conversation for its items', async () => {
  await withStore(async (store, dir) => {
    const { helpers } = await setup(store, dir);
    await syncLocal(store, dir, helpers, async (ctx) => {
      await ctx.emit({
        conversations: [{ external_id: 'old-chat', title: 'Old address', kind: 'group' }],
        items: [{ ...item('before'), conversation_external_id: 'old-chat' }],
      });
      await ctx.emit({
        conversations: [
          {
            external_id: 'current-chat',
            alias_external_ids: ['old-chat'],
            title: 'Current address',
            kind: 'group',
          },
        ],
        items: [{ ...item('current'), conversation_external_id: 'current-chat' }],
      });
      await ctx.emit({
        conversations: [{ external_id: 'old-chat', title: 'Old address', kind: 'group' }],
        items: [{ ...item('via-alias'), conversation_external_id: 'old-chat' }],
      });
      const byId = new Map((await storedItems(store)).map((row) => [row.external_id, row]));
      const survivor = byId.get('current')?.conversation_id;
      expect(survivor).toBeTruthy();
      expect(byId.get('before')?.conversation_id).toBe(survivor);
      expect(byId.get('via-alias')?.conversation_id).toBe(survivor);
    });
  });
});

test('10(c) emit sets remote original metadata and clears the original on deletion', async () => {
  await withStore(async (store, dir) => {
    const originals: (ItemOriginal | null | undefined)[] = [];
    const recorded = observeStore(store, (method, args, run) => {
      if (method === 'upsertItem') originals.push((args[0] as UpsertItemInput).original);
      return run();
    });
    const { helpers } = await setup(store, dir);
    await syncLocal(recorded, dir, helpers, async (ctx) => {
      const attachmentRef = {
        url: 'https://media.example.test/fixture.txt',
        mime_type: 'text/plain',
        filename: 'fixture.txt',
        size_bytes: 12,
      };
      const remote = { ...attachment('remote', ''), attachment_ref: attachmentRef };
      await ctx.emit({ items: [remote] });
      const pending = await store.nextPendingWork('extract', { limit: 10, now_ms: epoch });
      const { attachment_ref: _old, ...deleted } = remote;
      await ctx.emit({ items: [{ ...deleted, status: 'deleted' }] });
      expect({
        writes: originals,
        stored: pending.map(({ original }) => original),
        remaining: await store.nextPendingWork('extract', { limit: 10, now_ms: epoch }),
      }).toEqual({
        writes: [{ ...attachmentRef, kind: 'remote' }, null],
        stored: [{ ...attachmentRef, kind: 'remote' }],
        remaining: [],
      });
    });
  });
});

test('10(c) emit places a kept local original before moving the cursor', async () => {
  await withStore(async (store, dir) => {
    let saved: UpsertItemResult | undefined;
    let inputOriginal: ItemOriginal | null | undefined;
    let stillHandedOverAtCursor: boolean | undefined;
    let alreadyKeptAtCursor: boolean | undefined;
    const recorded = observeStore(store, async (method, args, run) => {
      if (method === 'upsertItem') {
        inputOriginal = (args[0] as UpsertItemInput).original;
        saved = await (run() as Promise<UpsertItemResult>);
        return saved;
      }
      if (
        method === 'updateAccountHealth' &&
        saved &&
        (args[1] as { cursor_json?: string }).cursor_json
      ) {
        const accountId = String(args[0]);
        stillHandedOverAtCursor = await exists(
          join(accountHelperFolder(dir, accountId), localSpec.handover, 'ready.txt'),
        );
        alreadyKeptAtCursor = await exists(accountOriginalPath(dir, accountId, saved.item_id));
      }
      return run();
    });
    const { helpers, account, handover } = await setup(store, dir);
    await syncLocal(recorded, dir, helpers, async (ctx) => {
      expect(
        (
          await ctx.emit({
            items: [attachment('kept', 'handover/ready.txt')],
            cursor: { page: 'complete' },
          })
        ).accepted,
      ).toBe(1);
      expect(inputOriginal).toEqual({ kind: 'local', mime_type: 'text/plain' });
      expect(saved?.original).toBe('local');
      // Amendment 37: the cursor now follows placement.
      expect(stillHandedOverAtCursor).toBe(false);
      expect(alreadyKeptAtCursor).toBe(true);
      expect(await exists(join(handover, 'ready.txt'))).toBe(false);
      expect(await readFile(accountOriginalPath(dir, account.id, saved!.item_id), 'utf8')).toBe(
        'made-up attachment',
      );
      // The hand-over record can be replayed after its media has already moved.
      await ctx.emit({ items: [attachment('kept', 'handover/ready.txt')] });
      expect(await readFile(accountOriginalPath(dir, account.id, saved!.item_id), 'utf8')).toBe(
        'made-up attachment',
      );
    });
  });
});

test('10(c) emit leaves media for a refused item and a Secret item in the hand-over', async () => {
  const marker = 'planted screen fixture';
  await withStore(
    async (store, dir) => {
      const writes: UpsertItemInput[] = [];
      const results: UpsertItemResult[] = [];
      const recorded = observeStore(store, async (method, args, run) => {
        if (method !== 'upsertItem') return run();
        writes.push(args[0] as UpsertItemInput);
        const result = await (run() as Promise<UpsertItemResult>);
        results.push(result);
        return result;
      });
      const { helpers, account, handover } = await setup(store, dir);
      await syncLocal(recorded, dir, helpers, async (ctx) => {
        await writeFile(join(handover, 'refused.txt'), 'made-up refused media');
        const refused = await ctx.emit({
          items: [
            {
              ...attachment('refused', 'handover/refused.txt'),
              parent_external_id: 'missing-parent',
            },
          ],
        });
        expect(refused.accepted).toBe(0);
        await ctx.emit({
          items: [{ ...attachment('screened', 'handover/ready.txt'), body_text: marker }],
        });
        expect(results.map(({ secret_detected, original }) => [secret_detected, original])).toEqual(
          [[true, null]],
        );
        expect(await exists(accountOriginalPath(dir, account.id, results[0]!.item_id))).toBe(false);
        expect(await readFile(join(handover, 'ready.txt'), 'utf8')).toBe('made-up attachment');
        expect(await readFile(join(handover, 'refused.txt'), 'utf8')).toBe('made-up refused media');
        expect(
          await exists(
            accountOriginalPath(dir, account.id, hashExternalItemId(account.id, 'refused')),
          ),
        ).toBe(false);
        expect(writes.find(({ external_id }) => external_id === 'screened')?.original?.kind).toBe(
          'local',
        );
      });
    },
    (body) => body === marker,
  );
});
