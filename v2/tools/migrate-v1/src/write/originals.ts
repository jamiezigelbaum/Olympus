// Extract-error code mapping (Amendment 42 & 47 part 3) and kept-original staging via
// Store.placeOriginal under an owned directory in accountHelperFolder (Amendments 27 & 37).

import { constants, copyFileSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import {
  accountHelperFolder,
  accountOriginalPath,
  EXTRACT_ERROR_CODES,
  type ExtractErrorCode,
  type Store,
} from '@olympus/memory-core';
import { openOwnedDir } from '@olympus/memory-core/owned-dir';
import { assertStageSpace } from '../read/v1-sql.ts';

const DIR_MODE = 0o700; // number-ok: POSIX owner-only directory mode
const ORIGINALS_STAGE_DIR = 'v1-originals';
const ORIGINALS_STAGE_OWNER = '@olympus/migrate-v1';
const ORIGINALS_LEAF_PREFIX = 'orig';
const ORIGINALS_FILE_NAME = 'file';

const V1_EXTRACT_ERROR_MAP: Readonly<Record<string, ExtractErrorCode>> = {
  missing_file: 'no_file',
  file_not_found: 'no_file',
  not_found: 'no_file',
  file_too_large: 'too_large',
  max_file_bytes: 'too_large',
  unsupported_mime: 'unsupported',
  unsupported_type: 'unsupported',
  empty_file: 'empty',
  empty_content: 'empty',
  corrupt_media: 'invalid_media',
};

/** Maps any v1 extract error string to a closed ExtractErrorCode; raw v1 text stops here. */
export function mapV1ExtractError(raw: string | null): ExtractErrorCode | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(EXTRACT_ERROR_CODES, trimmed)) return trimmed as ExtractErrorCode;
  const lower = trimmed.toLowerCase();
  return Object.hasOwn(V1_EXTRACT_ERROR_MAP, lower) ? V1_EXTRACT_ERROR_MAP[lower]! : 'failed';
}

export function statRegularFile(filePath: string): number | null {
  try {
    const st = lstatSync(filePath);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

export function hasPlacedOriginal(dataDir: string, accountId: string, itemId: string): boolean {
  const st = lstatSync(accountOriginalPath(dataDir, accountId, itemId), { throwIfNoEntry: false });
  return Boolean(st && st.isFile());
}

function ensureSafeHelperDir(dataDir: string, accountId: string): string {
  const realDataDir = realpathSync(dataDir);
  const helperDir = accountHelperFolder(realDataDir, accountId);
  const rel = relative(realDataDir, helperDir);
  if (!rel || rel === '.' || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`unsafe_account_helper_path: ${helperDir}`);
  }
  let cur = realDataDir;
  for (const seg of rel.split(sep)) {
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) {
      mkdirSync(cur, { mode: DIR_MODE });
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`unsafe_account_helper_path: ${cur}`);
    }
    if (realpathSync(cur) !== cur) {
      throw new Error(`unsafe_account_helper_path: ${cur}`);
    }
  }
  return cur;
}

export async function placeKeptOriginal(
  store: Store,
  dataDir: string,
  accountId: string,
  itemId: string,
  originalPath: string,
  sizeBytes: number,
  onV1Open?: (path: string) => void,
): Promise<'placed' | 'not_wanted' | 'failed'> {
  const helperDir = ensureSafeHelperDir(dataDir, accountId);
  const owned = openOwnedDir({
    parent: helperDir,
    name: ORIGINALS_STAGE_DIR,
    owner: ORIGINALS_STAGE_OWNER,
  });
  for (const staleLeaf of owned.leaves()) {
    owned.removeLeafFiles(staleLeaf, [ORIGINALS_FILE_NAME]);
  }
  assertStageSpace(owned.path, sizeBytes);
  const leaf = owned.makeLeaf(ORIGINALS_LEAF_PREFIX);
  try {
    onV1Open?.(originalPath);
    copyFileSync(originalPath, join(leaf, ORIGINALS_FILE_NAME), constants.COPYFILE_EXCL);
    const helperRel = `${ORIGINALS_STAGE_DIR}/${basename(leaf)}/${ORIGINALS_FILE_NAME}`;
    return await store.placeOriginal({ item_id: itemId, helper_rel: helperRel });
  } finally {
    owned.removeLeafFiles(leaf, [ORIGINALS_FILE_NAME]);
  }
}
