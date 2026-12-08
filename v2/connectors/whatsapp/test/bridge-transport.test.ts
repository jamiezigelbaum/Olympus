import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, stat } from 'node:fs/promises';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { generateArchive } from '../../../proving-ground/archive/generate.ts';
import { PEOPLE } from '../../../proving-ground/archive/world.ts';
import { afterAll, expect, makeTempDir, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector } from '../src/index.ts';
import {
  buildBridgeFixture,
  fetchThroughContext,
  fileSession,
  runBridgeFixture,
} from './bridge-transport-fixture.ts';

// Compile outside Bun's per-test timeout so a cold Go cache can populate.
const workspace = await makeTempDir('l7-bridge-tool-');
const bridge = await buildBridgeFixture(workspace.dir).catch(async (error: unknown) => {
  await workspace.cleanup();
  throw error;
});
afterAll(workspace.cleanup);

test('Live transport reads the Go bridge spool through the connector context', async () => {
  await withTempDir('l7-live-', async (dir) => {
    const archive = join(dir, 'archive');
    generateArchive({ seed: 1, outDir: archive, scale: 'small' });
    const stream = join(archive, 'connectors', 'whatsapp-stream.jsonl');
    const first = JSON.parse((await readFile(stream, 'utf8')).split('\n')[0]!) as {
      id: string;
      text: string;
    };
    runBridgeFixture(bridge, dir, 'spool', stream);

    const connector = createWhatsAppConnector({ stateDirUrl: pathToFileURL(dir).href });
    const handle = createScriptedConnectorContext('whatsapp', {
      partId: 'messages',
      httpHandler: fetchThroughContext,
    });
    const result = await connector.sync(handle.ctx);

    // Keep the transport error from the connector in the assertion output.
    expect({ outcome: result.outcome, message: result.message }).toEqual({
      outcome: 'ok',
      message: undefined,
    });
    const items = handle.emittedBatches.flatMap((batch) => batch.items);
    expect(items.map((item) => [item.external_id, item.body_text])).toEqual([
      [first.id, first.text],
    ]);
  });
});

test('Pairing begin presents the PNG from the --pair-only QR receipt', async () => {
  await withTempDir('l7-pair-qr-', async (dir) => {
    const stdout = runBridgeFixture(bridge, dir, 'qr');
    expect(stdout).toContain(JSON.stringify({ event: 'qr', qr_png_path: join(dir, 'qr.png') }));
    const connector = createWhatsAppConnector({ stateDirUrl: pathToFileURL(dir).href });
    const { ctx } = createScriptedConnectorContext('whatsapp', {
      httpHandler: fetchThroughContext,
    });

    const begin = await connector.session!.begin({ ...ctx, sessionStore: await fileSession(dir) });

    expect(begin.kind).toBe('qr');
  });
});

test('Pairing complete accepts the --pair-only linked status and ready receipt', async () => {
  await withTempDir('l7-pair-ready-', async (dir) => {
    const stdout = runBridgeFixture(bridge, dir, 'linked');
    expect(stdout).toContain(
      JSON.stringify({
        capture_started: false,
        event: 'ready',
        proof: { authenticated: true, device_persisted: true },
        status: 'ready',
      }),
    );
    const connector = createWhatsAppConnector({ stateDirUrl: pathToFileURL(dir).href });
    const { ctx } = createScriptedConnectorContext('whatsapp', {
      httpHandler: fetchThroughContext,
    });

    const completed = await connector.session!.complete(
      { ...ctx, sessionStore: await fileSession(dir) },
      {},
    );

    expect(completed.status).toBe('ok');
  });
});

test('Unlink rejects an unrecognised response and keeps all session keys', async () => {
  await withTempDir('l7-unlink-unknown-', async (dir) => {
    const initial = { paired: 'true', external_account_id: PEOPLE[0]!.waJid! };
    const sessionStore = await fileSession(dir, initial);
    const connector = createWhatsAppConnector({ stateDirUrl: pathToFileURL(dir).href });
    const { ctx } = createScriptedConnectorContext('whatsapp', {
      httpHandler: () => ({
        outcome: 'ok',
        status: 200,
        headers: {},
        bodyText: '{"unexpected":true}',
      }),
    });

    const error = await connector.session!.revoke({ ...ctx, sessionStore }).catch((err) => err);
    const remaining = await Promise.all(Object.keys(initial).map((key) => sessionStore.get(key)));

    expect({ rejected: error instanceof Error, remaining }).toEqual({
      rejected: true,
      remaining: Object.values(initial),
    });
  });
});

test('Unlink reaches the bridge lock instead of deleting the session database', async () => {
  await withTempDir('l7-unlink-lock-', async (dir) => {
    const root = pathToFileURL(dir).href;
    const connector = createWhatsAppConnector({ stateDirUrl: root });
    const sessionStore = await fileSession(dir, { paired: 'true' });
    let bridgeReceipt: string | undefined;
    const { ctx } = createScriptedConnectorContext('whatsapp', {
      httpHandler(req) {
        if (req.method === 'GET') return fetchThroughContext(req);
        if (req.method === 'DELETE' && req.url === `${root}/session.db`) {
          return { outcome: 'item_bad', status: 405, message: 'raw database deletion refused' };
        }
        bridgeReceipt = runBridgeFixture(bridge, dir, 'unlink-locked');
        return { outcome: 'transient', status: null, message: 'session_busy' };
      },
    });

    const error = await connector.session!.revoke({ ...ctx, sessionStore }).catch((err) => err);

    expect(bridgeReceipt ?? 'Bridge unlink was never invoked').toContain('session_busy');
    expect(error instanceof Error).toBe(true);
    expect((await stat(join(dir, 'session.db'))).isFile()).toBe(true);
    expect(await sessionStore.get('paired')).toBe('true');
  });
});
