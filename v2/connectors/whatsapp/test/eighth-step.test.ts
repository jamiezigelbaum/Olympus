import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConnectorContext, NormalizedItem } from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { afterAll, expect, makeTempDir, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector, WHATSAPP_DESCRIPTOR } from '../src/index.ts';
import { makeLocalHandler } from './bridge-transport-fixture.ts';
import { chatPhone, fixtureId, fixtureMedia, writeBridgeHandover } from './handover-fixture.ts';

function context(helper: string, localHandler = makeLocalHandler(helper)) {
  return createScriptedConnectorContext('whatsapp', {
    partId: 'messages',
    local: WHATSAPP_DESCRIPTOR.local!,
    localHandler,
  }).ctx;
}

const cuts = await makeTempDir('l7-eighth-cuts-');
try {
  execFileSync('go', ['test', '-count=1', '-run', '^TestL7EighthCrashBoundaries$', '.'], {
    cwd: fileURLToPath(new URL('../../../../tools/whatsapp-bridge/', import.meta.url)),
    env: { ...process.env, L7_EIGHTH_CONNECTOR_ROOT: cuts.dir },
    timeout: 240_000,
  });
} catch (error) {
  await cuts.cleanup();
  throw error;
}
afterAll(() => cuts.cleanup());

const cutRoot = join(cuts.dir, 'TestL7EighthCrashBoundaries');
for (const boundary of await readdir(cutRoot)) {
  for (const mode of await readdir(join(cutRoot, boundary))) {
    for (const action of await readdir(join(cutRoot, boundary, mode))) {
      test(`(1) sync recovers bytes after ${boundary} / ${mode} / ${action}`, async () => {
        const items: NormalizedItem[] = [];
        const ctx = context(join(cutRoot, boundary, mode, action));
        const result = await createWhatsAppConnector().sync({
          ...ctx,
          async emit(batch) {
            items.push(...batch.items);
            return ctx.emit(batch);
          },
        });
        expect(result.outcome).toBe('ok');
        const expected = boundary.startsWith('live-')
          ? [['eighth-live', 'made-up eighth-step live text']]
          : [1, 2, 3].map((n) => [`seventh-history-${n}`, `hello seventh-history-${n}`]);
        for (const [id, text] of expected) {
          expect(
            items.filter((item) => item.external_id === id).map((item) => item.body_text),
          ).toContain(text);
        }
      });
    }
  }
}

test('(4) replay after a newer edit preserves the newer text at the same item ID', async () => {
  await withTempDir('l7-eighth-edit-', async (dir) => {
    const helper = join(dir, 'helper');
    const spool = join(helper, 'spool');
    await mkdir(spool, { recursive: true });
    const target = 'eighth-edit-target';
    const currentText = join(dir, target);
    const original = {
      record_version: 2,
      id: target,
      chat_jid: chatPhone,
      sender_jid: chatPhone,
      timestamp: '2026-12-08T10:00:00Z',
      text: 'made-up original',
    };
    const edit = {
      ...original,
      id: 'eighth-edit-event',
      edited_target_id: target,
      timestamp: '2026-12-08T10:01:00Z',
      text: 'made-up newer edit',
    };
    async function deliver(sequence: number, record: typeof original) {
      await writeFile(
        join(spool, `${String(sequence).padStart(20, '0')}.jsonl`),
        `${JSON.stringify(record)}\n`,
      );
      const result = await createWhatsAppConnector().sync({
        ...context(helper),
        async isKnownExternalId(id) {
          return id === target && (await readdir(dir)).includes(target);
        },
        // Observe what an external-ID upsert sees across independent syncs.
        // The real emitted body is persisted to a file after every accepted batch.
        async emit(batch) {
          for (const item of batch.items) {
            expect(item.external_id).toBe(target);
            if (item.body_text != null) await writeFile(currentText, item.body_text);
          }
          return { accepted: batch.items.length };
        },
      });
      expect(result.outcome).toBe('ok');
    }

    await deliver(1, original);
    expect(await readFile(currentText, 'utf8')).toBe(original.text);
    await deliver(2, edit);
    expect(await readFile(currentText, 'utf8')).toBe(edit.text);
    await deliver(3, original);
    expect(await readFile(currentText, 'utf8')).toBe(edit.text);
  });
});

test('(7) a restart finishes a batch after its emitted attachment was removed', async () => {
  await withTempDir('l7-eighth-restart-', async (dir) => {
    const helper = await writeBridgeHandover(dir, { media: true });
    const real = makeLocalHandler(helper);
    const receipt = join(dir, 'accepted-voice');
    let removed = false;
    const interrupted: typeof real = {
      ...real,
      async remove(rel) {
        if (removed && rel.endsWith('.jsonl')) {
          return { outcome: 'transient', message: 'interrupted before record unlink' };
        }
        const result = await real.remove!(rel);
        if (rel === fixtureMedia && result.outcome === 'ok' && result.removed) removed = true;
        return result;
      },
    };
    const emit: ConnectorContext['emit'] = async (batch) => {
      for (const item of batch.items) {
        expect(item.external_id).toBe(fixtureId);
        const path = item.attachment_ref?.local_path;
        if (path) {
          const bytes = await readFile(join(helper, path), 'utf8');
          await writeFile(receipt, bytes);
        }
      }
      return { accepted: batch.items.length };
    };
    const first = await createWhatsAppConnector().sync({ ...context(helper, interrupted), emit });
    expect(first.outcome).toBe('transient');
    expect(removed).toBe(true);
    await expect(readFile(join(helper, fixtureMedia))).rejects.toThrow('ENOENT');
    expect((await readdir(join(helper, 'spool'))).some((name) => name.endsWith('.jsonl'))).toBe(
      true,
    );
    expect(await readFile(receipt, 'utf8')).toBe('fixture voice bytes');

    const result = await createWhatsAppConnector()
      .sync({
        ...context(helper),
        async isKnownExternalId(id) {
          return id === fixtureId && (await readdir(dir)).includes('accepted-voice');
        },
        emit,
      })
      .catch((error: unknown) => ({ outcome: String(error) }));
    expect(result.outcome).toBe('ok');
    expect((await readdir(join(helper, 'spool'))).some((name) => name.endsWith('.jsonl'))).toBe(
      false,
    );
    expect(await readFile(receipt, 'utf8')).toBe('fixture voice bytes');
  });
});
