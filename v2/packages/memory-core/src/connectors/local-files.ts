// Safe local-folder ConnectorLocal handle and hand-over attachment preflight
// (L0 Amendments 17, 18, 35, 37). All path walks go through layout-walk.ts;
// placement under originals/ is owned solely by Store.placeOriginal.

import type { ChildProcess } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { accountHelperFolder, accountOriginalPath } from '../account-files.ts';
import type {
  ConnectorHelperRunResult,
  ConnectorLocal,
  ConnectorLocalEntry,
  ConnectorLocalListResult,
  ConnectorLocalReadResult,
  ConnectorLocalRemoveResult,
  NormalizedItem,
  SourceLocalSpec,
} from '../contracts/connector.ts';
import type { ItemOriginal, Store } from '../contracts/store.ts';
import { errnoCode, walkPathUnderDataDir } from '../layout-walk.ts';
import type { Limits } from '../limits.ts';
import { type HelperTable, runHelperAction } from './helpers.ts';
import { checkLocalRelPath, localRelInside } from './local-path.ts';
import type { BatchValidationError } from './validate.ts';

export interface CreateConnectorLocalOptions {
  readonly accountId: string;
  readonly localSpec: SourceLocalSpec;
  readonly dataDir: string;
  readonly store?: Store;
  readonly configJson?: string;
  readonly limits: Limits;
  readonly signal: AbortSignal;
  readonly helpers?: HelperTable;
  readonly beforeAction?: (accountId: string, helper: string, action: string) => Promise<void>;
  readonly onDetachedStart?: (child: ChildProcess) => void;
}

export function createConnectorLocal(opts: CreateConnectorLocalOptions): ConnectorLocal {
  const { handover, helper } = opts.localSpec;
  const helperTarget = (): string => accountHelperFolder(opts.dataDir, opts.accountId);
  const relTarget = (rel: string): string => join(helperTarget(), ...rel.split('/'));

  return Object.freeze({
    async list(rel: string): Promise<ConnectorLocalListResult> {
      const err = checkLocalRelPath(rel, false);
      if (err !== null || rel !== handover) {
        return { outcome: 'item_bad', message: 'list is allowed only for handover' };
      }
      const target = walkPathUnderDataDir(opts.dataDir, relTarget(handover), {
        createDirs: false,
        leaf: 'dir',
      });
      if (!target.ok) return target.failure;
      let names: string[];
      try {
        names = await readdir(target.fullPath);
      } catch {
        return { outcome: 'transient', message: 'cannot list local directory' };
      }
      const entries: ConnectorLocalEntry[] = [];
      for (const name of names) {
        if (name.startsWith('.')) continue;
        let st: Stats;
        try {
          st = await lstat(join(target.fullPath, name));
        } catch (e) {
          if (errnoCode(e) === 'ENOENT') continue;
          return { outcome: 'transient', message: 'cannot stat directory entry' };
        }
        const isFile = !st.isSymbolicLink() && st.isFile();
        const kind = st.isSymbolicLink()
          ? 'other'
          : isFile
            ? 'file'
            : st.isDirectory()
              ? 'dir'
              : 'other';
        entries.push({
          name,
          kind,
          size_bytes: isFile ? st.size : null,
          modified_ms: isFile ? Math.floor(st.mtimeMs) : null,
        });
      }
      entries.sort((a, b) =>
        Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8')),
      );
      return { outcome: 'ok', entries };
    },

    async read(rel: string): Promise<ConnectorLocalReadResult> {
      const err = checkLocalRelPath(rel, false);
      if (err !== null) return { outcome: 'item_bad', message: err };
      const maxBytes = opts.limits.EXTRACT_MAX_FILE_BYTES;
      const target = walkPathUnderDataDir(opts.dataDir, relTarget(rel), {
        createDirs: false,
        leaf: 'file',
      });
      if (!target.ok) return target.failure;
      if (!target.stat || target.stat.size > maxBytes) {
        return { outcome: 'item_bad', message: 'file exceeds EXTRACT_MAX_FILE_BYTES' };
      }
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      let fh: Awaited<ReturnType<typeof open>> | undefined;
      try {
        fh = await open(target.fullPath, flags);
        const st = await fh.stat();
        if (!st.isFile()) return { outcome: 'item_bad', message: 'not a regular file' };
        if (st.size > maxBytes) {
          return { outcome: 'item_bad', message: 'file exceeds EXTRACT_MAX_FILE_BYTES' };
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        let nextSize = Math.min(Math.max(st.size, 1) + 1, maxBytes + 1);
        while (total <= maxBytes) {
          const remaining = maxBytes + 1 - total;
          const chunk = Buffer.allocUnsafe(Math.min(nextSize, remaining));
          const { bytesRead } = await fh.read(chunk, 0, chunk.byteLength, null);
          if (bytesRead === 0) break;
          chunks.push(chunk.subarray(0, bytesRead));
          total += bytesRead;
          nextSize = Math.min(nextSize * 2, remaining);
        }
        if (total > maxBytes) {
          return { outcome: 'item_bad', message: 'file exceeds EXTRACT_MAX_FILE_BYTES' };
        }
        const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
        return {
          outcome: 'ok',
          bytes: new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength),
          modified_ms: Math.floor(st.mtimeMs),
        };
      } catch (e) {
        const code = errnoCode(e);
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR') {
          return { outcome: 'item_bad', message: 'cannot read local file' };
        }
        return { outcome: 'transient', message: 'failed reading local file' };
      } finally {
        await fh?.close().catch(() => undefined);
      }
    },

    async remove(rel: string): Promise<ConnectorLocalRemoveResult> {
      const err = checkLocalRelPath(rel, false);
      if (err !== null) return { outcome: 'item_bad', message: err };
      if (!localRelInside(rel, handover)) {
        return { outcome: 'item_bad', message: 'path is outside handover' };
      }
      const target = walkPathUnderDataDir(opts.dataDir, relTarget(rel), {
        createDirs: false,
        leaf: 'file',
      });
      if (!target.ok) {
        return target.notFound ? { outcome: 'ok', removed: false } : target.failure;
      }
      try {
        await unlink(target.fullPath);
        return { outcome: 'ok', removed: true };
      } catch (e) {
        if (errnoCode(e) === 'ENOENT') return { outcome: 'ok', removed: false };
        return { outcome: 'transient', message: 'failed removing local file' };
      }
    },

    async run(action: string): Promise<ConnectorHelperRunResult> {
      const spec =
        opts.helpers && Object.hasOwn(opts.helpers, helper) ? opts.helpers[helper] : undefined;
      if (!spec || !Object.hasOwn(spec.actions, action)) {
        return { outcome: 'item_bad', message: 'unknown helper action' };
      }
      const helperCheck = walkPathUnderDataDir(opts.dataDir, helperTarget(), {
        createDirs: true,
        leaf: 'dir',
      });
      if (!helperCheck.ok) return helperCheck.failure;
      const handoverCheck = walkPathUnderDataDir(opts.dataDir, relTarget(handover), {
        createDirs: false,
        leaf: 'dir-or-missing',
      });
      if (!handoverCheck.ok) return handoverCheck.failure;
      await opts.beforeAction?.(opts.accountId, helper, action);
      const acct = opts.store ? await opts.store.getAccount(opts.accountId) : null;
      return runHelperAction({
        spec,
        actionName: action,
        rootReal: helperCheck.fullPath,
        configJson: acct?.config_json ?? opts.configJson ?? '{}',
        limits: opts.limits,
        signal: opts.signal,
        onDetachedStart: opts.onDetachedStart,
      });
    },
  });
}

