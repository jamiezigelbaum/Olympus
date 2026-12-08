import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { generateArchive } from '../../../proving-ground/archive/generate.ts';
import { PEOPLE } from '../../../proving-ground/archive/world.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector } from '../src/index.ts';
import { fetchThroughContext } from './bridge-transport-fixture.ts';

const person = PEOPLE[2]!;
const lid = person.waLid!;
const phone = person.waJid!;

for (const [first, second, order] of [
  [lid, phone, 'LID then phone'],
  [phone, lid, 'phone then LID'],
] as const) {
  test(`One DM has one id after a late mapping (${order})`, async () => {
    await withTempDir('l7-dm-identity-', async (dir) => {
      const archive = join(dir, 'archive');
      generateArchive({ seed: 1, outDir: archive, scale: 'small' });
      const stream = await readFile(join(archive, 'connectors', 'whatsapp-stream.jsonl'), 'utf8');
      const message = JSON.parse(stream.split('\n')[0]!) as Record<string, unknown>;
      const spool = join(dir, 'spool');
      await mkdir(spool);
      const spoolFile = join(spool, '2026-12-08.jsonl');
      const root = pathToFileURL(dir).href;
      const connector = createWhatsAppConnector({ stateDirUrl: root });
      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        async httpHandler(req) {
          // The identity case is independent of the live transport regression.
          if (req.method === 'GET' && req.url === `${root}/spool/`) {
            return {
              outcome: 'ok',
              status: 200,
              headers: {},
              bodyText: JSON.stringify(await readdir(spool)),
            };
          }
          return fetchThroughContext(req);
        },
      });

      const pages = [
        {
          id: 'dm-late-first',
          chat_jid: first,
          sender_jid: first,
          chat_name: 'First profile name',
          sender_contact_name: 'First profile name',
        },
        {
          id: 'dm-late-second',
          chat_jid: second,
          sender_jid: second,
          chat_name: 'Second profile name',
          sender_contact_name: 'Second profile name',
        },
        {
          id: 'dm-late-mapping',
          chat_jid: lid,
          chat_alt_jid: phone,
          sender_jid: lid,
          sender_alt_jid: phone,
        },
      ];
      for (const page of pages) {
        await appendFile(spoolFile, `${JSON.stringify({ ...message, ...page })}\n`);
        expect((await connector.sync(handle.ctx)).outcome).toBe('ok');
      }

      // Re-emitting a prior item is one way to update its conversation after mapping.
      const currentItems = new Map(
        handle.emittedBatches.flatMap((batch) =>
          batch.items.map((item) => [item.external_id, item] as const),
        ),
      );
      const conversationIds = pages.map(
        (page) => currentItems.get(page.id)?.conversation_external_id,
      );
      expect(conversationIds.every(Boolean)).toBe(true);
      expect(conversationIds).toEqual(pages.map(() => conversationIds[0]));
    });
  });
}
