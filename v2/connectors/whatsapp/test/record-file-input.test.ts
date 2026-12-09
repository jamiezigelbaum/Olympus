import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConnectorContext, NormalizedBatch } from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE } from '../../../proving-ground/archive/world.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { WHATSAPP_DESCRIPTOR, createWhatsAppConnector } from '../src/index.ts';
import { fileSession, makeLocalHandler } from './bridge-transport-fixture.ts';

const peer = PEOPLE.find((person) => person.waJid && person.waLid)!;
const chatLid = peer.waLid!;
const chatPhone = peer.waJid!;

test('sync replays only the record bytes and an outgoing LID gives exactly one identity', async () => {
  await withTempDir('l7-record-file-input-', async (dir) => {
    const helper = join(dir, 'helper');
    const spool = join(helper, 'spool');
    await mkdir(spool, { recursive: true });
    const files = ['00000000000000000001.jsonl', '00000000000000000002.jsonl'];
    for (const [index, file] of files.entries()) {
      await writeFile(
        join(spool, file),
        JSON.stringify({
          record_version: 2,
          id: `sent-${index}`,
          chat_jid: '120363000000000001@g.us',
          sender_jid: chatLid,
          from_me: true,
          timestamp: '2026-12-08T10:00:00Z',
          text: 'Made-up outgoing message',
        }) + '\n',
      );
    }

    const recordPaths = files.map((name) => `spool/${name}`);
    const inputs = await Promise.all(recordPaths.map((rel) => readFile(join(helper, rel))));
    const unrelated = [
      ['group-names.json', '{"version":1,"groups":{"120363000000000001@g.us":"Old title"}}'],
      ['capture-status.json', '{"connected":false}'],
      ['native-service-readiness.json', '{"ready":false}'],
      ['spool/.unrelated', 'caller bytes'],
    ] as const;
    const violations: string[] = [];

    async function replay(
      now: number,
      cursor: Record<string, unknown>,
      keys: Record<string, string>,
    ) {
      const session = await fileSession(dir, keys);
      const sessionStore: NonNullable<ConnectorContext['sessionStore']> = {
        async get(key) {
          violations.push(`sessionStore.get(${key})`);
          return session.get(key);
        },
        async keys() {
          violations.push('sessionStore.keys()');
          return session.keys();
        },
        async set(key) {
          throw new Error(`sync touched sessionStore.set(${key})`);
        },
        async delete(key) {
          throw new Error(`sync touched sessionStore.delete(${key})`);
        },
      };
      const { ctx } = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helper),
      });
      const local = ctx.local!;
      const batches: NormalizedBatch[] = [];
      const result = await createWhatsAppConnector().sync({
        ...ctx,
        sessionStore,
        nowMs() {
          violations.push('nowMs()');
          return now;
        },
        async getCursor() {
          violations.push('getCursor()');
          return cursor;
        },
        local: {
          ...local,
          async list(rel) {
            if (rel !== 'spool') violations.push(`local.list(${rel})`);
            return local.list(rel);
          },
          async read(rel) {
            if (!recordPaths.includes(rel)) violations.push(`local.read(${rel})`);
            return local.read(rel);
          },
          async remove(rel) {
            // Simulate each remove being lost on a crash so the exact files can replay.
            if (!recordPaths.includes(rel)) violations.push(`local.remove(${rel})`);
            return { outcome: 'ok', removed: false };
          },
        },
        async emit(batch) {
          batches.push(structuredClone(batch));
          return { accepted: batch.items.length };
        },
      });
      expect(result.outcome).toBe('ok');
      const items = batches.flatMap((batch) => batch.items);
      expect(items.map((item) => item.external_id)).toEqual(['sent-0', 'sent-1']);
      return {
        bytes: batches.map((batch) => JSON.stringify(batch)),
        senders: items.map((item) => ({
          fromMe: item.sender?.is_from_me,
          identities: item.sender?.identities.map(({ kind, value_norm }) => [kind, value_norm]),
        })),
      };
    }

    for (const [rel, bytes] of unrelated) await writeFile(join(helper, rel), bytes);
    const first = await replay(
      1,
      { group_names: { old: 'Old cursor' } },
      {
        external_account_id: chatPhone,
        self_lid: chatLid,
        account_name: 'Old account name',
      },
    );
    for (const [rel] of unrelated) {
      await writeFile(join(helper, rel), 'rewritten caller bytes');
      await unlink(join(helper, rel));
    }
    await writeFile(join(helper, 'pairing-status.json'), '{"status":"linked"}');
    const second = await replay(
      2,
      { group_names: { added: 'New cursor' } },
      {
        external_account_id: '15550009998@s.whatsapp.net',
        added_key: 'new caller value',
      },
    );
    expect(await Promise.all(recordPaths.map((rel) => readFile(join(helper, rel))))).toEqual(
      inputs,
    );
    const sender = { fromMe: true, identities: [['whatsapp_lid', chatLid]] };
    expect({
      violations,
      identicalBatches:
        first.bytes.every((bytes, index) => bytes === second.bytes[index]) &&
        first.bytes.length === second.bytes.length,
      senders: [...first.senders, ...second.senders],
    }).toEqual({
      violations: [],
      identicalBatches: true,
      senders: [sender, sender, sender, sender],
    });
  });
});
