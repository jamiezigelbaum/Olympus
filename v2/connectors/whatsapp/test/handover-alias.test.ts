import { expect, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector } from '../src/index.ts';
import { chatLid, chatPhone, handoverContext, writeBridgeHandover } from './handover-fixture.ts';

test('One record with two provider addresses emits one conversation with one alias', async () => {
  await withTempDir('l7-handover-alias-', async (dir) => {
    const helper = await writeBridgeHandover(dir, { alias: true });
    const { ctx, emittedBatches } = handoverContext(helper);

    const result = await createWhatsAppConnector().sync(ctx);

    expect(result.outcome).toBe('ok');
    const conversations = emittedBatches.flatMap((batch) => batch.conversations ?? []);
    expect(conversations).toHaveLength(1);
    const [conversation] = conversations;
    expect(conversation!.alias_external_ids).toHaveLength(1);
    expect([conversation!.external_id, ...conversation!.alias_external_ids!].sort()).toEqual(
      [chatLid, chatPhone].sort(),
    );
    expect(
      emittedBatches.flatMap((batch) => batch.items).map((item) => item.conversation_external_id),
    ).toEqual([conversation!.external_id]);
  });
});
