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
  readonly conditional: boolean;
  readonly summary: string;
}

export interface GateTapRequirement {
  readonly kind: ApprovalKind;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

const row = (
  action: ManageAction,
  op: string | undefined,
  kind: ApprovalKind,
  conditional: boolean,
  summary: string,
): OwnerTapOpSpec => Object.freeze({ action, ...(op ? { op } : {}), kind, conditional, summary });

/** The ONE list of management operations that require the owner's tap. */
export const OWNER_TAP_OPS: readonly OwnerTapOpSpec[] = Object.freeze([
  row('setup', 'set_policy', 'lower_level', true, 'Update sorting policy or switch to Send it'),
  row('setup', 'set_limit', 'raise_privacy_limit', true, 'Raise a privacy limit above default'),
  row(
    'setup',
    'register_secure_agent',
    'register_secure_agent' as ApprovalKind,
    false,
    'Register a secure-model agent connection',
  ),
  row('setup', 'continue_spending_cap', 'continue_spending_cap', false, 'Continue past spend cap'),
  row('setup', 'connect_source', 'connect_source', true, 'Connect a new data source'),
  row('setup', 'delete_source', 'delete_source', false, 'Delete indexed data for a source'),
  row('setup', 'update_now', 'update_now', false, 'Install an Olympus update now'),
  row('setup', 'backup', 'backup', false, 'Create an encrypted Olympus backup'),
  row('setup', 'export_all', 'export_all', false, 'Export non-Secret Olympus data'),
  row('privacy', 'set_item_level', 'lower_level', true, 'Lower an item privacy level'),
  row('privacy', 'set_rule', 'lower_level', true, 'Lower a privacy grouping rule'),
  row('privacy', 'remove_rule', 'lower_level', true, 'Remove a rule holding Secure/Secret items'),
  row('people' as ManageAction, 'merge', 'lower_level', true, 'Merge people lowering item levels'),
  row(
    'models' as ManageAction,
    'set_job_models',
    'move_model_to_provider' as ApprovalKind,
    false,
    'Change model assignments for a job',
  ),
  row('undo', undefined, 'lower_level', true, 'Undo a change that raised privacy levels'),
]);

export function getOwnerTapSpec(operation: ManageOperation): OwnerTapOpSpec | null {
  const opName = 'op' in operation ? operation.op : undefined;
  const hit = OWNER_TAP_OPS.find(
    (entry) => entry.action === operation.action && (entry.op === undefined || entry.op === opName),
  );
  if (!hit) return null;
  if (
    operation.action === 'setup' &&
    operation.op === 'set_policy' &&
    operation.policy_prompt === undefined
  ) {
    if (operation.secure_send_mode === 'ask_me_first') return null;
    if (operation.secure_send_mode === 'send_it') return { ...hit, kind: 'switch_to_send_it' };
  }
  if (
    operation.action === 'setup' &&
    operation.op === 'set_limit' &&
    (!operation.limit_name || !requiresOwnerTapToRaise(operation.limit_name))
  ) {
    return null;
  }
  if (
    operation.action === 'privacy' &&
    (operation.op === 'set_item_level' || operation.op === 'set_rule') &&
    operation.level !== undefined &&
    operation.level > LEVEL_PRIVATE
  ) {
    return { ...hit, conditional: true };
  }
  return hit;
}

const TAP_META_KEYS = [
  'op',
  'source',
  'account_id',
  'remove_accounts',
  'output_path',
  'out_dir',
  'conversation_id',
  'folder_id',
  'after',
  'before',
  'top_level_only',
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

export function resolveRequiredTapFromTable(
  operation: ManageOperation,
  limits: Limits,
): GateTapRequirement | null {
  const hit = getOwnerTapSpec(operation);
  if (!hit) return null;
  const raw = operation as unknown as Readonly<Record<string, unknown>>;
  const metadata: Record<string, unknown> = { action: operation.action };
  for (const key of TAP_META_KEYS) {
    if (raw[key] !== undefined) metadata[key] = raw[key];
  }
  const req = (summary: string): GateTapRequirement => ({ kind: hit.kind, summary, metadata });
  if (!hit.conditional) return req(hit.summary);
  if (operation.action === 'setup' && operation.op === 'connect_source') {
    return operation.account_id?.trim() ? null : req(hit.summary);
  }
  if (operation.action === 'setup' && operation.op === 'set_policy') {
    if (operation.policy_prompt !== undefined) return req(hit.summary);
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

export async function resolveImportArchivePath(
  archivePath: string | undefined,
  importRoot: string | undefined,
): Promise<string> {
  if (typeof archivePath !== 'string' || !archivePath.trim()) {
    throw new EngineApiError('bad_request', 'import_archive requires a non-empty archive_path.');
  }
  if (archivePath.includes('\0')) throw new EngineApiError('bad_request', 'Invalid archive path.');
  if (!importRoot?.trim() || !isAbsolute(importRoot)) {
    throw new EngineApiError('bad_request', 'Configured import_root must be an absolute path.');
  }
  const resolveReal = (target: string, message: string) =>
    realpath(target).catch(() => {
      throw new EngineApiError('bad_request', message);
    });
  const realRoot = await resolveReal(importRoot, 'Configured import root path does not exist.');
  const candidate = isAbsolute(archivePath) ? archivePath : resolve(realRoot, archivePath);
  const realTarget = await resolveReal(
    candidate,
    'Archive path does not exist inside import root.',
  );
  const rel = relative(realRoot, realTarget);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new EngineApiError('bad_request', 'Archive path resolves outside import root.');
  }
  return realTarget;
}
