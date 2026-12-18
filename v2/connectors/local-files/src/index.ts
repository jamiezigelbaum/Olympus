// Local Files Connector: read-only local directory scanner via ctx.local spool hand-over.
// Zero ambient host access: never imports node:fs/node:child_process, never reads process.env, never calls fetch.
import { localRelInside } from '@olympus/memory-core';
import type * as M from '@olympus/memory-core';
import { HANDOVER, normalizeSpoolBatch, parseJsonObj, str } from './normalize.ts';

const PART = 'files';
const NO_ROOTS = 'No local folders configured';

export const LOCAL_FILES_SOURCE_DESCRIPTOR: M.SourceDescriptor = Object.freeze<M.SourceDescriptor>({
  sourceId: 'local-files',
  displayName: 'Local Files',
  logoSvg:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
    '<path stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" ' +
    'd="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19' +
    'h-15A1.5 1.5 0 0 1 3 17.5v-11Z"/></svg>',
  auth: { kind: 'none' },
  capabilities: {
    folders: true,
    conversations: false,
    labels: false,
    senders: false,
    media: true,
    children: false,
  },
  ruleGroupings: ['source', 'account', 'folder', 'item'],
  parts: [
    {
      partId: PART,
      displayName: 'Files',
      recordKind: 'document',
      freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
      costModel: { kind: 'free' },
    },
  ],
  local: { helper: 'local-files-scanner', handover: HANDOVER },
});

const syncErr = (
  res: M.ConnectorLocalFailure,
  items_emitted: number,
  skipped: number,
): M.ConnectorSyncResult => ({
  outcome: res.outcome,
  items_emitted,
  message: res.message,
  ...(skipped > 0 ? { items_skipped: skipped } : {}),
});

const isNoRootsOutput = (output: string): boolean => {
  const p = parseJsonObj(output);
  return Boolean(
    p && (p.no_roots === true || p.configured === false || str(p.status) === 'no_roots'),
  );
};

export function createLocalFilesHelperTable(binDir: string) {
  return Object.freeze({
    'local-files-scanner': Object.freeze({
      program: `${binDir.replace(/\/+$/, '')}/olympus-local-files-scanner`,
      stateDirEnv: 'OLYMPUS_LOCAL_FILES_STATE_DIR',
      actions: Object.freeze({
        scan: Object.freeze({
          args: Object.freeze(['--scan']),
          wait: true,
          envFromConfig: Object.freeze({ roots_json: 'OLYMPUS_LOCAL_FILES_ROOTS_JSON' }),
        }),
      }),
    }),
  });
}

export function createLocalFilesConnector(): M.Connector {
  return {
    descriptor: LOCAL_FILES_SOURCE_DESCRIPTOR,
    async identify(ctx) {
      return { external_account_id: ctx.accountId, display_name: 'Local Files' };
    },
    async sync(ctx) {
      if (ctx.partId && ctx.partId !== PART) {
        return {
          outcome: 'item_bad',
          items_emitted: 0,
          message: `Unsupported part: ${ctx.partId}`,
        };
      }
      const local = ctx.local;
      if (!local) return { outcome: 'item_bad', items_emitted: 0, message: 'Missing ctx.local' };
      if (ctx.signal.aborted) return { outcome: 'transient', items_emitted: 0, message: 'Aborted' };

      const maxExtractBytes = ctx.limits.EXTRACT_MAX_FILE_BYTES;
      const maxBatch = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
      let scanIdle = false;

      const scanRes = await local.run('scan');
      if (scanRes.outcome === 'transient') return syncErr(scanRes, 0, 0);
      if (scanRes.outcome === 'item_bad' || isNoRootsOutput(scanRes.output)) {
        scanIdle = true;
      } else if (scanRes.exit_code !== null && scanRes.exit_code !== 0) {
        return {
          outcome: 'transient',
          items_emitted: 0,
          message: scanRes.output.trim() || `Local files scanner exited (${scanRes.exit_code})`,
        };
      }

      const listRes = await local.list(HANDOVER);
      if (listRes.outcome !== 'ok') {
        return listRes.outcome === 'item_bad' && scanIdle
          ? { outcome: 'ok', items_emitted: 0, message: NO_ROOTS }
          : syncErr(listRes, 0, 0);
      }

      const files = listRes.entries
        .filter((e) => e.kind === 'file' && !e.name.startsWith('.') && e.name.endsWith('.jsonl'))
        .map((e) => e.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (files.length === 0) {
        return { outcome: 'ok', items_emitted: 0, ...(scanIdle ? { message: NO_ROOTS } : {}) };
      }

      let [total, skipped] = [0, 0];
      const partId = ctx.partId || PART;

      for (let fi = 0; fi < files.length && !ctx.signal.aborted; fi += 1) {
        const file = files[fi]!;
        const rel = `${HANDOVER}/${file}`;
        const readRes = await local.read(rel);
        if (readRes.outcome !== 'ok') return syncErr(readRes, total, skipped);

        const norm = normalizeSpoolBatch(readRes.bytes, partId, maxExtractBytes, ctx.nowMs());
        if (!norm) {
          console.error(`[olympus-local-files] skipping malformed spool batch: ${file}`);
          const rmBad = await local.remove(rel);
          if (rmBad.outcome !== 'ok' && rmBad.outcome !== 'item_bad') {
            return syncErr(rmBad, total, skipped);
          }
          skipped += 1;
          continue;
        }
        skipped += norm.skipped;

        const { folders, items } = norm;
        for (let i = 0; i + maxBatch < folders.length && !ctx.signal.aborted; i += maxBatch) {
          await ctx.emit({ folders: folders.slice(i, i + maxBatch), items: [], done: false });
        }
        const remFolders =
          folders.length > maxBatch
            ? folders.slice(folders.length - (folders.length % maxBatch || maxBatch))
            : folders;

        for (let off = 0; off < (items.length || 1) && !ctx.signal.aborted; off += maxBatch) {
          const slice = items.slice(off, off + maxBatch);
          const isLast = off + maxBatch >= items.length;
          await ctx.emit({
            ...(off === 0 && remFolders.length > 0 ? { folders: remFolders } : {}),
            items: slice,
            ...(isLast
              ? {
                  cursor: { last_scan_ms: Math.trunc(ctx.nowMs()), last_batch: file },
                  done: fi === files.length - 1,
                }
              : {}),
          });
          total += slice.length;
        }

        if (ctx.signal.aborted) break;
        for (const target of [...norm.spoolFiles.filter((p) => localRelInside(p, HANDOVER)), rel]) {
          const rm = await local.remove(target);
          if (rm.outcome !== 'ok') return syncErr(rm, total, skipped);
        }
      }

      return {
        outcome: 'ok',
        items_emitted: total,
        ...(skipped ? { items_skipped: skipped } : {}),
      };
    },
  };
}

export const localFilesConnector: M.Connector = createLocalFilesConnector();
