// Safe local-folder ConnectorLocal handle, data-dir path walk, and hand-over original moves
// (L0 Amendments 17, 18, 35). Walks every path a component at a time from dataDir down;
// never follows symlinks and never creates directories recursively.

import type { ChildProcess } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { accountHelperFolder, accountOriginalPath } from '../account-files.ts';
import type {
  ConnectorHelperRunResult,
  ConnectorLocal,
  ConnectorLocalEntry,
  ConnectorLocalFailure,
  ConnectorLocalListResult,
  ConnectorLocalReadResult,
  ConnectorLocalRemoveResult,
  NormalizedItem,
  SourceLocalSpec,
} from '../contracts/connector.ts';
import type { ItemOriginal, Store } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { type HelperTable, runHelperAction } from './helpers.ts';
import { checkLocalRelPath, localRelInside } from './local-path.ts';
import type { BatchValidationError } from './validate.ts';

export const OWNER_DIR_MODE = 0o700; // number-ok: POSIX owner-only directory permissions

export function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

export type SafePathResult =
  | { readonly ok: true; readonly fullPath: string; readonly stat: Stats | null }
  | { readonly ok: false; readonly notFound: boolean; readonly failure: ConnectorLocalFailure };

export interface WalkPathOptions {
  readonly createDirs: boolean;
  readonly leaf: 'dir' | 'file' | 'dir-or-missing';
}

const badPath = (message: string): SafePathResult => ({
  ok: false,
  notFound: false,
  failure: { outcome: 'item_bad', message },
});

function fsFail(err: unknown, missingMsg: string, otherMsg: string): SafePathResult {
  const missing = errnoCode(err) === 'ENOENT';
  return {
    ok: false,
    notFound: missing,
    failure: {
      outcome: missing ? 'item_bad' : 'transient',
      message: missing ? missingMsg : otherMsg,
    },
  };
}

/**
 * The ONE function that walks any path under `dataDir`, one component at a time from `dataDir`
 * down: `lstat` every component (directory, never a link), create missing directories singly with
 * owner-only mode when `createDirs` is true, and compare `realpath` without ever adopting it.
 */
export async function walkPathUnderDataDir(
  dataDir: string,
  targetPath: string,
  opts: WalkPathOptions,
): Promise<SafePathResult> {
  if (!isAbsolute(dataDir)) return badPath('data directory must be absolute');
  if (!isAbsolute(targetPath)) return badPath('target path must be absolute');

  let baseStat: Stats;
  try {
    baseStat = await lstat(dataDir);
  } catch (e) {
    return fsFail(e, 'data directory not found', 'cannot stat data directory');
  }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    return badPath('data directory is not a real directory');
  }
  let baseReal: string;
  try {
    baseReal = await realpath(dataDir);
  } catch (e) {
    return fsFail(e, 'cannot resolve data directory', 'cannot resolve data directory');
  }

  const rel = relative(dataDir, targetPath);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    return badPath('path escapes data directory');
  }
  const segments = rel === '' ? [] : rel.split(sep);
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || seg.includes('\0')) {
      return badPath('invalid path component under data directory');
    }
  }
  if (segments.length === 0) {
    if (opts.leaf === 'file') return badPath('not a regular file');
    return { ok: true, fullPath: baseReal, stat: baseStat };
  }

  let current = baseReal;
  let lastStat: Stats | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    const isLast = i === segments.length - 1;
    const mustBeDir = !isLast || opts.leaf === 'dir' || opts.leaf === 'dir-or-missing';
    current = join(current, segments[i]!);
    let st: Stats;
    try {
      st = await lstat(current);
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') return fsFail(e, 'local path not found', 'cannot stat path');
      if (opts.leaf === 'dir-or-missing') {
        return { ok: true, fullPath: current, stat: null };
      }
      if (!opts.createDirs || !mustBeDir) {
        return fsFail(e, 'local path not found', 'cannot stat path');
      }
      try {
        await mkdir(current, { mode: OWNER_DIR_MODE });
      } catch (mkdirErr) {
        if (errnoCode(mkdirErr) !== 'EEXIST') {
          return fsFail(mkdirErr, 'cannot create directory', 'cannot create directory');
        }
      }
      try {
        st = await lstat(current);
      } catch (statErr) {
        return fsFail(statErr, 'local path not found', 'cannot stat created directory');
      }
    }
    if (st.isSymbolicLink()) return badPath('symbolic links are not allowed');
    if (mustBeDir) {
      if (!st.isDirectory()) return badPath('local path component is not a directory');
    } else if (!st.isFile()) {
      return badPath('not a regular file');
    }
    let actualReal: string;
    try {
      actualReal = await realpath(current);
    } catch (e) {
      return fsFail(e, 'cannot resolve local path', 'cannot resolve local path');
    }
    if (actualReal !== current) return badPath('local path realpath mismatch');
    lastStat = st;
  }
  return { ok: true, fullPath: current, stat: lastStat };
}

