// Canonical request hashing and single-use, hash-and-caller-bound approval store (Plan 6, R18, A13).

import { createHash, randomUUID } from 'node:crypto';
import type {
  AnswerInput,
  ApprovalDecisionChannel,
  ApprovalPromptRef,
  CallerContext,
  Limits,
  ReadInput,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import { buildApprovalUrl } from '../delivery/index.ts';
import type {
  ApprovalKind,
  ApprovalRecord,
  ApprovalStatus,
  ManageOperation,
  NeedsYouItem,
} from '../engine/api-types.ts';

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (v !== undefined) out[k] = canonicalize(v);
  }
  return out;
}

export function sanitizeReadInput(input: ReadInput): ReadInput {
  const out: ReadInput = {};
  if (Array.isArray(input.item_ids)) out.item_ids = [...input.item_ids];
  if (typeof input.conversation_id === 'string') out.conversation_id = input.conversation_id;
  if (typeof input.last_n === 'number') out.last_n = input.last_n;
  if (input.filter !== undefined) out.filter = input.filter;
  if (input.order === 'newest_first' || input.order === 'oldest_first') out.order = input.order;
  if (typeof input.cursor === 'string') out.cursor = input.cursor;
  if (input.span !== undefined) out.span = input.span;
  if (typeof input.send_to_owner === 'boolean') out.send_to_owner = input.send_to_owner;
  if (typeof input.call_id === 'string') out.call_id = input.call_id;
  return out;
}

export function sanitizeAnswerInput(input: AnswerInput): AnswerInput {
  const out: AnswerInput = { question: input.question };
  if (Array.isArray(input.item_ids)) out.item_ids = [...input.item_ids];
  if (input.filter !== undefined) out.filter = input.filter;
  if (typeof input.conversation_id === 'string') out.conversation_id = input.conversation_id;
  if (typeof input.deep_read === 'boolean') out.deep_read = input.deep_read;
  if (typeof input.call_id === 'string') out.call_id = input.call_id;
  return out;
}

export function hashGateRequest(
  verb: 'read' | 'answer' | 'manage' | 'owner_rule',
  payload: ReadInput | AnswerInput | ManageOperation | Readonly<Record<string, unknown>>,
): string {
  const normalized =
    verb === 'read'
      ? sanitizeReadInput(payload as ReadInput)
      : verb === 'answer'
        ? sanitizeAnswerInput(payload as AnswerInput)
        : payload;
  const copy = { ...(normalized as Record<string, unknown>) };
  delete copy['call_id'];
  return createHash('sha256')
    .update(`${verb}:${JSON.stringify(canonicalize(copy))}`)
    .digest('hex');
}

export const callerBindingKey = (c: CallerContext): string =>
  `${c.surface_token_id}|${c.session_id}`;

interface StoredApproval extends ApprovalRecord {
  status: ApprovalStatus;
  readonly bucket_key: string;
  decided_at: number | null;
  decided_by?: ApprovalDecisionChannel;
  consumed: boolean;
}

function normalizeUnits(units: readonly string[] | undefined): readonly string[] | undefined {
  if (!units || units.length === 0) return undefined;
  const out = Array.from(new Set(units.filter((u) => typeof u === 'string' && u.length > 0)));
  return out.length > 0 ? Object.freeze(out) : undefined;
}

export function approvedUnitsOf(record: ApprovalRecord): readonly string[] | undefined {
  const raw = record.metadata['units'];
  return Array.isArray(raw)
    ? normalizeUnits(raw.filter((v): v is string => typeof v === 'string'))
    : undefined;
}

const toPublic = ({ bucket_key: _, consumed: _c, ...pub }: StoredApproval): ApprovalRecord => pub;

export type ApprovalStore = ReturnType<typeof createApprovalStore>;

