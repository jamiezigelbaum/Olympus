import assert from 'node:assert/strict';
import { join } from 'node:path';
import { V1_WA_SOURCE } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1NamedFile,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { SeededRng } from '../../../proving-ground/archive/util.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import { fixtureAudio, writeReaderArchive } from './archive-with-audio.ts';
import {
  BODY,
  TIMESTAMP,
  doorDeps,
  ledgerRow,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  yieldedItem,
} from './reader-door-fixtures.ts';
import {
  v1WhatsAppCaptureScope,
  whatsappScopeCases,
  whatsappScopeKey,
} from './v1-settings-oracle.ts';

test('(a) the unmodified archive yields OCR only for the item with the OCR artifact', () =>
  withTempDir('l8-archive-ocr-', async (dir) => {
    const paths = makePaths(dir);
    await writeReaderArchive(
      dir,
      {
        v1Root: paths.root,
        rng: new SeededRng(42),
        scale: 'small',
        canaries: [],
      },
      fixtureAudio,
    );
    const facts = new Map(
      [...readFixture(paths, { v1Sources: ['local.files'] }).batches()].flatMap(({ settlements }) =>
        settlements.map((row) => [row.external_id, row] as const),
      ),
    );
    const rejected = facts.get('lf-unreadable-bin');
    assert.ok(rejected);
    assert.equal(Boolean(Reflect.get(rejected, 'ocr')), false);
    const scan = facts.get('lf-scan-pdf');
    assert.ok(scan);
    assert.equal(Reflect.get(scan, 'ocr'), true);
  }));

const parent = {
  id: 'synthetic-parent',
  provider: 'whatsapp',
  account: 'synthetic-wa-account',
  conversation: 'workshop@g.us',
};
const child = { ...parent, id: parent.id + '#part:1' };
const mime = 'text/plain';

function plantAttachment(dir: string, kept = false) {
  const paths = makePaths(dir);
  const original = join(paths.root, 'whatsapp-live', 'media', 'synthetic-original.txt');
  if (kept) writeV1NamedFile(original, BODY);
  const parentRows = storeRows(parent, 'Synthetic parent message.');
  const childRows = storeRows(child, BODY, 2, undefined, mime);
  const stem = storeStem(paths.root, undefined, V1_WA_SOURCE);
  writeV1Store(stem + '.sqlite', {
    sync_runs: [...parentRows.sync_runs, ...childRows.sync_runs],
    items: [
      ...parentRows.items.map((row) => ({ ...row, family: 'chat' })),
      ...childRows.items.map((row) => ({
        ...row,
        parent_local_item_id: parentRows.items[0]!.local_item_id,
        ...(kept
          ? {
              // v1-archive: src/workers/whatsapp/child-media.ts:18-23,58-62.
              deferred_locator: 'whatsapp-media-file:v1:' + original,
              bytes_available: 1,
              size_bytes: Buffer.byteLength(BODY),
            }
          : {}),
      })),
    ],
    chunks: [...parentRows.chunks, ...childRows.chunks],
  });
  writeV1Ledger(stem + '.tier-ledger.sqlite', {
    tier_items: [ledgerRow(parent), ledgerRow(child)],
  });
  return { paths, original };
}

test('(b) a child yields its parent external ID from the parent local item ID', () =>
  withTempDir('l8-parent-', (dir) => {
    const { paths } = plantAttachment(dir);
    const snapshot = readFixture(paths);
    assert.equal(yieldedItem(snapshot, parent.id, parent.account).item.external_id, parent.id);
    assert.equal(yieldedItem(snapshot, child.id, child.account).item.parent_external_id, parent.id);
  }));

test('(c) kept media yields its v1 original path, MIME type and byte count', () =>
  withTempDir('l8-kept-original-', (dir) => {
    const { paths, original } = plantAttachment(dir, true);
    const { settlement } = yieldedItem(readFixture(paths), child.id, child.account);
    assert.deepEqual(
      ['original_path', 'mime_type', 'size_bytes'].map((field) => Reflect.get(settlement, field)),
      [original, mime, Buffer.byteLength(BODY)],
    );
  }));

test('(e) chosen WhatsApp capture grants yield the v1 scope in account config_json', () =>
  withTempDir('l8-whatsapp-scope-', (dir) => {
    const failures: { raw: string; expected: string; actual: unknown }[] = [];
    for (const [index, raw] of whatsappScopeCases.entries()) {
      const expected = v1WhatsAppCaptureScope(raw);
      if (expected === undefined) continue;
      const { paths } = plantAttachment(join(dir, String(index)));
      const ownerConfigDir = join(paths.root, 'olympus-config');
      // v1-archive: messaging-capture-grant-file.ts:24-37 and
      // messaging-capture.ts:69-90. This is a grant containing only made-up values.
      writeV1NamedFile(
        join(ownerConfigDir, 'messaging-capture.whatsapp.json'),
        JSON.stringify({
          version: 1,
          source: 'whatsapp',
          handle: 'synthetic-handle',
          producer: { source: 'whatsapp', env: { [whatsappScopeKey]: raw }, secretEnvironment: [] },
          grantedAt: TIMESTAMP,
        }),
      );
      const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir });
      const { envelope } = yieldedItem(reader.readDataRoot(paths.root), parent.id, parent.account);
      const config = Reflect.get(envelope, 'config_json');
      const actual = typeof config === 'string' ? JSON.parse(config).capture_scope : undefined;
      if (actual !== expected) failures.push({ raw, expected, actual });
    }
    assert.deepEqual(failures, []);
  }));
