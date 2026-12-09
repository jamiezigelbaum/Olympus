import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { beforeAll, afterAll, expect, makeTempDir, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector, WHATSAPP_DESCRIPTOR } from '../src/index.ts';
import { buildBridgeFixture, makeLocalHandler } from './bridge-transport-fixture.ts';

let workspace: Awaited<ReturnType<typeof makeTempDir>>;
let bridge: string;
beforeAll(async () => {
  workspace = await makeTempDir('l7-name-restart-binary-');
  bridge = await buildBridgeFixture(workspace.dir);
  // Audit rule 14: the time is the work itself, compiling the Go bridge fixture.
}, 120_000);
afterAll(async () => {
  await workspace?.cleanup();
});

for (const road of ['first-message-lookup', 'history', 'joined-groups', 'group-info']) {
  test(`sync drains the new title after capture restarts following a ${road} crash`, async () => {
    await withTempDir('l7-name-restart-', async (dir) => {
      const helper = join(dir, 'helper');
      execFileSync(bridge, ['-test.run=^TestSixthNameRestartFixture$'], {
        env: {
          OLYMPUS_WHATSAPP_STATE_DIR: helper,
          L7_SIXTH_NAME_RESTART: road,
        },
      });
      const { ctx, emittedBatches } = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helper),
      });
      const result = await createWhatsAppConnector().sync(ctx);
      expect(result.outcome).toBe('ok');
      const conversations = emittedBatches.flatMap((batch) => batch.conversations ?? []);
      expect(conversations.map(({ external_id, title }) => [external_id, title]).sort()).toEqual([
        ['120363000000000001@g.us', 'Workshop'],
        ['120363000000000002@g.us', 'Studio'],
      ]);
    });
  });
}