export function buildItemOriginal(item: NormalizedItem): ItemOriginal | null | undefined {
  if (item.status === 'deleted') return null;
  const ref = item.attachment_ref;
  if (!ref) return undefined;
  const common = {
    mime_type: ref.mime_type,
    ...(ref.filename !== undefined ? { filename: ref.filename } : {}),
    ...(ref.size_bytes !== undefined ? { size_bytes: ref.size_bytes } : {}),
  };
  if (ref.local_path !== undefined) return { kind: 'local', ...common };
  if (ref.inline_bytes_base64 !== undefined) {
    const sizeBytes =
      ref.size_bytes ?? Buffer.from(ref.inline_bytes_base64.trim(), 'base64').byteLength;
    return { kind: 'local', ...common, size_bytes: sizeBytes };
  }
  if (ref.url !== undefined) return { kind: 'remote', url: ref.url, ...common };
  return undefined;
}

export function validateBatchLocalAttachments(opts: {
  readonly items: readonly NormalizedItem[];
  readonly accountId: string;
  readonly dataDir?: string;
  readonly localSpec?: SourceLocalSpec;
  readonly itemIdFor?: (externalId: string) => string;
}):
  | {
      readonly ok: true;
      readonly helperRels: ReadonlyMap<NormalizedItem, string>;
      readonly missingLocalItems: ReadonlySet<NormalizedItem>;
    }
  | { readonly ok: false; readonly errors: readonly BatchValidationError[] } {
  const helperRels = new Map<NormalizedItem, string>();
  const missingLocalItems = new Set<NormalizedItem>();
  const errors: BatchValidationError[] = [];
  const pushErr = (id: string, msg: string): void => {
    errors.push({ external_id: id, message: `attachment_ref.local_path ${msg}` });
  };
  for (const item of opts.items) {
    if (item.status === 'deleted' || item.attachment_ref?.local_path === undefined) continue;
    const localPath = item.attachment_ref.local_path;
    if (!opts.dataDir || !opts.localSpec) {
      pushErr(item.external_id, 'requires configured local helper folder');
      continue;
    }
    const helperDir = accountHelperFolder(opts.dataDir, opts.accountId);
    const srcCandidate = join(helperDir, ...localPath.split('/'));
    const target = walkPathUnderDataDir(opts.dataDir, srcCandidate, {
      createDirs: false,
      leaf: 'file',
    });
    if (target.ok) {
      helperRels.set(item, localPath);
      continue;
    }
    if (target.notFound) {
      const destExists =
        opts.itemIdFor !== undefined &&
        walkPathUnderDataDir(
          opts.dataDir,
          accountOriginalPath(opts.dataDir, opts.accountId, opts.itemIdFor(item.external_id)),
          { createDirs: false, leaf: 'file' },
        ).ok;
      if (destExists || opts.itemIdFor === undefined) {
        helperRels.set(item, localPath);
      } else {
        missingLocalItems.add(item);
      }
      continue;
    }
    pushErr(item.external_id, target.failure.message);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, helperRels, missingLocalItems };
}
