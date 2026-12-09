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

const tapSpec = (
  action: ManageAction,
  op: string | undefined,
  kind: ApprovalKind,
  conditional: boolean,
  summary: string,
): OwnerTapOpSpec => Object.freeze({ action, ...(op ? { op } : {}), kind, conditional, summary });

/**
 * The ONE list of management operations that require the owner's tap.
 * Surfaces and the tool table read this list directly instead of restating it.
 */
export const OWNER_TAP_OPS: readonly OwnerTapOpSpec[] = Object.freeze([
  tapSpec(
    'setup',
    'set_policy',
    'lower_level',
    true,
    'Update privacy sorting policy or switch Secure send mode to Send it',
  ),
  tapSpec(
    'setup',
    'set_limit',
    'raise_privacy_limit',
    true,
    'Raise a privacy limit above its default',
  ),
  tapSpec(
    'setup',
    'register_secure_agent',
    'register_secure_agent',
    false,
    'Register a secure-model agent connection',
  ),
  tapSpec(
    'setup',
    'continue_spending_cap',
    'continue_spending_cap',
    false,
    'Continue past a daily spending cap',
  ),
  tapSpec('setup', 'connect_source', 'connect_source', false, 'Connect a new data source'),
  tapSpec('privacy', 'set_item_level', 'lower_level', true, 'Lower an item privacy level'),
  tapSpec('privacy', 'set_rule', 'lower_level', true, 'Lower a privacy grouping rule'),
  tapSpec(
    'privacy',
    'remove_rule',
    'lower_level',
    true,
    'Remove a rule holding items at Secure or Secret',
  ),
  tapSpec(
    'people',
    'merge',
    'lower_level',
    true,
    'Merge people when a rule would lower item levels',
  ),
  tapSpec(
    'models',
    'set_job_models',
    'move_model_to_provider',
    false,
    'Change model assignments for a job',
  ),
  tapSpec('undo', undefined, 'lower_level', true, 'Undo a change that raised privacy levels'),
]);

export function getOwnerTapSpec(operation: ManageOperation): OwnerTapOpSpec | null {
  const opName = 'op' in operation ? operation.op : undefined;
  const spec = OWNER_TAP_OPS.find(
    (entry) => entry.action === operation.action && (entry.op === undefined || entry.op === opName),
  );
  if (!spec) return null;
  if (operation.action === 'setup' && operation.op === 'set_policy') {
    if (operation.secure_send_mode === 'ask_me_first' && operation.policy_prompt === undefined) {
      return null;
    }
    if (operation.secure_send_mode === 'send_it' && operation.policy_prompt === undefined) {
      return { ...spec, kind: 'switch_to_send_it' };
    }
  }
  if (operation.action === 'setup' && operation.op === 'set_limit') {
    if (!operation.limit_name || !requiresOwnerTapToRaise(operation.limit_name)) return null;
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

const TAP_METADATA_KEYS = [
  'op',
  'source',
  'agent_name',
  'bucket',
  'new_daily_cap_microusd',
  'limit_name',
  'limit_value',
  'policy_prompt',
  'secure_send_mode',
  'job',
  'model_short_names',
] as const;

function buildOperationTapMetadata(operation: ManageOperation): Readonly<Record<string, unknown>> {
  const raw = operation as unknown as Readonly<Record<string, unknown>>;
  const out: Record<string, unknown> = { action: operation.action };
  for (const key of TAP_METADATA_KEYS) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  return out;
}

/**
 * Evaluates `OWNER_TAP_OPS` for a management operation before any executor runs.
 * Returns a tap requirement when the table alone determines a tap is needed; returns `null` when
 * no tap is needed or when stored state must be checked by the domain executor.
 */
export function resolveRequiredTapFromTable(
  operation: ManageOperation,
  limits: Limits,
): GateTapRequirement | null {
  const spec = getOwnerTapSpec(operation);
  if (!spec) return null;
  const req = (summary: string): GateTapRequirement => ({
    kind: spec.kind,
    summary,
    metadata: buildOperationTapMetadata(operation),
  });
  if (!spec.conditional) return req(spec.summary);
  if (operation.action === 'setup' && operation.op === 'set_policy') {
    if (operation.policy_prompt !== undefined) return req(spec.summary);
    if (operation.secure_send_mode === 'send_it') return req('Switch Secure send mode to Send it');
  }
  if (
    operation.action === 'setup' &&
    operation.op === 'set_limit' &&
    operation.limit_name !== undefined &&
    operation.limit_value !== undefined &&
    operation.limit_value > limits[operation.limit_name]
  ) {
    return req(`Raise ${operation.limit_name} to ${operation.limit_value}`);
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
