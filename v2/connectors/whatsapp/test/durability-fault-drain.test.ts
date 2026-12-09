import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { afterAll, expect, makeTempDir, test } from '../../../testkit.ts';
import { createWhatsAppConnector, WHATSAPP_DESCRIPTOR } from '../src/index.ts';
import { makeLocalHandler } from './bridge-transport-fixture.ts';

const bridgeDir = fileURLToPath(new URL('../../../../tools/whatsapp-bridge/', import.meta.url));

// Compiling the bridge overlays belongs to fixture setup. Bun's per-test
// timeout applies to sync and the assertions below.
const workspace = await makeTempDir('l7-fault-drain-');
const scenarios = ['name-order', 'unlink-counter', 'publish-kill'] as const;
try {
  execFileSync('go', ['test', '-run', '^TestL7ConnectorFaultFixture$', '.'], {
    cwd: bridgeDir,
    env: { ...process.env, L7_CONNECTOR_FAULT_STATE: workspace.dir },
    timeout: 120_000,
  });
} catch (error) {
  await workspace.cleanup();
  throw error;
}
afterAll(() => workspace.cleanup());

async function drainAfterBridge(scenario: (typeof scenarios)[number]) {
  const helper = join(workspace.dir, scenario);
  const { ctx, emittedBatches } = createScriptedConnectorContext('whatsapp', {
    partId: 'messages',
    local: WHATSAPP_DESCRIPTOR.local!,
    localHandler: makeLocalHandler(helper),
  });
  const media = new Map<string, string>();
  const result = await createWhatsAppConnector().sync({
    ...ctx,
    async emit(batch) {
      for (const item of batch.items) {
        const path = item.attachment_ref?.local_path;
        if (path) media.set(item.external_id, await readFile(join(helper, path), 'utf8'));
      }
      return ctx.emit(batch);
    },
  });
  expect(result.outcome === 'ok' ? 'ok' : result.message).toBe('ok');
  expect((await readdir(join(helper, 'spool'))).filter((name) => name.endsWith('.jsonl'))).toEqual(
    [],
  );
  return { emittedBatches, media };
}

test('sync takes the newer title without replaying the older startup snapshot after it', async () => {
  const { emittedBatches } = await drainAfterBridge('name-order');
  const titles = emittedBatches
    .flatMap((batch) => batch.conversations ?? [])
    .filter((conversation) => conversation.external_id === '120363000000000001@g.us')
    .map((conversation) => conversation.title);
  expect(titles).toContain('Workshop');
  expect(titles.slice(titles.indexOf('Workshop') + 1)).not.toContain('Old Workshop');
});

test('sync takes queued files in creation order across unlink and a clean restart', async () => {
  const { emittedBatches } = await drainAfterBridge('unlink-counter');
  const ids = emittedBatches.flatMap((batch) => batch.items.map((item) => item.external_id));
  const ordered = ['primer', 'voice-1', 'voice-2', 'l7-after-restart'];
  expect(ids.filter((id) => ordered.includes(id))).toEqual(ordered);
});

test('sync takes the settled batch and recovered history and media after a kill at the record move', async () => {
  const { emittedBatches, media } = await drainAfterBridge('publish-kill');
  const items = emittedBatches.flatMap((batch) => batch.items);
  const ids = items.map((item) => item.external_id);
  expect(ids.filter((id) => !id.startsWith('l7-'))).toEqual(['primer', 'voice-1', 'voice-2']);
  expect(ids).toContain('l7-kept-history');
  expect(ids).toContain('l7-old-waiting');
  expect(ids.indexOf('l7-after-restart') > ids.indexOf('voice-2')).toBe(true);
  expect(media.get('voice-1')).toBe('made-up sixth-step voice bytes voice-1');
  expect(media.get('voice-2')).toBe('made-up sixth-step voice bytes voice-2');
  expect(media.get('l7-old-waiting')).toBe('made-up waiting audio');
});
