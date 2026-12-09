import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { afterAll, expect, makeTempDir, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector, WHATSAPP_DESCRIPTOR } from '../src/index.ts';
import { fileSession, makeLocalHandler } from './bridge-transport-fixture.ts';

const exitFixture = await makeTempDir('l7-fix-point-exit-');
try {
  execFileSync('go', ['test', '-run', '^TestL7FixPointExitConnectorFixture$', '.'], {
    cwd: fileURLToPath(new URL('../../../../tools/whatsapp-bridge/', import.meta.url)),
    env: { ...process.env, L7_FIX_POINT_EXIT_ROOT: exitFixture.dir },
    timeout: 120_000,
  });
} catch (error) {
  await exitFixture.cleanup();
  throw error;
}
afterAll(exitFixture.cleanup);

test('sync takes the ready record once after ENOSPC, orderly bridge exit and restart', async () => {
  const { ctx, emittedBatches } = createScriptedConnectorContext('whatsapp', {
    partId: 'messages',
    local: WHATSAPP_DESCRIPTOR.local!,
    localHandler: makeLocalHandler(join(exitFixture.dir, 'helper')),
  });
  const connector = createWhatsAppConnector();
  for (let i = 0; i < 2; i++) {
    expect((await connector.sync(ctx)).outcome).toBe('ok');
  }
  expect(
    emittedBatches.flatMap((batch) =>
      batch.items.map((item) => [item.external_id, item.body_text]),
    ),
  ).toEqual([['eighth-live', 'made-up eighth-step live text']]);
});

for (const receipt of [{ unlinked: true }, { removed_here: true }]) {
  const output = JSON.stringify(receipt);
  test('revoke clears its session after bridge exit 0 with ' + output, async () => {
    await withTempDir('l7-fix-point-unlink-', async (dir) => {
      const sessionStore = await fileSession(dir, { paired: 'true' });
      const { ctx, localCalls } = createScriptedConnectorContext('whatsapp', {
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir, {
          run: () => ({ outcome: 'ok', exit_code: 0, output }),
        }),
      });
      await expect(
        createWhatsAppConnector().session!.revoke({ ...ctx, sessionStore }),
      ).resolves.toBe(undefined);
      expect(localCalls).toEqual([{ kind: 'run', arg: 'unlink' }]);
      expect(await sessionStore.keys()).toEqual([]);
    });
  });
}

test('revoke rejects other replies with one local reason and keeps the session', async () => {
  await withTempDir('l7-fix-point-unlink-rejection-', async (dir) => {
    const results = [
      { outcome: 'ok', exit_code: 0, output: '{"status":"unlinked"}' },
      { outcome: 'ok', exit_code: 0, output: '{"removed_here":false}' },
      { outcome: 'ok', exit_code: 0, output: 'made-up malformed reply' },
      { outcome: 'ok', exit_code: null, output: '{"unlinked":true}' },
      { outcome: 'ok', exit_code: 1, output: '{"removed_here":true}' },
      {
        outcome: 'ok',
        exit_code: 1,
        output: '{"status":"unlinked_locally","message":"made-up phone warning"}',
      },
      { outcome: 'transient', message: 'made-up transport error' },
    ] as const;
    const reasons: string[] = [];
    const sessions: (string | null)[] = [];
    for (const result of results) {
      const sessionStore = await fileSession(dir, { paired: 'true' });
      const { ctx } = createScriptedConnectorContext('whatsapp', {
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir, { run: () => result }),
      });
      const error: unknown = await createWhatsAppConnector()
        .session!.revoke({ ...ctx, sessionStore })
        .catch((err: unknown) => err);
      reasons.push(error instanceof Error ? error.message : '(revoke resolved)');
      sessions.push(await sessionStore.get('paired'));
    }
    expect(reasons).not.toContain('(revoke resolved)');
    expect(reasons).toEqual(results.map(() => reasons[0]));
    expect(reasons[0]).toMatch(/session[ _-]+(?:is[ _-]+)?still[ _-]+here/i);
    expect(sessions).toEqual(results.map(() => 'true'));
  });
});