export interface CreateConnectorLocalOptions {
  readonly accountId: string;
  readonly localSpec: SourceLocalSpec;
  readonly dataDir: string;
  readonly store: Store;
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
      const target = await walkPathUnderDataDir(opts.dataDir, relTarget(handover), {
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
      const target = await walkPathUnderDataDir(opts.dataDir, relTarget(rel), {
        createDirs: false,
        leaf: 'file',
      });
      if (!target.ok) return target.failure;
      if (!target.stat || target.stat.size > opts.limits.EXTRACT_MAX_FILE_BYTES) {
        return { outcome: 'item_bad', message: 'file exceeds EXTRACT_MAX_FILE_BYTES' };
      }
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      let fh: Awaited<ReturnType<typeof open>> | undefined;
      try {
        fh = await open(target.fullPath, flags);
        const st = await fh.stat();
        if (!st.isFile()) return { outcome: 'item_bad', message: 'not a regular file' };
        if (st.size > opts.limits.EXTRACT_MAX_FILE_BYTES) {
          return { outcome: 'item_bad', message: 'file exceeds EXTRACT_MAX_FILE_BYTES' };
        }
        const buf = await fh.readFile();
        if (buf.byteLength > opts.limits.EXTRACT_MAX_FILE_BYTES) {
          return { outcome: 'item_bad', message: 'file exceeds EXTRACT_MAX_FILE_BYTES' };
        }
        return {
          outcome: 'ok',
          bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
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
      const target = await walkPathUnderDataDir(opts.dataDir, relTarget(rel), {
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
      const helperCheck = await walkPathUnderDataDir(opts.dataDir, helperTarget(), {
        createDirs: true,
        leaf: 'dir',
      });
      if (!helperCheck.ok) return helperCheck.failure;
      const handoverCheck = await walkPathUnderDataDir(opts.dataDir, relTarget(handover), {
        createDirs: false,
        leaf: 'dir-or-missing',
      });
      if (!handoverCheck.ok) return handoverCheck.failure;
      await opts.beforeAction?.(opts.accountId, helper, action);
      const acct = await opts.store.getAccount(opts.accountId);
      return runHelperAction({
        spec,
        actionName: action,
        rootReal: helperCheck.fullPath,
        configJson: acct?.config_json ?? '{}',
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
  if (ref.url !== undefined) return { kind: 'remote', url: ref.url, ...common };
  return undefined;
}

export async function validateBatchLocalAttachments(opts: {
  readonly items: readonly NormalizedItem[];
  readonly accountId: string;
  readonly hashItemId: (accountId: string, externalId: string) => string;
  readonly dataDir?: string;
  readonly localSpec?: SourceLocalSpec;
}): Promise<
  | { readonly ok: true; readonly sources: ReadonlyMap<NormalizedItem, string> }
  | { readonly ok: false; readonly errors: readonly BatchValidationError[] }
> {
  const sources = new Map<NormalizedItem, string>();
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
    const destPath = accountOriginalPath(
      opts.dataDir,
      opts.accountId,
      opts.hashItemId(opts.accountId, item.external_id),
    );
    const destDirCheck = await walkPathUnderDataDir(opts.dataDir, dirname(destPath), {
      createDirs: false,
      leaf: 'dir-or-missing',
    });
    if (!destDirCheck.ok) {
      pushErr(item.external_id, destDirCheck.failure.message);
      continue;
    }
    const target = await walkPathUnderDataDir(opts.dataDir, srcCandidate, {
      createDirs: false,
      leaf: 'file',
    });
    if (target.ok) {
      sources.set(item, srcCandidate);
      continue;
    }
    if (target.notFound) {
      const destCheck = await walkPathUnderDataDir(opts.dataDir, destPath, {
        createDirs: false,
        leaf: 'file',
      });
      if (destCheck.ok) {
        sources.set(item, srcCandidate);
        continue;
      }
    }
    pushErr(item.external_id, target.failure.message);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, sources };
}

export async function moveKeptLocalOriginals(
  dataDir: string,
  accountId: string,
  moves: readonly { readonly itemId: string; readonly srcPath: string }[],
): Promise<void> {
  for (const { itemId, srcPath } of moves) {
    const dst = accountOriginalPath(dataDir, accountId, itemId);
    const dirCheck = await walkPathUnderDataDir(dataDir, dirname(dst), {
      createDirs: true,
      leaf: 'dir',
    });
    if (!dirCheck.ok) throw new Error(dirCheck.failure.message);
    const dstReal = join(dirCheck.fullPath, basename(dst));
    const existingDst = await lstat(dstReal).catch((e) =>
      errnoCode(e) === 'ENOENT' ? null : Promise.reject(e),
    );
    if (existingDst && (existingDst.isSymbolicLink() || !existingDst.isFile())) {
      throw new Error('original destination is not a regular file');
    }
    const srcCheck = await walkPathUnderDataDir(dataDir, srcPath, {
      createDirs: false,
      leaf: 'file',
    });
    if (srcCheck.ok) {
      await rename(srcCheck.fullPath, dstReal);
      continue;
    }
    if (srcCheck.notFound && existingDst && existingDst.isFile()) continue;
    throw new Error(srcCheck.failure.message);
  }
}
