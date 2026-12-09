import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE } from '../../../proving-ground/archive/world.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { WHATSAPP_DESCRIPTOR, createWhatsAppConnector } from '../src/index.ts';
import { makeLocalHandler } from './bridge-transport-fixture.ts';

const person = PEOPLE[2]!;
const lid = person.waLid!;
const phone = person.waJid!;

for (const [primary, alt, order] of [
  [lid, phone, 'LID primary with phone alt'],
  [phone, lid, 'phone primary with LID alt'],
] as const) {
  test(`DM record carrying both provider addresses emits one conversation with one alias (${order})`, async () => {
    await withTempDir('l7-dm-alias-', async (dir) => {
      const spool = join(dir, 'spool');
      await mkdir(spool);
      const record = {
        record_version: 2,
        id: 'dm-alias-1',
        chat_jid: primary,
        chat_alt_jid: alt,
        chat_alt_source: 'message',
        chat_name: person.name,
        sender_jid: primary,
        sender_alt_jid: alt,
        sender_alt_source: 'message',
        sender_contact_name: person.name,
        from_me: false,
        timestamp: '2026-12-08T10:00:00Z',
        text: 'Hello across both addresses',
      };
      await writeFile(join(spool, '00000000000000000001.jsonl'), `${JSON.stringify(record)}\n`);

      const connector = createWhatsAppConnector();
      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(dir),
      });

      const result = await connector.sync(handle.ctx);
      expect(result.outcome).toBe('ok');

      const conversations = handle.emittedBatches.flatMap((batch) => batch.conversations ?? []);
      expect(conversations).toHaveLength(1);
      const [conv] = conversations;
      expect(conv!.external_id).toBe(phone);
      expect(conv!.alias_external_ids).toEqual([lid]);

      const items = handle.emittedBatches.flatMap((batch) => batch.items);
      expect(items).toHaveLength(1);
      expect(items[0]!.conversation_external_id).toBe(phone);
      expect(items[0]!.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
        `phone:${person.phone}`,
      );
      expect(items[0]!.sender?.identities.map((i) => `${i.kind}:${i.value_norm}`)).toContain(
        `whatsapp_lid:${lid}`,
      );

      // No LID directory or DM map stored in the cursor.
      const cursor = await handle.ctx.getCursor();
      expect(cursor['lid_map']).toBeUndefined();
      expect(cursor['dm_conv_ids']).toBeUndefined();
      expect(cursor['spool_file']).toBeUndefined();
      expect(cursor['spool_line']).toBeUndefined();
    });
  });
}
