// Approval matching, owner-callback verification, and canonical request keys (Plan 6, R18).
import type { ApprovalPromptRef } from '@olympus/memory-core';
import type { ApprovalRecord } from '../../engine/api-types.ts';
import type { OlympusToolName } from '../tools.ts';
import type { OpenClawApprovalResolutionMeta } from './types.ts';

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const pairs = Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`);
  return `{${pairs.join(',')}}`;
}

export function requestKey(toolName: OlympusToolName, params: unknown): string {
  return `${toolName}:${canonicalJson(asRecord(params))}`;
}

export function extractApproval(value: unknown): ApprovalPromptRef | undefined {
  const rec = asRecord(value);
  const c = asRecord(rec.approval_required ?? rec);
  if (
    typeof c.approval_id === 'string' &&
    typeof c.approval_url === 'string' &&
    typeof c.expires_at === 'number' &&
    typeof c.summary === 'string'
  ) {
    return {
      approval_id: c.approval_id,
      approval_url: c.approval_url,
      expires_at: c.expires_at,
      summary: c.summary,
    };
  }
  return undefined;
}

/** Verifies host-vouched owner metadata on OpenClaw approval callbacks (Fix 2). */
export function isOwnerApprovalResolution(
  meta: OpenClawApprovalResolutionMeta | undefined,
): boolean {
  if (!meta || typeof meta !== 'object') return false;
  if (meta.senderIsOwner !== true) return false;
  if (meta.approvers !== undefined) {
    if (!Array.isArray(meta.approvers) || meta.approvers.length === 0) return false;
    if (meta.approverId !== undefined && !meta.approvers.includes(meta.approverId)) return false;
  }
  return true;
}

export function matchServerApproval(
  toolName: OlympusToolName,
  params: unknown,
  records: readonly ApprovalRecord[],
  nowMs: number,
): ApprovalPromptRef | undefined {
  const args = asRecord(params);
  for (const rec of records) {
    if (rec.status !== 'pending' || rec.expires_at <= nowMs) continue;
    const meta = asRecord(rec.metadata);
    if (typeof meta.tool_name === 'string' && meta.tool_name !== toolName) continue;
    if (toolName === 'olympus_read') {
      const metaIds = Array.isArray(meta.item_ids) ? meta.item_ids : undefined;
      const argIds = Array.isArray(args.item_ids) ? args.item_ids : undefined;
      if (metaIds && argIds && canonicalJson(metaIds) !== canonicalJson(argIds)) continue;
    } else if (toolName === 'olympus_manage') {
      if (typeof meta.action === 'string' && meta.action !== args.action) continue;
      if (typeof meta.op === 'string' && meta.op !== args.op) continue;
      if (typeof meta.item_id === 'string' && meta.item_id !== args.item_id) continue;
    } else if (toolName === 'olympus_answer') {
      if (typeof meta.question === 'string' && meta.question !== args.question) continue;
    }
    return {
      approval_id: rec.approval_id,
      approval_url: '',
      expires_at: rec.expires_at,
      summary: rec.summary,
    };
  }
  return undefined;
}
