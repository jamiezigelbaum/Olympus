// Local Files connector unit + L0 conformance tests (zero ambient host access in src/).
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readdir, readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  checkLocalRelPath,
  createConnectorRegistry,
  localRelInside,
  type ConnectorHelperRunResult,
} from '@olympus/memory-core';
import {
  createScriptedConnectorContext,
  runConnectorConformance,
  type ScriptedConnectorLocalHandler,
} from '@olympus/memory-core/conformance/connector';
import { afterAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  LOCAL_FILES_SOURCE_DESCRIPTOR,
  createLocalFilesConnector,
  createLocalFilesHelperTable,
  localFilesConnector,
} from '../src/index.ts';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function jsonl(records: readonly Record<string, unknown>[]): string {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

function makeLocalHandler(
  helperDir: string,
  options: {
    readonly run?: (action: string) => ConnectorHelperRunResult | Promise<ConnectorHelperRunResult>;
  } = {},
): ScriptedConnectorLocalHandler {
  const handover = LOCAL_FILES_SOURCE_DESCRIPTOR.local!.handover;

  async function resolveChecked(rel: string, forList: boolean): Promise<string | null> {
    if (checkLocalRelPath(rel, forList) !== null) return null;
    if (rel === '') return helperDir;
    let current = helperDir;
    for (const seg of rel.split('/')) {
      current = join(current, seg);
      const st = await lstat(current);
      if (st.isSymbolicLink()) return null;
    }
    return current;
  }

  return {
    async list(rel) {
      try {
        const target = await resolveChecked(rel, true);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        const st = await lstat(target);
        if (!st.isDirectory()) return { outcome: 'item_bad', message: `not a directory: ${rel}` };
        const inHandover = rel === handover || localRelInside(rel, handover);
        const names = (await readdir(target))
          .filter((name) => !inHandover || !name.startsWith('.'))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const entries = await Promise.all(
          names.map(async (name) => {
            const est = await lstat(join(target, name));
            const kind = est.isSymbolicLink()
              ? ('other' as const)
              : est.isDirectory()
                ? ('dir' as const)
                : est.isFile()
                  ? ('file' as const)
                  : ('other' as const);
            return {
              name,
              kind,
              size_bytes: kind === 'file' ? est.size : null,
              modified_ms: kind === 'file' ? Math.trunc(est.mtimeMs) : null,
            };
          }),
        );
        return { outcome: 'ok', entries };
      } catch (error) {
        return { outcome: 'item_bad', message: String(error) };
      }
    },
    async read(rel) {
      try {
        const target = await resolveChecked(rel, false);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        const st = await lstat(target);
        if (!st.isFile()) return { outcome: 'item_bad', message: `not a regular file: ${rel}` };
        return {
          outcome: 'ok',
          bytes: new Uint8Array(await readFile(target)),
          modified_ms: Math.trunc(st.mtimeMs),
        };
      } catch (error) {
        return { outcome: 'item_bad', message: String(error) };
      }
    },
    async remove(rel) {
      if (!localRelInside(rel, handover)) {
        return { outcome: 'item_bad', message: `outside handover: ${rel}` };
      }
      try {
        const target = await resolveChecked(rel, false);
        if (!target) return { outcome: 'item_bad', message: `invalid path: ${rel}` };
        const st = await lstat(target);
        if (!st.isFile()) return { outcome: 'item_bad', message: `not a regular file: ${rel}` };
        await unlink(target);
        return { outcome: 'ok', removed: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { outcome: 'ok', removed: false };
        }
        return { outcome: 'item_bad', message: String(error) };
      }
    },
    async run(action) {
      if (options.run) return await options.run(action);
      if (action === 'scan') return { outcome: 'ok', exit_code: 0, output: '{"scanned":5}' };
      return { outcome: 'item_bad', message: `unknown action: ${action}` };
    },
  };
}

const SAMPLE_RECORDS: readonly Record<string, unknown>[] = [
  {
    kind: 'file',
    external_id: 'lf:reflect-daily-1',
    path: '/Reflect/2026/December/2026-12-10.md',
    name: '2026-12-10.md',
    folder_path: '/Reflect/2026/December',
    size_bytes: 74,
    modified_ms: 1765353600000,
    mime_type: 'text/markdown',
    body_text: '# Daily Note\n\nMet with engineering team about local-files spool format.',
  },
  {
    kind: 'file',
    external_id: 'lf:doc-pdf-1',
    path: '/Work/Specs/architecture.pdf',
    name: 'architecture.pdf',
    folder_path: '/Work/Specs',
    size_bytes: 2_048,
    modified_ms: 1765357200000,
    mime_type: 'application/pdf',
    local_path: 'spool/blobs/architecture.pdf',
  },
  {
    kind: 'file',
    external_id: 'lf:img-1',
    path: '/Work/Specs/diagram.png',
    name: 'diagram.png',
    folder_path: '/Work/Specs',
    size_bytes: 512,
    modified_ms: 1765360800000,
    mime_type: 'image/png',
    local_path: 'spool/blobs/diagram.png',
  },
  {
    kind: 'file',
    external_id: 'lf:audio-1',
    path: '/Recordings/memo.m4a',
    name: 'memo.m4a',
    folder_path: '/Recordings',
    size_bytes: 1_024,
    modified_ms: 1765364400000,
    local_path: 'spool/blobs/memo.m4a',
  },
  {
    kind: 'file',
    external_id: 'lf:video-1',
    path: '/Recordings/demo.mp4',
    name: 'demo.mp4',
    folder_path: '/Recordings',
    size_bytes: 4_096,
    modified_ms: 1765368000000,
    mime_type: 'video/mp4',
    local_path: 'spool/blobs/demo.mp4',
  },
];

function makeSeededHelperDir(
  batchRecords: readonly Record<string, unknown>[] = SAMPLE_RECORDS,
  blobs: readonly string[] = [
    'blobs/architecture.pdf',
    'blobs/diagram.png',
    'blobs/memo.m4a',
    'blobs/demo.mp4',
  ],
): string {
  const dir = mkdtempSync(join(tmpdir(), 'olympus-lf-helper-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'spool', 'blobs'), { recursive: true });
  writeFileSync(join(dir, 'spool', '00000000000000000001.jsonl'), jsonl(batchRecords));
  for (const blob of blobs) {
    writeFileSync(join(dir, 'spool', blob), new Uint8Array([1, 2, 3, 4]));
  }
  return dir;
}

const TOMBSTONE_RECORDS: readonly Record<string, unknown>[] = [
  {
    kind: 'deleted',
    external_id: 'lf:reflect-daily-1',
    path: '/Reflect/2026/December/2026-12-10.md',
    name: '2026-12-10.md',
    folder_path: '/Reflect/2026/December',
    size_bytes: 0,
    modified_ms: 1765371600000,
    mime_type: 'text/markdown',
  },
];

// 1. Official L0 Connector Conformance Suite (all 9 checks: descriptor, identify, sync, R42,
//    auth/429/tombstones, A8 limits, A17 local handover + file: refusal, A18 aliases, A21 HTTP).
runConnectorConformance(() => {
  const happyDir = makeSeededHelperDir();
  const tombDir = makeSeededHelperDir(TOMBSTONE_RECORDS, []);
  return {
    connector: createLocalFilesConnector(),
    script: {
      partId: 'files',
      expectedMinItems: 5,
      local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(happyDir),
    },
    tombstoneScript: {
      partId: 'files',
      expectedMinItems: 1,
      local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
      localHandler: makeLocalHandler(tombDir),
    },
    limitsScript: {
      limitName: 'PUSH_BATCH_MAX_ITEMS',
      overrideValue: 2,
      makeScript: () => {
        const freshDir = makeSeededHelperDir();
        return {
          partId: 'files',
          local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
          localHandler: makeLocalHandler(freshDir),
        };
      },
      assertBehaviour: (overridden, baseline) => {
        expect(overridden.result.outcome).toBe('ok');
        expect(baseline.result.outcome).toBe('ok');
        expect(overridden.result.items_emitted).toBe(5);
        expect(baseline.result.items_emitted).toBe(5);
        expect(baseline.handle.emittedBatches).toHaveLength(1);
        expect(overridden.handle.emittedBatches.length).toBeGreaterThan(1);
        expect(overridden.handle.emittedBatches.every((b) => b.items.length <= 2)).toBe(true);
        expect(overridden.handle.emittedBatches.every((b) => (b.folders?.length ?? 0) <= 2)).toBe(
          true,
        );
        expect(overridden.handle.committedCursors).toHaveLength(1);
      },
    },
  };
}, 'Local Files Connector');

// 2. Unit & behavioral coverage for descriptor, helper table, spool drain, folder hierarchy,
//    text vs binary attachment bounds, tombstones, and unconfigured/idle scans.
describe('Local Files connector semantics', () => {
  test('registers cleanly in createConnectorRegistry and builds frozen helper table', () => {
    const registry = createConnectorRegistry([LOCAL_FILES_SOURCE_DESCRIPTOR]);
    expect(registry.find('local-files')?.displayName).toBe('Local Files');
    expect(registry.listSourceIds()).toEqual(['local-files']);
    expect(localFilesConnector.descriptor.auth).toEqual({ kind: 'none' });
    expect(localFilesConnector.descriptor.capabilities).toEqual({
      folders: true,
      conversations: false,
      labels: false,
      senders: false,
      media: true,
      children: false,
    });
    expect(localFilesConnector.descriptor.ruleGroupings).toEqual([
      'source',
      'account',
      'folder',
      'item',
    ]);
    expect(localFilesConnector.descriptor.local).toEqual({
      helper: 'local-files-scanner',
      handover: 'spool',
    });

    const table = createLocalFilesHelperTable('/opt/olympus/bin/');
    expect(table['local-files-scanner']).toEqual({
      program: '/opt/olympus/bin/olympus-local-files-scanner',
      stateDirEnv: 'OLYMPUS_LOCAL_FILES_STATE_DIR',
      actions: {
        scan: {
          args: ['--scan'],
          wait: true,
          envFromConfig: { roots_json: 'OLYMPUS_LOCAL_FILES_ROOTS_JSON' },
        },
      },
    });
  });

  test('runs scan, drains multi-batch spool in byte order, synthesizes parent-first folder chains, updates cursor, and removes consumed files after emit', async () => {
    await withTempDir('olympus-lf-drain-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(join(spoolDir, 'blobs'), { recursive: true });

      // Dot-prefixed in-progress temp file and non-jsonl file must be ignored.
      writeFileSync(join(spoolDir, '.00000000000000000000.jsonl.tmp'), '{"incomplete":true');
      writeFileSync(join(spoolDir, 'README.txt'), 'not a batch');

      writeFileSync(
        join(spoolDir, '00000000000000000002.jsonl'),
        jsonl([
          {
            kind: 'file',
            external_id: 'lf:pdf-second',
            path: '/Work/Specs/architecture.pdf',
            name: 'architecture.pdf',
            folder_path: '/Work/Specs',
            size_bytes: 2_048,
            modified_ms: 1765357200000,
            mime_type: 'application/pdf',
            local_path: 'spool/blobs/architecture.pdf',
          },
        ]),
      );
      writeFileSync(
        join(spoolDir, '00000000000000000001.jsonl'),
        jsonl([
          {
            kind: 'file',
            external_id: 'lf:reflect-1',
            path: '\\Reflect\\2026\\December\\2026-12-10.md',
            name: '2026-12-10.md',
            folder_path: 'Reflect//2026\\December/',
            size_bytes: 55,
            modified_ms: 1765353600000,
            mime_type: 'text/markdown; charset=utf-8',
            body_text: '# Daily Journal\n\nShipped local-files connector.',
          },
          {
            kind: 'file',
            external_id: 'lf:reflect-2',
            path: '/Reflect/2026/December/2026-12-11.md',
            name: '2026-12-11.md',
            size_bytes: 40,
            modified_ms: 1765353700000,
            body_text: '# Next Day\n\nFollow-up notes.',
          },
        ]),
      );
      writeFileSync(join(spoolDir, 'blobs', 'architecture.pdf'), new Uint8Array([0x25, 0x50]));

      const handle = createScriptedConnectorContext('local-files', {
        partId: 'files',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });

      const res = await localFilesConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(3);
      expect(handle.httpCalls).toHaveLength(0);

      // Scan ran before list/read; batches read in byte order (0001 before 0002).
      expect(handle.localCalls[0]).toEqual({ kind: 'run', arg: 'scan' });
      expect(handle.localCalls[1]).toEqual({ kind: 'list', arg: 'spool' });
      const reads = handle.localCalls.filter((c) => c.kind === 'read').map((c) => c.arg);
      expect(reads).toEqual([
        'spool/00000000000000000001.jsonl',
        'spool/00000000000000000002.jsonl',
      ]);

      // Batch 1: Reflect ancestor folders synthesized parent-first & deduplicated across both files.
      expect(handle.emittedBatches).toHaveLength(2);
      expect(handle.emittedBatches[0]!.folders).toEqual([
        {
          external_id: '/Reflect',
          grouping_kind: 'folder',
          name: 'Reflect',
          path: '/Reflect',
          parent_external_id: null,
        },
        {
          external_id: '/Reflect/2026',
          grouping_kind: 'folder',
          name: '2026',
          path: '/Reflect/2026',
          parent_external_id: '/Reflect',
        },
        {
          external_id: '/Reflect/2026/December',
          grouping_kind: 'folder',
          name: 'December',
          path: '/Reflect/2026/December',
          parent_external_id: '/Reflect/2026',
        },
      ]);
      expect(handle.emittedBatches[0]!.done).toBe(false);
      expect(handle.emittedBatches[0]!.cursor).toEqual({
        last_scan_ms: Date.UTC(2026, 0, 10),
        last_batch: '00000000000000000001.jsonl',
      });

      const [md1, md2] = handle.emittedBatches[0]!.items;
      expect(md1!.media_kind).toBe('document');
      expect(md1!.body_text).toBe('# Daily Journal\n\nShipped local-files connector.');
      expect(md1!.attachment_ref).toBeUndefined();
      expect(md1!.folder_external_ids).toEqual(['/Reflect/2026/December']);
      expect(md1!.metadata?.['path']).toBe('/Reflect/2026/December/2026-12-10.md');
      expect(md1!.metadata?.['mime_type']).toBe('text/markdown');
      // Derived folder_path from path when folder_path omitted.
      expect(md2!.folder_external_ids).toEqual(['/Reflect/2026/December']);

      // Batch 2: binary PDF emits attachment_ref.local_path and Work/Specs folder chain.
      expect(handle.emittedBatches[1]!.folders).toEqual([
        {
          external_id: '/Work',
          grouping_kind: 'folder',
          name: 'Work',
          path: '/Work',
          parent_external_id: null,
        },
        {
          external_id: '/Work/Specs',
          grouping_kind: 'folder',
          name: 'Specs',
          path: '/Work/Specs',
          parent_external_id: '/Work',
        },
      ]);
      const pdf = handle.emittedBatches[1]!.items[0]!;
      expect(pdf.media_kind).toBe('document');
      expect(pdf.body_text).toBeUndefined();
      expect(pdf.attachment_ref).toEqual({
        local_path: 'spool/blobs/architecture.pdf',
        mime_type: 'application/pdf',
        filename: 'architecture.pdf',
        size_bytes: 2_048,
      });
      expect(handle.emittedBatches[1]!.done).toBe(true);
      expect(await handle.ctx.getCursor()).toEqual({
        last_scan_ms: Date.UTC(2026, 0, 10),
        last_batch: '00000000000000000002.jsonl',
      });

      // Consumed batch JSONL files and spooled blob were removed; dotfile temp was untouched.
      expect(existsSync(join(spoolDir, '00000000000000000001.jsonl'))).toBe(false);
      expect(existsSync(join(spoolDir, '00000000000000000002.jsonl'))).toBe(false);
      expect(existsSync(join(spoolDir, 'blobs', 'architecture.pdf'))).toBe(false);
      expect(existsSync(join(spoolDir, '.00000000000000000000.jsonl.tmp'))).toBe(true);
    });
  });

  test('enforces EXTRACT_MAX_FILE_BYTES and localRelInside on binary attachments, and maps media kinds', async () => {
    await withTempDir('olympus-lf-bounds-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(join(spoolDir, 'blobs'), { recursive: true });
      writeFileSync(join(spoolDir, 'blobs', 'ok.png'), new Uint8Array([1, 2]));
      writeFileSync(join(spoolDir, 'blobs', 'huge.pdf'), new Uint8Array([1, 2, 3, 4]));
      writeFileSync(
        join(spoolDir, '0001.jsonl'),
        jsonl([
          {
            kind: 'file',
            external_id: 'lf:ok-img',
            path: '/Photos/ok.png',
            name: 'ok.png',
            size_bytes: 500,
            modified_ms: 1765353600000,
            local_path: 'spool/blobs/ok.png',
          },
          {
            kind: 'file',
            external_id: 'lf:huge-pdf',
            path: '/Archive/huge.pdf',
            name: 'huge.pdf',
            size_bytes: 1_025,
            modified_ms: 1765353600000,
            mime_type: 'application/pdf',
            local_path: 'spool/blobs/huge.pdf',
          },
          {
            kind: 'file',
            external_id: 'lf:escape-path',
            path: '/Archive/escape.pdf',
            name: 'escape.pdf',
            size_bytes: 100,
            modified_ms: 1765353600000,
            mime_type: 'application/pdf',
            local_path: '../outside/escape.pdf',
          },
          {
            kind: 'file',
            external_id: 'lf:prefix-trick',
            path: '/Archive/prefix.mp3',
            name: 'prefix.mp3',
            size_bytes: 100,
            modified_ms: 1765353600000,
            local_path: 'spoolx/prefix.mp3',
          },
        ]),
      );

      const handle = createScriptedConnectorContext('local-files', {
        partId: 'files',
        limits: Object.freeze({ ...DEFAULT_LIMITS, EXTRACT_MAX_FILE_BYTES: 1_024 }),
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });

      const res = await localFilesConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(4);

      const items = handle.emittedBatches.flatMap((b) => b.items);
      const byId = new Map(items.map((i) => [i.external_id, i]));

      expect(byId.get('lf:ok-img')!.media_kind).toBe('image');
      expect(byId.get('lf:ok-img')!.attachment_ref).toEqual({
        local_path: 'spool/blobs/ok.png',
        mime_type: 'image/png',
        filename: 'ok.png',
        size_bytes: 500,
      });

      expect(byId.get('lf:huge-pdf')!.attachment_ref).toBeUndefined();
      expect(byId.get('lf:huge-pdf')!.metadata?.['attachment_skipped_reason']).toBe(
        'exceeds_max_file_bytes',
      );

      expect(byId.get('lf:escape-path')!.attachment_ref).toBeUndefined();
      expect(byId.get('lf:escape-path')!.metadata?.['attachment_skipped_reason']).toBe(
        'invalid_local_path',
      );
      expect(byId.get('lf:prefix-trick')!.media_kind).toBe('audio');
      expect(byId.get('lf:prefix-trick')!.attachment_ref).toBeUndefined();
      expect(byId.get('lf:prefix-trick')!.metadata?.['attachment_skipped_reason']).toBe(
        'invalid_local_path',
      );

      // Invalid paths must never be passed to local.remove; valid spool blobs were cleaned up.
      const removed = handle.localCalls.filter((c) => c.kind === 'remove').map((c) => c.arg);
      expect(removed).not.toContain('../outside/escape.pdf');
      expect(removed).not.toContain('spoolx/prefix.mp3');
      expect(removed).toContain('spool/blobs/ok.png');
      expect(removed).toContain('spool/blobs/huge.pdf');
      expect(removed).toContain('spool/0001.jsonl');
    });
  });

  test('handles deleted tombstones and skips malformed records without failing valid ones', async () => {
    await withTempDir('olympus-lf-tomb-', async (helperDir) => {
      mkdirSync(join(helperDir, 'spool'), { recursive: true });
      writeFileSync(
        join(helperDir, 'spool', '0001.jsonl'),
        jsonl([
          {
            kind: 'deleted',
            external_id: 'lf:gone-1',
            path: '/Notes/old.md',
            name: 'old.md',
            modified_ms: 1765371600000,
          },
          { kind: 'unknown', external_id: 'lf:bad-kind' },
          { kind: 'file', external_id: '' },
        ]),
      );

      const handle = createScriptedConnectorContext('local-files', {
        partId: 'files',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });

      const res = await localFilesConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(1);
      expect(res.items_skipped).toBe(2);

      const tomb = handle.emittedBatches[0]!.items[0]!;
      expect(tomb.external_id).toBe('lf:gone-1');
      expect(tomb.status).toBe('deleted');
      expect(tomb.body_text).toBeNull();
      expect(tomb.attachment_ref).toBeUndefined();
      expect(tomb.metadata?.['path']).toBe('/Notes/old.md');
    });
  });

  test('handles unconfigured roots gracefully and propagates transient/error states', async () => {
    await withTempDir('olympus-lf-idle-', async (helperDir) => {
      // Case 1: run('scan') returns item_bad and spool/ does not exist yet -> idle ok.
      const unconfigured = createScriptedConnectorContext('local-files', {
        partId: 'files',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir, {
          run: () => ({ outcome: 'item_bad', message: 'no roots configured' }),
        }),
      });
      const r1 = await localFilesConnector.sync(unconfigured.ctx);
      expect(r1).toEqual({
        outcome: 'ok',
        items_emitted: 0,
        message: 'No local folders configured',
      });

      // Case 2: run('scan') reports {"status":"no_roots"} and spool/ is empty -> idle ok.
      mkdirSync(join(helperDir, 'spool'), { recursive: true });
      const idleJson = createScriptedConnectorContext('local-files', {
        partId: 'files',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir, {
          run: () => ({ outcome: 'ok', exit_code: 0, output: '{"status":"no_roots"}' }),
        }),
      });
      const r2 = await localFilesConnector.sync(idleJson.ctx);
      expect(r2).toEqual({
        outcome: 'ok',
        items_emitted: 0,
        message: 'No local folders configured',
      });

      // Case 3: run('scan') returns transient -> propagates transient.
      const transientHandle = createScriptedConnectorContext('local-files', {
        partId: 'files',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir, {
          run: () => ({ outcome: 'transient', message: 'helper stalled' }),
        }),
      });
      const r3 = await localFilesConnector.sync(transientHandle.ctx);
      expect(r3.outcome).toBe('transient');
      expect(r3.message).toBe('helper stalled');

      // Case 4: non-zero exit code from scanner -> transient.
      const nonZero = createScriptedConnectorContext('local-files', {
        partId: 'files',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir, {
          run: () => ({ outcome: 'ok', exit_code: 2, output: 'root unreadable' }),
        }),
      });
      const r4 = await localFilesConnector.sync(nonZero.ctx);
      expect(r4.outcome).toBe('transient');
      expect(r4.message).toBe('root unreadable');

      // Case 5: malformed JSONL is removed/skipped so it cannot poison-pill subsequent valid batches.
      writeFileSync(join(helperDir, 'spool', '0001.jsonl'), '{not valid json\n');
      writeFileSync(
        join(helperDir, 'spool', '0002.jsonl'),
        `${JSON.stringify({
          kind: 'file',
          external_id: 'lf:ok-1',
          path: '/Work/ok.txt',
          name: 'ok.txt',
          folder_path: '/Work',
          size_bytes: 5,
          modified_ms: 1_700_000_000_000,
          body_text: 'hello',
        })}\n`,
      );
      const badJson = createScriptedConnectorContext('local-files', {
        partId: 'files',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const r5 = await localFilesConnector.sync(badJson.ctx);
      expect(r5.outcome).toBe('ok');
      expect(r5.items_emitted).toBe(1);
      expect(r5.items_skipped).toBe(1);
      expect(existsSync(join(helperDir, 'spool', '0001.jsonl'))).toBe(false);
      expect(existsSync(join(helperDir, 'spool', '0002.jsonl'))).toBe(false);

      // Case 6: unsupported part or missing ctx.local -> item_bad.
      const badPart = createScriptedConnectorContext('local-files', {
        partId: 'messages',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      expect((await localFilesConnector.sync(badPart.ctx)).outcome).toBe('item_bad');

      const noLocal = createScriptedConnectorContext('local-files', { partId: 'files' });
      expect((await localFilesConnector.sync(noLocal.ctx)).outcome).toBe('item_bad');
    });
  });

  test('leaves batch JSONL and spooled binary intact when emit fails before commit', async () => {
    await withTempDir('olympus-lf-crash-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(join(spoolDir, 'blobs'), { recursive: true });
      writeFileSync(join(spoolDir, 'blobs', 'doc.pdf'), new Uint8Array([0x25, 0x50]));
      writeFileSync(
        join(spoolDir, '0001.jsonl'),
        jsonl([
          {
            kind: 'file',
            external_id: 'lf:crash-1',
            path: '/Work/doc.pdf',
            name: 'doc.pdf',
            size_bytes: 2,
            modified_ms: 1765357200000,
            mime_type: 'application/pdf',
            local_path: 'spool/blobs/doc.pdf',
          },
        ]),
      );

      const handle = createScriptedConnectorContext('local-files', {
        partId: 'files',
        local: LOCAL_FILES_SOURCE_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const failingCtx = {
        ...handle.ctx,
        async emit() {
          throw new Error('simulated commit failure');
        },
      };

      await expect(localFilesConnector.sync(failingCtx)).rejects.toThrow(
        'simulated commit failure',
      );
      expect(existsSync(join(spoolDir, '0001.jsonl'))).toBe(true);
      expect(existsSync(join(spoolDir, 'blobs', 'doc.pdf'))).toBe(true);
      expect(handle.localCalls.some((c) => c.kind === 'remove')).toBe(false);
    });
  });
});
