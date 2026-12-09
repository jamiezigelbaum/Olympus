// Single authoritative table of owner-tap management operations and import_archive root confinement.

import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { LEVEL_PRIVATE, requiresOwnerTapToRaise, type Limits } from '@olympus/memory-core';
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

export interface GateTapRequirement {
  readonly kind: ApprovalKind;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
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

function buildOperationTapMetadata(operation: ManageOperation): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = { action: operation.action };
  if ('op' in operation) out['op'] = operation.op;
  if (operation.action === 'setup') {
    if (operation.source !== undefined) out['source'] = operation.source;
    if (operation.agent_name !== undefined) out['agent_name'] = operation.agent_name;
    if (operation.bucket !== undefined) out['bucket'] = operation.bucket;
    if (operation.new_daily_cap_microusd !== undefined) {
      out['new_daily_cap_microusd'] = operation.new_daily_cap_microusd;
    }
    if (operation.limit_name !== undefined) out['limit_name'] = operation.limit_name;
    if (operation.limit_value !== undefined) out['limit_value'] = operation.limit_value;
    if (operation.policy_prompt !== undefined) out['policy_prompt'] = operation.policy_prompt;
    if (operation.secure_send_mode !== undefined) {
      out['secure_send_mode'] = operation.secure_send_mode;
    }
  } else if (operation.action === 'models') {
    if (operation.job !== undefined) out['job'] = operation.job;
    if (operation.model_short_names !== undefined) {
      out['model_short_names'] = operation.model_short_names;
    }
  }
  return out;
}

/**
 * Evaluates `OWNER_TAP_OPS` for a management operation before any executor runs.
 * Returns a tap requirement when the table alone determines a tap is needed (all unconditional
 * ops plus request-decidable `set_policy` / `set_limit` raises); returns `null` when no tap
 * is needed or when stored state must be checked by the domain executor.
 */
export function resolveRequiredTapFromTable(
  operation: ManageOperation,
  limits: Limits,
): GateTapRequirement | null {
  const spec = getOwnerTapSpec(operation);
  if (!spec) return null;
  if (!spec.conditional) {
    return {
      kind: spec.kind,
      summary: spec.summary,
      metadata: buildOperationTapMetadata(operation),
    };
  }
  if (operation.action === 'setup' && operation.op === 'set_policy') {
    if (operation.policy_prompt !== undefined) {
      return {
        kind: spec.kind,
        summary: spec.summary,
        metadata: buildOperationTapMetadata(operation),
      };
    }
    if (operation.secure_send_mode === 'send_it') {
      return {
        kind: spec.kind,
        summary: 'Switch Secure send mode to Send it',
        metadata: buildOperationTapMetadata(operation),
      };
    }
    return null;
  }
  if (operation.action === 'setup' && operation.op === 'set_limit') {
    if (
      operation.limit_name !== undefined &&
      operation.limit_value !== undefined &&
      operation.limit_value > limits[operation.limit_name]
    ) {
      return {
        kind: spec.kind,
        summary: `Raise ${operation.limit_name} to ${operation.limit_value}`,
        metadata: buildOperationTapMetadata(operation),
      };
    }
    return null;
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
  if (!isAbsolute(importRoot)) {
    throw new EngineApiError('bad_request', 'Configured import_root must be an absolute path.');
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