export function createApprovalStore(params: {
  readonly limits: Limits;
  readonly dashboardBaseUrl: string;
}) {
  const { limits, dashboardBaseUrl } = params;
  const records = new Map<string, StoredApproval>();
  const byCallerHash = new Map<string, StoredApproval[]>();
  let nextExpiryMs = Number.POSITIVE_INFINITY;

  const pruneExpired = (nowMs: number): void => {
    if (nowMs < nextExpiryMs) return;
    let minExp = Number.POSITIVE_INFINITY;
    for (const [id, rec] of records) {
      if (nowMs >= rec.expires_at) {
        records.delete(id);
        const bucket = byCallerHash.get(rec.bucket_key);
        if (bucket) {
          const kept = bucket.filter((e) => e.approval_id !== id);
          if (kept.length === 0) byCallerHash.delete(rec.bucket_key);
          else byCallerHash.set(rec.bucket_key, kept);
        }
      } else if (rec.expires_at < minExp) {
        minExp = rec.expires_at;
      }
    }
    nextExpiryMs = minExp;
  };

  const find = (
    callerKey: string,
    requestHash: string,
    nowMs: number,
    match: (rec: StoredApproval) => boolean,
  ): StoredApproval | null => {
    pruneExpired(nowMs);
    return byCallerHash.get(`${callerKey}\0${requestHash}`)?.find(match) ?? null;
  };

  return {
    getOrCreatePending(p: {
      readonly callerKey: string;
      readonly callerLabel: string;
      readonly requestHash: string;
      readonly kind: ApprovalKind;
      readonly summary: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
      readonly units?: readonly string[];
      readonly nowMs: number;
    }): ApprovalRecord {
      const existing = find(p.callerKey, p.requestHash, p.nowMs, (r) => r.status === 'pending');
      if (existing) return toPublic(existing);
      const units = normalizeUnits(p.units);
      const metadata: Record<string, unknown> = p.metadata ? { ...p.metadata } : {};
      if (units !== undefined) metadata['units'] = units;
      const bucketKey = `${p.callerKey}\0${p.requestHash}`;
      const created: StoredApproval = {
        approval_id: `apr_${randomUUID()}`,
        kind: p.kind,
        status: 'pending',
        request_hash: p.requestHash,
        bucket_key: bucketKey,
        caller_label: p.callerLabel,
        summary: p.summary,
        metadata: Object.freeze(metadata),
        created_at: p.nowMs,
        expires_at: p.nowMs + limits.APPROVAL_EXPIRY_MS,
        decided_at: null,
        consumed: false,
      };
      records.set(created.approval_id, created);
      const bucket = byCallerHash.get(bucketKey);
      if (bucket) bucket.push(created);
      else byCallerHash.set(bucketKey, [created]);
      if (created.expires_at < nextExpiryMs) nextExpiryMs = created.expires_at;
      return toPublic(created);
    },
    findExistingPending(
      callerKey: string,
      requestHash: string,
      nowMs: number,
    ): ApprovalRecord | null {
      const rec = find(callerKey, requestHash, nowMs, (r) => r.status === 'pending');
      return rec ? toPublic(rec) : null;
    },
    findApprovedUnconsumed(
      callerKey: string,
      requestHash: string,
      nowMs: number,
    ): ApprovalRecord | null {
      const rec = find(
        callerKey,
        requestHash,
        nowMs,
        (r) => r.status === 'approved' && !r.consumed,
      );
      return rec ? toPublic(rec) : null;
    },
    claimApproved(callerKey: string, requestHash: string, nowMs: number): ApprovalRecord | null {
      const rec = find(
        callerKey,
        requestHash,
        nowMs,
        (r) => r.status === 'approved' && !r.consumed,
      );
      if (!rec) return null;
      rec.consumed = true;
      return toPublic(rec);
    },
    list(nowMs: number): readonly ApprovalRecord[] {
      pruneExpired(nowMs);
      return Array.from(records.values(), toPublic);
    },
    get(approvalId: string, nowMs: number): ApprovalRecord | null {
      pruneExpired(nowMs);
      const rec = records.get(approvalId);
      return rec ? toPublic(rec) : null;
    },
    decide(
      approvalId: string,
      decision: 'approve' | 'deny',
      channel: ApprovalDecisionChannel,
      nowMs: number,
    ): ApprovalRecord {
      pruneExpired(nowMs);
      const rec = records.get(approvalId);
      if (!rec) throw new EngineApiError('not_found', 'Approval request not found.');
      if (rec.status !== 'pending') {
        throw new EngineApiError('bad_request', `Approval request is already ${rec.status}.`);
      }
      rec.status = decision === 'approve' ? 'approved' : 'denied';
      rec.decided_at = nowMs;
      rec.decided_by = channel;
      return toPublic(rec);
    },
    toPromptRef: (record: ApprovalRecord): ApprovalPromptRef => ({
      approval_id: record.approval_id,
      approval_url: buildApprovalUrl(dashboardBaseUrl, record.approval_id),
      expires_at: record.expires_at,
      summary: record.summary,
    }),
    listNeedsYou(nowMs: number): readonly NeedsYouItem[] {
      pruneExpired(nowMs);
      const items: NeedsYouItem[] = [];
      for (const rec of records.values()) {
        if (rec.status !== 'pending') continue;
        items.push({
          id: `needs_${rec.approval_id}`,
          kind: 'pending_approval',
          title: rec.summary,
          detail: `Requested by ${rec.caller_label}`,
          action_label: 'Review',
          target_id: rec.approval_id,
        });
      }
      return items;
    },
    count(nowMs: number): number {
      pruneExpired(nowMs);
      return records.size;
    },
  };
}
