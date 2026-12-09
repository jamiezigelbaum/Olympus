// Safe local-folder ConnectorLocal handle, path containment, and hand-over original moves
// (L0 Amendments 17 & 18). Never follows symlinks; delegates process launch to helpers.ts.

import type { ChildProcess } from 'node:child_process';
import { constants, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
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

export function ensureOwnerDirReal(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: OWNER_DIR_MODE });
  return realpathSync(dir);
}

export type SafePathResult =
  | { readonly ok: true; readonly fullPath: string; readonly stat: Stats }
  | { readonly ok: false; readonly notFound: boolean; readonly failure: ConnectorLocalFailure };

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

export async function resolveSafeLocalPath(
  rootReal: string,
  rel: string,
  forList: boolean,
): Promise<SafePathResult> {
  const err = checkLocalRelPath(rel, forList);
  if (err !== null) return badPath(err);
  if (rel.length === 0) {
    try {
      const st = await lstat(rootReal);
      if (st.isSymbolicLink() || !st.isDirectory()) return badPath('local root is not a directory');
      return { ok: true, fullPath: rootReal, stat: st };
    } catch (e) {
      return fsFail(e, 'cannot access local root', 'cannot access local root');
    }
  }
  const segments = rel.split('/');
  let current = rootReal;
  let lastStat!: Stats;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    try {
      lastStat = await lstat(current);
    } catch (e) {
      return fsFail(e, 'local path not found', 'cannot stat local path');
    }
    if (lastStat.isSymbolicLink()) return badPath('symbolic links are not allowed');
    if (i < segments.length - 1 && !lastStat.isDirectory()) {
      return badPath('local path parent is not a directory');
    }
  }
  try {
    const resolved = await realpath(current);
    const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
    if (!resolved.startsWith(prefix)) return badPath('local path escapes folder');
  } catch (e) {
    return fsFail(e, 'cannot resolve local path', 'cannot resolve local path');
  }
  return { ok: true, fullPath: current, stat: lastStat };
}

export interface CreateConnectorLocalOptions {
  readonly accountId: string;
  readonly localSpec: SourceLocalSpec;
  readonly rootDir: string;
  readonly store: Store;
  readonly limits: Limits;
  readonly signal: AbortSignal;
  readonly helpers?: HelperTable;
  readonly beforeAction?: (accountId: string, helper: string, action: string) => Promise<void>;
  readonly onDetachedStart?: (child: ChildProcess) => void;
}

export function createConnectorLocal(opts: CreateConnectorLocalOptions): ConnectorLocal {
  const rootReal = ensureOwnerDirReal(opts.rootDir);
  const { handover, helper } = opts.localSpec;
  const isInHandover = (rel: string): boolean => rel === handover || localRelInside(rel, handover);

  return Object.freeze({
    async list(rel: string): Promise<ConnectorLocalListResult> {
      const target = await resolveSafeLocalPath(rootReal, rel, true);
      if (!target.ok) return target.failure;
      if (!target.stat.isDirectory()) return { outcome: 'item_bad', message: 'not a directory' };
      let names: string[];
      try {
        names = await readdir(target.fullPath);
      } catch {
        return { outcome: 'transient', message: 'cannot list local directory' };
      }
      const skipDots = isInHandover(rel);
      const entries: ConnectorLocalEntry[] = [];
      for (const name of names) {
        if (skipDots && name.startsWith('.')) continue;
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
      const target = await resolveSafeLocalPath(rootReal, rel, false);
      if (!target.ok) return target.failure;
      if (!target.stat.isFile()) return { outcome: 'item_bad', message: 'not a regular file' };
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      let fh: Awaited<ReturnType<typeof open>> | undefined;
      try {
        fh = await open(target.fullPath, flags);
        const st = await fh.stat();
        if (!st.isFile()) return { outcome: 'item_bad', message: 'not a regular file' };
        const buf = await fh.readFile();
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
      const target = await resolveSafeLocalPath(rootReal, rel, false);
      if (!target.ok) {
        return target.notFound ? { outcome: 'ok', removed: false } : target.failure;
      }
      if (!target.stat.isFile()) return { outcome: 'item_bad', message: 'not a regular file' };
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
      await opts.beforeAction?.(opts.accountId, helper, action);
      const acct = await opts.store.getAccount(opts.accountId);
      return runHelperAction({
        spec,
        actionName: action,
        rootReal,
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
  readonly localRoot?: string;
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
    const localRoot =
      opts.localRoot ?? (opts.dataDir ? accountHelperFolder(opts.dataDir, opts.accountId) : null);
    if (!opts.dataDir || !localRoot || !opts.localSpec) {
      pushErr(item.external_id, 'requires configured local helper folder');
      continue;
    }
    const rootReal = ensureOwnerDirReal(localRoot);
    const target = await resolveSafeLocalPath(rootReal, localPath, false);
    if (target.ok) {
      if (!target.stat.isFile()) pushErr(item.external_id, 'must be a regular file');
      else sources.set(item, target.fullPath);
      continue;
    }
    if (target.notFound) {
      const dest = accountOriginalPath(
        opts.dataDir,
        opts.accountId,
        opts.hashItemId(opts.accountId, item.external_id),
      );
      const destStat = await lstat(dest).catch(() => null);
      if (destStat && !destStat.isSymbolicLink() && destStat.isFile()) {
        sources.set(item, join(rootReal, ...localPath.split('/')));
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
    await mkdir(dirname(dst), { recursive: true, mode: OWNER_DIR_MODE });
    try {
      await rename(srcPath, dst);
    } catch (e) {
      if (errnoCode(e) === 'ENOENT') {
        const dstStat = await lstat(dst).catch(() => null);
        if (dstStat && !dstStat.isSymbolicLink() && dstStat.isFile()) continue;
      }
      throw e;
    }
  }
}
