import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { inflateSync } from 'node:zlib';
import type { NormalizedBatch } from '@olympus/memory-core';
import { describe, expect, makeTempDir, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector } from '../src/index.ts';
import { buildBridgeFixture } from './bridge-transport-fixture.ts';
import { handoverContext } from './handover-fixture.ts';

const SCOPE = '15551230001@s.whatsapp.net';

const binWorkspace = await makeTempDir('l7-marker-bridge-');
const bridgeBin = await buildBridgeFixture(binWorkspace.dir).catch(async (error: unknown) => {
  await binWorkspace.cleanup();
  throw error;
});
process.once('exit', () => {
  rmSync(binWorkspace.dir, { recursive: true, force: true });
});

function runBridgeDoor(
  stateDir: string,
  mode: 'seed' | 'pair-only' | 'capture',
  killPoint: string,
  extraEnv: Record<string, string> = {},
) {
  return spawnSync(bridgeBin, ['-test.run=^TestDoorKillSubprocessFixture$'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      OLYMPUS_WHATSAPP_STATE_DIR: stateDir,
      OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS: SCOPE,
      L7_DOOR_MODE: mode,
      L7_DOOR_KILL_POINT: killPoint,
      ...extraEnv,
    },
  });
}

async function listFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  await walk(root);
  return out;
}

