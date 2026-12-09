import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector } from '../src/index.ts';
import { fileSession } from './bridge-transport-fixture.ts';
import {
  fixtureId,
  fixtureMedia,
  fixtureText,
  handover,
  handoverContext,
  plantedTexts,
  seedBridgeSession,
  writeBridgeHandover,
} from './handover-fixture.ts';

test('Sync empties the hand-over and removes media after emit and before the record', async () => {
  await withTempDir('l7-handover-drain-', async (dir) => {
    const helper = await writeBridgeHandover(dir, { media: true });
    const removed: string[] = [];
    let committed = false;
    const { ctx } = handoverContext(helper, async (rel) => {
      expect(committed).toBe(true);
      removed.push(rel);
    });
    const result = await createWhatsAppConnector().sync({
      ...ctx,
      async emit(batch) {
        if (batch.items.some((item) => item.external_id === fixtureId)) {
          expect((await stat(join(helper, fixtureMedia))).isFile()).toBe(true);
          committed = true;
        }
        return ctx.emit(batch);
      },
    });

    expect(result.outcome).toBe('ok');
    expect(committed).toBe(true);
    expect(
      (await readdir(join(helper, handover))).filter(
        (n) => !n.startsWith('.') && n.endsWith('.jsonl'),
      ),
    ).toEqual([]);
    expect(await readdir(join(helper, handover, 'media', 'audio'))).toEqual([]);
    expect(removed).toHaveLength(2);
    expect(removed[0]).toBe(fixtureMedia);
  });
});

test('Sync writes the planted texts to items and leaves them out of every committed cursor', async () => {
  await withTempDir('l7-handover-cursor-', async (dir) => {
    const helper = await writeBridgeHandover(dir);
    const { ctx, committedCursors, emittedBatches } = handoverContext(helper);

    const result = await createWhatsAppConnector().sync(ctx);

    expect(result.outcome).toBe('ok');
    expect(emittedBatches.flatMap((batch) => batch.items).map((item) => item.body_text)).toEqual([
      fixtureText,
    ]);
    const cursors = JSON.stringify([...committedCursors, await ctx.getCursor()]);
    for (const marker of plantedTexts) expect(cursors).not.toContain(marker);
  });
});

test('Revoke runs unlink and leaves no session database in the helper folder', async () => {
  await withTempDir('l7-handover-unlink-', async (dir) => {
    const helper = await writeBridgeHandover(dir);
    seedBridgeSession(helper);
    expect(await readdir(helper)).toContain('session.db');
    const { ctx } = handoverContext(helper);
    const sessionStore = await fileSession(dir, { paired: 'true' });

    await createWhatsAppConnector().session!.revoke({ ...ctx, sessionStore });

    expect(await readdir(helper)).not.toContain('session.db');
    expect(await sessionStore.keys()).toEqual([]);
  });
});
