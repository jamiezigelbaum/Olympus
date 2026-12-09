// Single authoritative table of owner-tap management operations and import_archive root confinement.

import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { LEVEL_PRIVATE, requiresOwnerTapToRaise } from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import type { ApprovalKind, ManageAction, ManageOperation } from '../engine/api-types.ts';

export interface OwnerTapOpSpec {
  readonly action: ManageAction;
  readonly op?: string;
  readonly kind: ApprovalKind;
  /** True when whether a tap is required depends on current stored state or requested values. */
  readonly conditional: boolean;
  readonly summary: string;
}

/**
 * The ONE list of management operations that require the owner's tap.
 * Surfaces and the tool table read this list directly instead of restating it.
 */
export const OWNER_TAP_OPS: readonly OwnerTapOpSpec[] = Object.freeze([
  {
    action: 'setup',
    op: 'set_policy',
    kind: 'lower_level',
    conditional: true,
    summary: 'Update privacy sorting policy or switch Secure send mode to Send it',
  },
  {
    action: 'setup',
    op: 'set_limit',
    kind: 'raise_privacy_limit',
    conditional: true,
    summary: 'Raise a privacy limit above its default',
  },
  {
    action: 'setup',
    op: 'register_secure_agent',
    kind: 'register_secure_agent',
    conditional: false,
    summary: 'Register a secure-model agent connection',
  },
  {
    action: 'setup',
    op: 'continue_spending_cap',
    kind: 'continue_spending_cap',
    conditional: false,
    summary: 'Continue past a daily spending cap',
  },
  {
    action: 'setup',
    op: 'connect_source',
    kind: 'connect_source',
    conditional: false,
    summary: 'Connect a new data source',
  },
  {
    action: 'privacy',
    op: 'set_item_level',
    kind: 'lower_level',
    conditional: true,
    summary: 'Lower an item privacy level',
  },
  {
    action: 'privacy',
    op: 'set_rule',
    kind: 'lower_level',
    conditional: true,
    summary: 'Lower a privacy grouping rule',
  },
  {
    action: 'privacy',
    op: 'remove_rule',
    kind: 'lower_level',
    conditional: true,
    summary: 'Remove a rule holding items at Secure or Secret',
  },
  {
    action: 'people',
    op: 'merge',
    kind: 'lower_level',
    conditional: true,
    summary: 'Merge people when a rule would lower item levels',
  },
  {
    action: 'models',
    op: 'set_job_models',
    kind: 'move_model_to_provider',
    conditional: false,
    summary: 'Change model assignments for a job',
  },
  {
    action: 'undo',
    kind: 'lower_level',
    conditional: true,
    summary: 'Undo a change that raised privacy levels',
  },
]);

export function getOwnerTapSpec(operation: ManageOperation): OwnerTapOpSpec | null {
  const opName = 'op' in operation ? operation.op : undefined;
  for (const spec of OWNER_TAP_OPS) {
    if (spec.action === operation.action && (spec.op === undefined || spec.op === opName)) {
      if (operation.action === 'setup' && operation.op === 'set_policy') {
        if (
          operation.secure_send_mode === 'ask_me_first' &&
          operation.policy_prompt === undefined
        ) {
          return null;
        }
        if (operation.secure_send_mode === 'send_it' && operation.policy_prompt === undefined) {
          return { ...spec, kind: 'switch_to_send_it' };
        }
      }
      if (operation.action === 'setup' && operation.op === 'set_limit') {
        if (!operation.limit_name || !requiresOwnerTapToRaise(operation.limit_name)) {
          return null;
        }
      }
      if (
        operation.action === 'privacy' &&
        (operation.op === 'set_item_level' || operation.op === 'set_rule') &&
        operation.level !== undefined &&
        operation.level > LEVEL_PRIVATE
      ) {
        return { ...spec, conditional: true };
      }
      return spec;
    }
  }
  return null;
}

/**
 * Resolves `archivePath` to its real filesystem path (following symlinks) and verifies it
 * stays strictly inside the resolved `importRoot`.
 */
export async function resolveImportArchivePath(
  archivePath: string | undefined,
  importRoot: string | undefined,
): Promise<string> {
  if (typeof archivePath !== 'string' || archivePath.trim().length === 0) {
    throw new EngineApiError('bad_request', 'import_archive requires a non-empty archive_path.');
  }
  if (archivePath.includes('\0')) {
    throw new EngineApiError('bad_request', 'Invalid archive path.');
  }
  if (!importRoot || importRoot.trim().length === 0) {
    throw new EngineApiError('bad_request', 'Import root is not configured.');
  }

  let realRoot: string;
  try {
    realRoot = await realpath(importRoot);
  } catch {
    throw new EngineApiError('bad_request', 'Configured import root path does not exist.');
  }

  const candidate = isAbsolute(archivePath) ? archivePath : resolve(realRoot, archivePath);
  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    throw new EngineApiError('bad_request', 'Archive path does not exist inside import root.');
  }

  const rel = relative(realRoot, realTarget);
  if (
    rel.length === 0 ||
    rel === '..' ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  ) {
    throw new EngineApiError(
      'bad_request',
      'Archive path resolves outside the configured import root.',
    );
  }
  return realTarget;
}
