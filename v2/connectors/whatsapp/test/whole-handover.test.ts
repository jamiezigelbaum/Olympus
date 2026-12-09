import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE } from '../../../proving-ground/archive/world.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector, WHATSAPP_DESCRIPTOR } from '../src/index.ts';
import { makeLocalHandler } from './bridge-transport-fixture.ts';

const chat = PEOPLE.find((person) => person.waJid)!.waJid!;
const marker = 'made-up private record text';
const outsideMedia = 'spool/decoy.ogg';
const fileName = (index: number) => String(index + 1).padStart(20, '0') + '.jsonl';

function record(id: string, extra: Record<string, unknown> = {}) {
  return (
    JSON.stringify({
      record_version: 2,
      id,
      chat_jid: chat,
      sender_jid: chat,
      timestamp: '2026-12-09T10:00:00Z',
      text: marker,
      ...extra,
    }) + '\n'
  );
}

const conversationId = (index: number) => `12036300000000000${index + 1}@g.us`;

function audio(id: string, path: string, conversation = chat) {
  return record(id, {
    chat_jid: conversation,
    media_type: 'audio',
    media_path: path,
    media_mime: 'audio/ogg',
    download_status: 'ok',
  });
}

const defects = [
  ['a line that is not a record', () => marker + '\n'],
  ['an unknown kind', () => record('unknown', { record_kind: 'unknown-fixture-kind' })],
  ['no line', () => ''],
  ['a media path outside the media place', () => audio('decoy', outsideMedia)],
  ['a media path naming a later record file', () => audio('record-target', 'spool/' + fileName(4))],
] as const;

async function contents(path: string) {
  try {
    return (await readFile(path)).toString('base64');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

for (const [defect, badLine] of defects) {
  for (const firstBad of [0, 1, 2]) {
    test(`sync leaves a whole file with ${defect} at position ${firstBad + 1} and stops there`, async () => {
      await withTempDir('l7-whole-handover-', async (dir) => {
        const helper = join(dir, 'helper');
        await mkdir(join(helper, 'spool', 'media'), { recursive: true });

        const files = Array.from({ length: 5 }, (_, i) => fileName(i));
        const planted = new Map<string, string>([
          [outsideMedia, 'made-up outside-media decoy'],
          ['spool/.ignored.jsonl', 'made-up hidden file'],
          ['spool/media/nested.jsonl', 'made-up nested file'],
          ['outside.ogg', 'made-up outside-spool decoy'],
        ]);
        const removed: string[] = [];
        const expectedIDs: string[] = [];
        for (const [i, file] of files.entries()) {
          const rel = 'spool/' + file;
          const media = `spool/media/voice-${i}.ogg`;
          const conversation = conversationId(i);
          const validPrefix = record(`prefix-${i}`, { chat_jid: conversation });
          if (i === firstBad) {
            planted.set(rel, defect === 'no line' ? badLine() : validPrefix + badLine());
          } else {
            planted.set(rel, validPrefix + audio(`voice-${i}`, media, conversation));
            planted.set(media, `made-up voice bytes ${i}`);
            if (i < firstBad) {
              expectedIDs.push(`prefix-${i}`, `voice-${i}`);
              removed.push(rel, media);
            }
          }
        }
        // Another malformed file later in the sequence must also wait.
        planted.set('spool/' + fileName(3), record('late-prefix') + marker + '\n');

        for (const [rel, bytes] of [...planted].reverse()) {
          await writeFile(join(helper, rel), bytes);
        }
        const { ctx, emittedBatches } = createScriptedConnectorContext('whatsapp', {
          partId: 'messages',
          local: WHATSAPP_DESCRIPTOR.local!,
          localHandler: makeLocalHandler(helper),
        });

        const result = await createWhatsAppConnector().sync(ctx);
        const observed = {
          outcome: result.outcome,
          count: result.items_emitted,
          namesBadFile: result.message?.includes(files[firstBad]!) ?? false,
          exposesBadContents: [
            marker,
            'unknown-fixture-kind',
            'record-target',
            outsideMedia,
            fileName(4),
            `prefix-${firstBad}`,
            conversationId(firstBad),
          ].some((value) => result.message?.includes(value)),
          conversations: [
            ...new Set(
              emittedBatches.flatMap((batch) =>
                (batch.conversations ?? []).map(({ external_id }) => external_id),
              ),
            ),
          ],
          ids: emittedBatches.flatMap((batch) => batch.items.map((item) => item.external_id)),
          files: await Promise.all([...planted.keys()].map((rel) => contents(join(helper, rel)))),
        };
        expect(observed).toEqual({
          outcome: 'item_bad',
          count: expectedIDs.length,
          namesBadFile: true,
          exposesBadContents: false,
          conversations: Array.from({ length: firstBad }, (_, i) => conversationId(i)),
          ids: expectedIDs,
          files: [...planted].map(([rel, bytes]) =>
            removed.includes(rel) ? null : Buffer.from(bytes).toString('base64'),
          ),
        });
      });
    });
  }
}

test('sync keeps the audit decoy 00000000000000999999.jsonl byte for byte', async () => {
  await withTempDir('l7-audit-decoy-', async (dir) => {
    const helper = join(dir, 'helper');
    const spool = join(helper, 'spool');
    await mkdir(spool, { recursive: true });
    const name = '00000000000000999999.jsonl';
    const payload = 'caller decoy payload';
    await writeFile(join(spool, name), payload);
    const { ctx, emittedBatches } = createScriptedConnectorContext('whatsapp', {
      partId: 'messages',
      local: WHATSAPP_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(helper),
    });

    const result = await createWhatsAppConnector().sync(ctx);
    expect({
      contents: await contents(join(spool, name)),
      outcome: result.outcome,
      namesDecoy: result.message?.includes(name) ?? false,
      exposesPayload: result.message?.includes(payload) ?? false,
      batches: emittedBatches,
    }).toEqual({
      contents: Buffer.from(payload).toString('base64'),
      outcome: 'item_bad',
      namesDecoy: true,
      exposesPayload: false,
      batches: [],
    });
  });
});
