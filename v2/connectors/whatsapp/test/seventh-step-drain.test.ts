import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { afterAll, expect, makeTempDir, test } from '../../../testkit.ts';
import { createWhatsAppConnector, WHATSAPP_DESCRIPTOR } from '../src/index.ts';
import { makeLocalHandler } from './bridge-transport-fixture.ts';

interface Fixture {
  name: string;
  kind: string;
  mode: string;
  cut: string;
  swallowed: boolean;
  missed?: string;
  restart?: string;
}

const workspace = await makeTempDir('l7-seventh-drain-');
const bridgeDir = fileURLToPath(new URL('../../../../tools/whatsapp-bridge/', import.meta.url));
let fixtures: Fixture[];
try {
  execFileSync(
    'go',
    ['test', '-count=1', '-parallel', '8', '-run', '^TestL7SeventhConnectorFixtures$', '.'],
    {
      cwd: bridgeDir,
      env: { ...process.env, L7_SEVENTH_CONNECTOR_ROOT: workspace.dir },
      timeout: 360_000,
    },
  );
  fixtures = JSON.parse(await readFile(join(workspace.dir, 'cases.json'), 'utf8')) as Fixture[];
} catch (error) {
  await workspace.cleanup();
  throw error;
}
afterAll(() => workspace.cleanup());

async function drain(helper: string, oneFile = false) {
  const local = makeLocalHandler(helper);
  const items: { id: string; text: string | null | undefined; audio: string | undefined }[] = [];
  const { ctx } = createScriptedConnectorContext('whatsapp', {
    partId: 'messages',
    local: WHATSAPP_DESCRIPTOR.local!,
    localHandler: {
      ...local,
      async list(rel) {
        const listing = await local.list!(rel);
        if (!oneFile || rel !== 'spool' || listing.outcome !== 'ok') return listing;
        const first = listing.entries.find((entry) => entry.name.endsWith('.jsonl'));
        return { ...listing, entries: first ? [first] : [] };
      },
    },
  });
  const result = await createWhatsAppConnector().sync({
    ...ctx,
    async emit(batch) {
      for (const item of batch.items) {
        const path = item.attachment_ref?.local_path;
        let audio: string | undefined;
        if (path) {
          audio = await readFile(join(helper, path), 'utf8').catch((error: unknown) => {
            throw new Error(`Emit of ${item.external_id} lost its media at ${path}`, {
              cause: error,
            });
          });
        }
        items.push({ id: item.external_id, text: item.body_text, audio });
      }
      return ctx.emit(batch);
    },
  });
  expect(result.outcome === 'ok' ? 'ok' : result.message).toBe('ok');
  return items;
}

function runBridge(helper: string, mode: string, scenario: string) {
  execFileSync(join(workspace.dir, 'bridge'), ['-test.run=^TestL7FaultMainChild$'], {
    env: {
      ...process.env,
      OLYMPUS_WHATSAPP_STATE_DIR: helper,
      OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS: '15551230001@s.whatsapp.net',
      L7_FAULT_FIXTURE: `seventh-${scenario}`,
      L7_FAULT_MODE: mode,
    },
    timeout: 15_000,
  });
}

const historyIDs = ['seventh-history-1', 'seventh-history-2', 'seventh-history-3'];
const voice = 'made-up seventh-step voice';

for (const fixture of fixtures) {
  const helper = join(workspace.dir, fixture.name, 'helper');
  const label = `${fixture.kind} / ${fixture.mode} / ${fixture.cut}`;
  if (fixture.missed !== undefined) {
    test(`(a) reached the fault boundary / ${label}`, () => {
      expect(fixture.missed).toBeUndefined();
    });
    continue;
  }
  if (fixture.restart !== undefined) {
    test(`(a) restarts after the fault / ${label}`, () => {
      expect(fixture.restart).toBeUndefined();
    });
  }
  if (fixture.cut.startsWith('enospc ')) {
    test(`(a) reports failed call / ${label}`, () => {
      expect(fixture.swallowed).toBe(false);
    });
  }
  switch (fixture.kind) {
    case 'history-remote':
    case 'history-inline':
    case 'pressure-history':
      test(`(${fixture.kind === 'pressure-history' ? 'g' : 'b'}) drains every history message / ${label}`, async () => {
        const items = await drain(helper);
        for (const id of historyIDs) {
          expect(items.filter((item) => item.id === id).map((item) => item.text)).toContain(
            `hello ${id}`,
          );
        }
      });
      break;
    case 'history-inline-repeat':
    case 'history-remote-repeat':
      test(`(b) a whole second delivery emits the same items / ${label}`, async () => {
        const first = await drain(helper, true);
        const second = await drain(helper, true);
        // The writer may split a chunk across files. Compare all remaining
        // emissions by ID as well as payload when the chunk spans files.
        const items = [...first, ...second, ...(await drain(helper))];
        for (const id of historyIDs) {
          expect(items.filter((item) => item.id === id).map((item) => item.text)).toEqual([
            `hello ${id}`,
            `hello ${id}`,
          ]);
        }
      });
      break;
    case 'waiting':
    case 'pressure-waiting':
    case 'revision':
      test(`(${fixture.kind === 'pressure-waiting' ? 'g' : 'c'}) drains deferred media / ${label}`, async () => {
        const items = await drain(helper);
        const media = items
          .filter((item) => item.id === 'seventh-waiting')
          .map((item) => item.audio);
        expect(media).toContain(voice);
        if (fixture.kind === 'revision') expect(media).toContain('made-up replacement voice');
      });
      break;
    case 'hundred':
      test('(e) the next publish sorts after 100 when record file 1 was consumed before unlink', async () => {
        expect((await drain(helper, true)).map((item) => item.id)).toEqual(['seventh-001']);
        runBridge(helper, 'unlink', 'idle');
        runBridge(helper, 'pair-only', 'idle');
        runBridge(helper, 'capture-approved', 'next');
        const items = await drain(helper);
        const expected = Array.from(
          { length: 99 },
          (_, index) => `seventh-${String(index + 2).padStart(3, '0')}`,
        );
        expect(items.map((item) => item.id)).toEqual([...expected, 'seventh-next']);
      });
      break;
    case 'redelivery':
      test('(f) each record file still owns its attachment when emitted', async () => {
        for (const delivery of [1, 2]) {
          const items = await drain(helper, true);
          expect(items.map((item) => [delivery, item.id, item.audio])).toEqual([
            [delivery, 'seventh-redelivery', voice],
          ]);
        }
      });
      break;
  }
}