async function drainAccount(
  accountDir: string,
  helperDir: string,
  options: { failFirstRemove?: boolean } = {},
) {
  const cursorPath = join(accountDir, 'cursor.json');
  await writeFile(cursorPath, '{}');
  let removeCalls = 0;
  const takenTexts: string[] = [];
  const takenIds = new Set<string>();
  const takenMediaBytes: Buffer[] = [];
  const emittedBatches: NormalizedBatch[] = [];

  async function runSyncOnce() {
    const { ctx } = handoverContext(helperDir, async () => {
      removeCalls += 1;
      if (options.failFirstRemove && removeCalls === 1) {
        throw new Error('injected connector remove failure');
      }
    });
    return await createWhatsAppConnector().sync({
      ...ctx,
      async getCursor() {
        return JSON.parse(await readFile(cursorPath, 'utf8'));
      },
      async emit(batch) {
        emittedBatches.push(structuredClone(batch));
        if (batch.cursor !== undefined) {
          await writeFile(cursorPath, JSON.stringify(batch.cursor));
        }
        for (const item of batch.items) {
          takenIds.add(item.external_id);
          if (item.body_text) takenTexts.push(item.body_text);
          const lp = item.attachment_ref?.local_path;
          if (lp) {
            const full = join(helperDir, lp);
            if ((await stat(full).catch(() => null))?.isFile()) {
              takenMediaBytes.push(await readFile(full));
            }
          }
        }
        return { accepted: batch.items.length };
      },
    });
  }

  if (options.failFirstRemove) {
    let failed = false;
    try {
      await runSyncOnce();
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  }
  const result = await runSyncOnce();
  expect(result.outcome).toBe('ok');
  return { takenTexts, takenIds, takenMediaBytes, emittedBatches };
}

async function assertNoMarkersOrTempsUnderAccount(
  accountDir: string,
  markers: readonly string[],
): Promise<void> {
  const files = await listFilesRecursive(accountDir);
  for (const file of files) {
    const name = file.slice(file.lastIndexOf('/') + 1);
    expect(name.startsWith('.batch-')).toBe(false);
    expect(name.startsWith('.olympus-media-')).toBe(false);
    expect(name.startsWith('.pairing-status-')).toBe(false);
    expect(name.includes('.tmp')).toBe(false);
    const content = await readFile(file);
    for (const marker of markers) {
      if (content.includes(Buffer.from(marker, 'utf8'))) {
        throw new Error(`Marker ${marker} leaked in account file ${file}`);
      }
    }
  }
}

describe('L7 marker class test through the program across every disk write kill point', () => {
  const captureKillCases: ReadonlyArray<{
    readonly name: string;
    readonly killPoint: string;
    readonly extraKillEnv?: Record<string, string>;
    readonly restartNoEvents?: boolean;
    readonly expectedTakenIds: readonly string[];
  }> = [
    {
      name: 'status (capture-status.json)',
      killPoint: 'capture_status',
      expectedTakenIds: ['live-text-1', 'live-audio-1'],
    },
    {
      name: 'chat names (group-names.json)',
      killPoint: 'group_names',
      expectedTakenIds: ['live-text-1', 'live-audio-1'],
    },
    {
      name: 'waiting list (media-waiting.json)',
      killPoint: 'media_waiting',
      extraKillEnv: { L7_DOOR_LOW_DISK: '1' },
      expectedTakenIds: ['live-text-1', 'live-audio-1'],
    },
    {
      name: 'readiness (native-service-readiness.json)',
      killPoint: 'readiness',
      expectedTakenIds: ['live-text-1', 'live-audio-1'],
    },
    {
      name: 'the counter (spool-seq) recovers synced whole batch',
      killPoint: 'spool_seq',
      restartNoEvents: true,
      expectedTakenIds: ['live-text-1'],
    },
    {
      name: 'batch temp before sync preserves prior whole batch and drops torn record',
      killPoint: 'batch_temp_before_sync',
      extraKillEnv: { L7_DOOR_KILL_ON_CALL: '2' },
      restartNoEvents: true,
      expectedTakenIds: ['whole-committed'],
    },
    {
      name: 'batch temp after sync recovers whole batch without loss',
      killPoint: 'batch_temp_after_sync',
      restartNoEvents: true,
      expectedTakenIds: ['live-text-1'],
    },
    {
      name: 'media temp file is swept on restart and leaves no marker',
      killPoint: 'media_temp',
      expectedTakenIds: ['live-text-1', 'live-audio-1'],
    },
  ];

  for (const tc of captureKillCases) {
    test(`SIGKILL at ${tc.name} -> restart -> connector drain leaves zero markers on disk`, async () => {
      await withTempDir('l7-marker-cap-', async (accountDir) => {
        const helperDir = join(accountDir, 'helper');
        await mkdir(helperDir);
        const textMarker = `MKR_TXT_${tc.killPoint.toUpperCase()}_9f1a`;
        const mediaMarker = `MKR_MED_${tc.killPoint.toUpperCase()}_7c3e`;

        const seed = runBridgeDoor(helperDir, 'seed', 'none');
        expect(seed.status).toBe(0);

        const killed = runBridgeDoor(helperDir, 'capture', tc.killPoint, {
          L7_DOOR_TEXT_MARKER: textMarker,
          L7_DOOR_MEDIA_MARKER: mediaMarker,
          ...(tc.extraKillEnv ?? {}),
        });
        expect(killed.signal).toBe('SIGKILL');

        const restart = runBridgeDoor(helperDir, 'capture', 'none', {
          L7_DOOR_TEXT_MARKER: textMarker,
          L7_DOOR_MEDIA_MARKER: mediaMarker,
          ...(tc.restartNoEvents ? { L7_DOOR_NO_EVENTS: '1' } : {}),
        });
        expect(restart.status).toBe(0);

        const drained = await drainAccount(accountDir, helperDir);
        for (const id of tc.expectedTakenIds) {
          expect(drained.takenIds.has(id)).toBe(true);
        }
        expect(drained.takenTexts.some((t) => t.includes(textMarker))).toBe(true);
        if (!tc.restartNoEvents) {
          expect(
            drained.takenMediaBytes.some((buf) => buf.includes(Buffer.from(mediaMarker, 'utf8'))),
          ).toBe(true);
        }
        await assertNoMarkersOrTempsUnderAccount(accountDir, [textMarker, mediaMarker]);
      });
    });
  }

  for (const pairKillPoint of ['pairing_qr', 'history_staging', 'pairing_status'] as const) {
    test(`SIGKILL at ${pairKillPoint} during pair-only -> complete pair -> capture -> connector drain leaves zero markers`, async () => {
      await withTempDir('l7-marker-pair-', async (accountDir) => {
        const helperDir = join(accountDir, 'helper');
        await mkdir(helperDir);
        const textMarker = `MKR_TXT_${pairKillPoint.toUpperCase()}_4b8d`;
        const mediaMarker = `MKR_MED_${pairKillPoint.toUpperCase()}_2a6f`;

        const killed = runBridgeDoor(helperDir, 'pair-only', pairKillPoint);
        expect(killed.signal).toBe('SIGKILL');

        const paired = runBridgeDoor(helperDir, 'pair-only', 'none');
        expect(paired.status).toBe(0);

        const capture = runBridgeDoor(helperDir, 'capture', 'none', {
          L7_DOOR_TEXT_MARKER: textMarker,
          L7_DOOR_MEDIA_MARKER: mediaMarker,
        });
        expect(capture.status).toBe(0);

        const drained = await drainAccount(accountDir, helperDir);
        expect(drained.takenIds.has('hist-msg-1')).toBe(true);
        expect(drained.takenIds.has('live-text-1')).toBe(true);
        expect(drained.takenIds.has('live-audio-1')).toBe(true);
        expect(drained.takenTexts.some((t) => t.includes(`HIST_${textMarker}`))).toBe(true);
        expect(drained.takenTexts.some((t) => t.includes(`LIVE_${textMarker}`))).toBe(true);
        expect(
          drained.takenMediaBytes.some((buf) => buf.includes(Buffer.from(mediaMarker, 'utf8'))),
        ).toBe(true);
        await assertNoMarkersOrTempsUnderAccount(accountDir, [textMarker, mediaMarker]);
      });
    });
  }

  test('Connector remove failure after emit -> retry drains hand-over and leaves zero markers on disk', async () => {
    await withTempDir('l7-marker-conn-', async (accountDir) => {
      const helperDir = join(accountDir, 'helper');
      await mkdir(helperDir);
      const textMarker = 'MKR_TXT_CONNECTOR_REMOVE_8e2c';
      const mediaMarker = 'MKR_MED_CONNECTOR_REMOVE_5d1b';

      expect(runBridgeDoor(helperDir, 'seed', 'none').status).toBe(0);
      expect(
        runBridgeDoor(helperDir, 'capture', 'none', {
          L7_DOOR_TEXT_MARKER: textMarker,
          L7_DOOR_MEDIA_MARKER: mediaMarker,
        }).status,
      ).toBe(0);

      const drained = await drainAccount(accountDir, helperDir, { failFirstRemove: true });
      expect(drained.takenIds.has('live-text-1')).toBe(true);
      expect(drained.takenIds.has('live-audio-1')).toBe(true);
      expect(drained.takenTexts.some((t) => t.includes(textMarker))).toBe(true);
      expect(
        drained.takenMediaBytes.some((buf) => buf.includes(Buffer.from(mediaMarker, 'utf8'))),
      ).toBe(true);
      await assertNoMarkersOrTempsUnderAccount(accountDir, [textMarker, mediaMarker]);
    });
  });
});

test('an inline history notification keeps its compressed message marker inside the hand-over', async () => {
  await withTempDir('l7-marker-inline-', async (accountDir) => {
    const helperDir = join(accountDir, 'helper');
    const marker = 'MKR_TXT_INLINE_NOTIFICATION_d1e7';
    await mkdir(helperDir);
    expect(runBridgeDoor(helperDir, 'seed', 'none').status).toBe(0);
    const kept = spawnSync(bridgeBin, ['-test.run=^TestL7SeventhInlineMarkerFixture$'], {
      env: {
        ...process.env,
        OLYMPUS_WHATSAPP_STATE_DIR: helperDir,
        OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS: SCOPE,
        L7_NOTIFICATION_MARKER: marker,
      },
    });
    expect(kept.status).toBe(0);

    const copies: string[] = [];
    for (const path of await listFilesRecursive(helperDir)) {
      const raw = await readFile(path);
      let found = raw.includes(Buffer.from(marker));
      // The provider wraps the HistorySync message in a zlib stream within
      // the notification protobuf. Also check plain files and future storage.
      for (
        let offset = raw.indexOf(0x78);
        !found && offset >= 0;
        offset = raw.indexOf(0x78, offset + 1)
      ) {
        try {
          found = inflateSync(raw.subarray(offset)).includes(Buffer.from(marker));
        } catch {
          // A byte with value 0x78 need not start a compressed stream.
        }
      }
      if (found) copies.push(relative(helperDir, path));
    }
    expect(copies.length).toBeGreaterThan(0);
    expect(copies.filter((path) => !path.startsWith('spool/'))).toEqual([]);
  });
});
