// Owned scratch directory lifecycle for @olympus/extract (Amendment 27, "whole" mode).
// Delegates all directory tagging, leaf creation, and leaf removal to @olympus/memory-core/owned-dir.

import { isAbsolute } from 'node:path';
import { openOwnedDir } from '@olympus/memory-core/owned-dir';
import type { OwnedDir } from '@olympus/memory-core/owned-dir';

const SCRATCH_OWNED_DIR = 'olympus-extract-scratch';
const SCRATCH_OWNER = '@olympus/extract';

/** Asserts that a caller-supplied path is a non-empty absolute path. */
export function assertAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path`);
  }
  return value;
}

/**
 * Opens `<scratchRoot>/olympus-extract-scratch` via Amendment 27's owned-dir module
 * and removes every owned leftover leaf from earlier runs.
 */
export function openScratchDir(scratchRoot: string): OwnedDir {
  assertAbsolutePath(scratchRoot, 'scratchRoot');
  const owned = openOwnedDir({
    parent: scratchRoot,
    name: SCRATCH_OWNED_DIR,
    owner: SCRATCH_OWNER,
  });
  for (const leaf of owned.leaves()) {
    owned.removeLeafTree(leaf);
  }
  return owned;
}

/** Creates an owned run leaf and removes it on exit, letting any removal error propagate. */
export async function withScratchDir<T>(
  owned: OwnedDir,
  fn: (scratchDir: string) => Promise<T>,
): Promise<T> {
  const leaf = owned.makeLeaf('run');
  try {
    return await fn(leaf);
  } finally {
    owned.removeLeafTree(leaf);
  }
}

/** Synchronous owned probe leaf, removed on exit, letting any removal error propagate. */
export function withProbeScratchDir<T>(owned: OwnedDir, fn: (leafDir: string) => T): T {
  const leaf = owned.makeLeaf('probe');
  try {
    return fn(leaf);
  } finally {
    owned.removeLeafTree(leaf);
  }
}
