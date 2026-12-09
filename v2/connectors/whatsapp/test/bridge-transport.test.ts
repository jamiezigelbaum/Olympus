import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { generateArchive } from '../../../proving-ground/archive/generate.ts';
import { PEOPLE } from '../../../proving-ground/archive/world.ts';
import { afterAll, expect, makeTempDir, test, withTempDir } from '../../../testkit.ts';
import { WHATSAPP_DESCRIPTOR, createWhatsAppConnector } from '../src/index.ts';
import {
  buildBridgeFixture,
  fileSession,
  makeLocalHandler,
  runBridgeFixture,
} from './bridge-transport-fixture.ts';

// Compile and generate the LH archive outside Bun's per-test timeout so a cold Go cache or TTS can finish.
const workspace = await makeTempDir('l7-bridge-tool-');
const bridge = await buildBridgeFixture(workspace.dir).catch(async (error: unknown) => {
  await workspace.cleanup();
  throw error;
});
const archiveDir = join(workspace.dir, 'archive');
generateArchive({ seed: 1, outDir: archiveDir, scale: 'small', speechProgram: '/usr/bin/say' });
afterAll(workspace.cleanup);

test('Local handle reads the Go bridge spool under an explicit chat scope and empties the hand-over', async () => {
  await withTempDir('l7-live-', async (dir) => {
    const stream = join(archiveDir, 'connectors', 'whatsapp-stream.jsonl');
    const first = JSON.parse((await readFile(stream, 'utf8')).split('\n')[0]!) as {
      id: string;
      chat_jid: string;
      text: string;
    };
    runBridgeFixture(bridge, dir, 'spool', stream, first.chat_jid);

    const connector = createWhatsAppConnector();
    const handle = createScriptedConnectorContext('whatsapp', {
      partId: 'messages',
      local: WHATSAPP_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(dir),
    });
    const result = await connector.sync(handle.ctx);

    expect({ outcome: result.outcome, message: result.message }).toEqual({
      outcome: 'ok',
      message: undefined,
    });
    expect(handle.httpCalls).toHaveLength(0);
    const items = handle.emittedBatches.flatMap((batch) => batch.items);
    expect(items.map((item) => [item.external_id, item.body_text])).toEqual([
      [first.id, first.text],
    ]);
    expect((await readdir(join(dir, 'spool'))).filter((n) => !n.startsWith('.'))).toEqual([]);
  });
});

test('Pairing begin runs the pair action and presents the PNG from the --pair-only QR receipt', async () => {
  await withTempDir('l7-pair-qr-', async (dir) => {
    let pairOutput = '';
    const connector = createWhatsAppConnector();
    const handle = createScriptedConnectorContext('whatsapp', {
      local: WHATSAPP_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(dir, {
        run(action) {
          if (action !== 'pair') return { outcome: 'item_bad', message: `unexpected ${action}` };
          pairOutput = runBridgeFixture(bridge, dir, 'qr');
          return { outcome: 'ok', exit_code: null, output: '' };
        },
      }),
    });

    const begin = await connector.session!.begin({
      ...handle.ctx,
      sessionStore: await fileSession(dir),
    });

    expect(pairOutput).toContain(JSON.stringify({ event: 'qr', qr_png_path: join(dir, 'qr.png') }));
    expect(handle.localCalls.some((c) => c.kind === 'run' && c.arg === 'pair')).toBe(true);
    expect(begin.kind).toBe('qr');
  });
});

test('Pairing complete accepts the --pair-only linked status and validate reports No chats chosen until capture runs', async () => {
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
    const connector = createWhatsAppConnector();
    const { ctx } = createScriptedConnectorContext('whatsapp', {
      local: WHATSAPP_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(dir),
    });
    const sessionStore = await fileSession(dir);

    const completed = await connector.session!.complete({ ...ctx, sessionStore }, {});
    expect(completed.status).toBe('ok');

    // Linked with no capture_scope -> linked and idle ("No chats chosen"), not an error.
    const idle = await connector.session!.validate({ ...ctx, sessionStore });
    expect(idle.status).toBe('ok');
    expect(idle.message).toBe('No chats chosen');

    // Explicit capture-status.json indicating no chats chosen -> sync is also ok + idle.
    await writeFile(
      join(dir, 'capture-status.json'),
      JSON.stringify({
        kind: 'whatsapp_capture_status',
        updated_at: '2026-12-09T00:00:00Z',
        connected: false,
        chats_chosen: false,
      }),
    );
    const syncIdle = await connector.sync(ctx);
    expect(syncIdle.outcome).toBe('ok');
    expect(syncIdle.items_emitted).toBe(0);
    expect(syncIdle.message).toBe('No chats chosen');
  });
});

test('Unlink rejects an unrecognised response or non-zero exit code and keeps all session keys', async () => {
  await withTempDir('l7-unlink-unknown-', async (dir) => {
    const initial = { paired: 'true', external_account_id: PEOPLE[0]!.waJid! };
    for (const runResult of [
      { outcome: 'ok' as const, exit_code: 0, output: '{"unexpected":true}' },
      { outcome: 'ok' as const, exit_code: 1, output: '{"unlinked":true}' },
    ]) {
      const sessionStore = await fileSession(dir, initial);
      const connector = createWhatsAppConnector();
      const { ctx } = createScriptedConnectorContext('whatsapp', {
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir, { run: () => runResult }),
      });

      const error = await connector.session!.revoke({ ...ctx, sessionStore }).catch((err) => err);
      const remaining = await Promise.all(Object.keys(initial).map((key) => sessionStore.get(key)));

      expect({ rejected: error instanceof Error, remaining }).toEqual({
        rejected: true,
        remaining: Object.values(initial),
      });
    }
  });
});

test('Unlink runs the bridge unlink action under its lock instead of deleting session.db', async () => {
  await withTempDir('l7-unlink-lock-', async (dir) => {
    const connector = createWhatsAppConnector();
    const sessionStore = await fileSession(dir, { paired: 'true' });
    let bridgeReceipt: string | undefined;
    const { ctx } = createScriptedConnectorContext('whatsapp', {
      local: WHATSAPP_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(dir, {
        run(action) {
          if (action !== 'unlink') return { outcome: 'item_bad', message: `unexpected ${action}` };
          bridgeReceipt = runBridgeFixture(bridge, dir, 'unlink-locked');
          return { outcome: 'ok', exit_code: 1, output: 'session_busy' };
        },
      }),
    });

    const error = await connector.session!.revoke({ ...ctx, sessionStore }).catch((err) => err);

    expect(bridgeReceipt ?? 'Bridge unlink was never invoked').toContain('session_busy');
    expect(error instanceof Error).toBe(true);
    expect((await stat(join(dir, 'session.db'))).isFile()).toBe(true);
    expect(await sessionStore.get('paired')).toBe('true');
  });
});
