import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConnectorContext, NormalizedBatch } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector } from '../src/index.ts';
import { chatPhone, fixtureText, handoverContext } from './handover-fixture.ts';

const group = '120363000000000001@g.us';
const secondGroup = '120363000000000002@g.us';
const message = {
  record_version: 2,
  id: 'group-message',
  chat_jid: group,
  sender_jid: chatPhone,
  timestamp: '2026-12-08T10:00:00Z',
  text: fixtureText,
};

async function helperFolder(dir: string) {
  const helper = join(dir, 'helper');
  await mkdir(join(helper, 'spool'), { recursive: true });
  return helper;
}

async function emitBatches(ctx: ConnectorContext) {
  const batches: NormalizedBatch[] = [];
  const result = await createWhatsAppConnector().sync({
    ...ctx,
    async emit(batch) {
      batches.push(structuredClone(batch));
      return { accepted: batch.items.length };
    },
  });
  return { batches, result };
}

test('the same hand-over files emit identical bytes after clock, cursor and helper files change', async () => {
  await withTempDir('l7-record-only-', async (dir) => {
    const helper = await helperFolder(dir);
    const media = 'spool/media/audio/fixture-voice.ogg';
    const records = ['spool/000000000001.jsonl', 'spool/000000000002.jsonl'] as const;
    await mkdir(join(helper, 'spool', 'media', 'audio'), { recursive: true });
    await writeFile(join(helper, media), 'unchanged voice bytes');
    await writeFile(join(helper, records[0]), JSON.stringify(message) + '\n');
    await writeFile(
      join(helper, records[1]),
      JSON.stringify({
        ...message,
        id: 'group-voice',
        chat_jid: secondGroup,
        text: '',
        media_type: 'audio',
        media_path: media,
        media_mime: 'audio/ogg',
      }) + '\n',
    );
    const nameFile = join(helper, 'group-names.json');
    await writeFile(
      nameFile,
      JSON.stringify({ version: 1, groups: { [group]: 'Old disk title' } }),
    );
    await writeFile(join(helper, 'native-service-readiness.json'), '{"ready":false}');
    await writeFile(join(helper, 'capture-status.json'), '{"connected":false}');
    const getInputBytes = () =>
      Promise.all([...records, media].map((rel) => readFile(join(helper, rel), 'utf8')));
    const originalInputs = await getInputBytes();
    async function replay(now: string, title: string) {
      const cursor = { group_names: { [secondGroup]: title }, unrelated: title };
      const reads: string[] = [];
      const { ctx } = handoverContext(helper);
      const local = ctx.local!;
      const { batches, result } = await emitBatches({
        ...ctx,
        nowMs: () => Date.parse(now),
        getCursor: async () => cursor,
        local: {
          ...local,
          async read(rel) {
            reads.push(rel);
            return local.read(rel);
          },
          async remove(rel) {
            // Keep the first record for replay too, as if its removal never persisted.
            return rel === records[0]
              ? { outcome: 'ok', removed: false }
              : { outcome: 'transient', message: 'Fixture interrupted after the second emit' };
          },
        },
      });
      expect(result.outcome).toBe('transient');
      expect(batches).toHaveLength(2);
      expect(batches.flatMap((batch) => batch.items.map((item) => item.external_id))).toEqual([
        message.id,
        'group-voice',
      ]);
      return { bytes: batches.map((batch) => JSON.stringify(batch)), reads, batches };
    }

    const first = await replay('2026-12-08T11:00:00Z', 'Old cursor title');
    await writeFile(
      nameFile,
      JSON.stringify({ version: 1, groups: { [group]: 'New disk title' } }),
    );
    await writeFile(join(helper, 'capture-status.json'), '{"connected":true}');
    await unlink(join(helper, 'native-service-readiness.json'));
    await writeFile(join(helper, 'pairing-status.json'), '{"status":"linked"}');
    expect(await getInputBytes()).toEqual(originalInputs);
    const second = await replay('2026-12-09T12:00:00Z', 'New cursor title');

    expect(second.bytes).toEqual(first.bytes);
    for (const attempt of [first, second]) {
      expect(attempt.reads.filter((rel) => ![...records, media].includes(rel))).toEqual([]);
      for (const batch of attempt.batches) expect(batch.cursor?.['group_names']).toBeUndefined();
    }
  });
});

test('a group has no title before a name and a later name-only record renames it', async () => {
  await withTempDir('l7-record-names-', async (dir) => {
    const helper = await helperFolder(dir);
    async function take(record: Record<string, unknown>, sequence: number) {
      const filename = String(sequence).padStart(12, '0') + '.jsonl';
      await writeFile(join(helper, 'spool', filename), JSON.stringify(record) + '\n');
      const { batches, result } = await emitBatches(handoverContext(helper).ctx);
      expect(result.outcome).toBe('ok');
      const conversation = batches
        .flatMap((batch) => batch.conversations ?? [])
        .find((entry) => entry.external_id === group);
      expect(conversation).toBeDefined();
      return conversation!;
    }

    const unnamed = await take(message, 1);
    const nameRecord = {
      record_version: 2,
      chat_jid: group,
      timestamp: message.timestamp,
    };
    const learned = await take({ ...nameRecord, id: 'group-name-1', chat_name: 'Studio' }, 2);
    const renamed = await take({ ...nameRecord, id: 'group-name-2', chat_name: 'Workshop' }, 3);
    expect(learned.title).toBe('Studio');
    expect(renamed.title).toBe('Workshop');
    expect(unnamed.title ?? '').toBe('');
  });
});
