import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../testkit.ts';
import { createConnectorContext } from '../../src/connectors/context.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import { checkLocalRelPath, type ConnectorLocal, type SourceLocalSpec } from '../../src/index.ts';
import type { Store } from '../../src/contracts/store.ts';
import {
  addAccount,
  descriptor,
  item,
  part,
  queueDeps,
  scriptedConnector,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';
import { token } from './push-fixture.ts';

const localSpec: SourceLocalSpec = { helper: 'fixture-helper' };
const localDescriptor = { ...descriptor, local: localSpec };

async function setup(store: Store, dir: string) {
  const account = await addAccount(store);
  const localRoot = join(dir, 'fixture-account');
  const outside = join(dir, 'outside');
  await mkdir(localRoot);
  await mkdir(outside);
  await writeFile(join(localRoot, 'inside.txt'), 'made-up inside data');
  const outsideFile = join(outside, 'outside.txt');
  await writeFile(outsideFile, 'made-up outside data');
  await symlink(outside, join(localRoot, 'link'), 'dir');
  const helper = join(dir, 'fixture-helper.ts');
  await writeFile(helper, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n');
  const deps = queueDeps(store, [
    scriptedConnector(
      async () => ({
        outcome: 'ok',
        items_emitted: 0,
      }),
      localDescriptor,
    ),
  ]);

  // The trusted engine supplies the account folder and helper table to the context factory.
  const ctx = await createConnectorContext({
    store,
    account,
    descriptor: localDescriptor,
    credentialStore: deps.credentialStore,
    limits: deps.limits,
    signal: new AbortController().signal,
    localRoot,
    helpers: {
      [localSpec.helper]: {
        program: process.execPath,
        actions: {
          inspect: { args: [helper, 'fixed-argument'], wait: true },
        },
      },
    },
  });
  const local: ConnectorLocal | undefined = ctx.local;
  if (!local) {
    throw new Error('Configured helper did not get a local context');
  }
  return { ctx, local, outsideFile, account, deps };
}

test('local read and list refuse traversal, absolute paths and symlink targets', async () => {
  await withStore(async (store, dir) => {
    const { local, outsideFile } = await setup(store, dir);
    expect(checkLocalRelPath('', true)).toBeNull();
    expect(checkLocalRelPath('inside.txt', false)).toBeNull();
    for (const bad of ['../outside/outside.txt', outsideFile]) {
      expect(checkLocalRelPath(bad, false)).not.toBeNull();
      expect((await local.read(bad)).outcome).toBe('item_bad');
      expect(checkLocalRelPath(bad, true)).not.toBeNull();
      expect((await local.list(bad)).outcome).toBe('item_bad');
    }
    expect(checkLocalRelPath('link/outside.txt', false)).toBeNull();
    expect((await local.read('link/outside.txt')).outcome).toBe('item_bad');
    expect((await local.list('link')).outcome).toBe('item_bad');

    const listing = await local.list('');
    if (listing.outcome !== 'ok') {
      throw new Error('Expected to list the account folder');
    }
    expect(listing.entries.map(({ name, kind }) => [name, kind])).toEqual([
      ['inside.txt', 'file'],
      ['link', 'other'],
    ]);
    const result = await local.read('inside.txt');
    if (result.outcome !== 'ok') {
      throw new Error('Expected to read a regular account file');
    }
    expect(new TextDecoder().decode(result.bytes)).toBe('made-up inside data');
  });
});

test('local run accepts a named table action using only its engine-supplied arguments', async () => {
  await withStore(async (store, dir) => {
    const { local } = await setup(store, dir);
    expect(await local.run('inspect')).toEqual({
      outcome: 'ok',
      exit_code: 0,
      output: JSON.stringify(['fixed-argument']),
    });
    expect((await local.run('inspect connector-argument')).outcome).toBe('item_bad');
    expect((await local.run('unlisted')).outcome).toBe('item_bad');
  });
});

function attachment(externalId: string, localPath: string) {
  return {
    ...item(externalId),
    media_kind: 'document' as const,
    attachment_ref: { local_path: localPath, mime_type: 'text/plain' },
  };
}

test('connector emit refuses the whole batch when an attachment resolves outside the account', async () => {
  await withStore(async (store, dir) => {
    const { ctx, outsideFile } = await setup(store, dir);
    for (const path of [outsideFile, 'link/outside.txt']) {
      const bad = attachment('outside-attachment', path);
      const result = await ctx.emit({ items: [item('valid-first'), bad] }).then(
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
    const accepted = await ctx.emit({ items: [attachment('inside-attachment', 'inside.txt')] });
    expect(accepted.accepted).toBe(1);
  });
});

test('the /v1/ingest handler refuses even an in-folder local attachment path', async () => {
  await withStore(async (store, dir) => {
    const { account, deps } = await setup(store, dir);
    const handler = createIngestHandler(deps);
    const bad = attachment('pushed-attachment', 'inside.txt');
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
