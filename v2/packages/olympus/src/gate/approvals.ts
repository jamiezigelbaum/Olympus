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
import { buildApprovalUrl } from '../delivery/format.ts';
import type {
  ApprovalKind,
  ApprovalRecord,
  ApprovalStatus,
  ManageOperation,
  NeedsYouItem,
} from '../engine/api-types.ts';

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  for (const [key, val] of entries) {
    if (val === undefined) {
      continue;
    }
    out[key] = canonicalizeValue(val);
  }
  return out;
}

/** Strips unknown or forged properties from `ReadInput` before hashing or executing. */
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

/** Strips unknown or forged properties from `AnswerInput` before hashing or executing. */
export function sanitizeAnswerInput(input: AnswerInput): AnswerInput {
  const out: AnswerInput = { question: input.question };
  if (Array.isArray(input.item_ids)) out.item_ids = [...input.item_ids];
  if (input.filter !== undefined) out.filter = input.filter;
  if (typeof input.conversation_id === 'string') out.conversation_id = input.conversation_id;
  if (typeof input.deep_read === 'boolean') out.deep_read = input.deep_read;
  if (typeof input.call_id === 'string') out.call_id = input.call_id;
  return out;
}

/**
 * Single request-hash function shared by `read`, `answer`, `manage`, and `checkApproval` (A13 rule 5).
 * Always omits `call_id` so retries and pre-call checks bind to the exact same hash.
 */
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
  const serialized = `${verb}:${JSON.stringify(canonicalizeValue(copy))}`;
  return createHash('sha256').update(serialized).digest('hex');
}

export function callerBindingKey(caller: CallerContext): string {
  return `${caller.surface_token_id}|${caller.session_id}`;
}

interface StoredApproval {
  readonly approval_id: string;
  readonly kind: ApprovalKind;
  status: ApprovalStatus;
  readonly request_hash: string;
  readonly caller_key: string;
  readonly caller_label: string;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly units?: readonly string[];
  readonly created_at: number;
  readonly expires_at: number;
  decided_at: number | null;
  decided_by?: ApprovalDecisionChannel;
  consumed: boolean;
}

function normalizeUnits(units: readonly string[] | undefined): readonly string[] | undefined {
  if (!units || units.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const unit of units) {
    if (typeof unit === 'string' && unit.length > 0 && !seen.has(unit)) {
      seen.add(unit);
      out.push(unit);
    }
  }
  return out.length > 0 ? Object.freeze(out) : undefined;
}

/** Reads the immutable Secure unit list kept on an approval record, if any. */
export function approvedUnitsOf(record: ApprovalRecord): readonly string[] | undefined {
  const raw = record.metadata['units'];
  if (!Array.isArray(raw)) return undefined;
  return normalizeUnits(raw.filter((v): v is string => typeof v === 'string'));
}

function toPublicRecord(rec: StoredApproval): ApprovalRecord {
  return {
    approval_id: rec.approval_id,
    kind: rec.kind,
    status: rec.status,
    request_hash: rec.request_hash,
    caller_label: rec.caller_label,
    summary: rec.summary,
    metadata: rec.metadata,
    created_at: rec.created_at,
    expires_at: rec.expires_at,
    decided_at: rec.decided_at,
    decided_by: rec.decided_by,
  };
}

export interface ApprovalStore {
  getOrCreatePending(params: {
    readonly callerKey: string;
    readonly callerLabel: string;
    readonly requestHash: string;
    readonly kind: ApprovalKind;
    readonly summary: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly units?: readonly string[];
    readonly nowMs: number;
  }): ApprovalRecord;
  findExistingPending(callerKey: string, requestHash: string, nowMs: number): ApprovalRecord | null;
  findApprovedUnconsumed(
    callerKey: string,
    requestHash: string,
    nowMs: number,
  ): ApprovalRecord | null;
  /** Atomically locates and consumes one unconsumed approved record for an executing call. */
  claimApproved(callerKey: string, requestHash: string, nowMs: number): ApprovalRecord | null;
  list(nowMs: number): readonly ApprovalRecord[];
  get(approvalId: string, nowMs: number): ApprovalRecord | null;
  decide(
    approvalId: string,
    decision: 'approve' | 'deny',
    channel: ApprovalDecisionChannel,
    nowMs: number,
  ): ApprovalRecord;
  toPromptRef(record: ApprovalRecord): ApprovalPromptRef;
  listNeedsYou(nowMs: number): readonly NeedsYouItem[];
}

export function createApprovalStore(params: {
  readonly limits: Limits;
  readonly dashboardBaseUrl: string;
}): ApprovalStore {
  const { limits, dashboardBaseUrl } = params;
  const records = new Map<string, StoredApproval>();

  const refreshExpiry = (rec: StoredApproval, nowMs: number): void => {
    if (
      (rec.status === 'pending' || (rec.status === 'approved' && !rec.consumed)) &&
      nowMs >= rec.expires_at
    ) {
      rec.status = 'expired';
    }
  };

  return {
    getOrCreatePending({
      callerKey,
      callerLabel,
      requestHash,
      kind,
      summary,
      metadata,
      units,
      nowMs,
    }) {
      for (const rec of records.values()) {
        refreshExpiry(rec, nowMs);
        if (
          rec.caller_key === callerKey &&
          rec.request_hash === requestHash &&
          rec.status === 'pending'
        ) {
          return toPublicRecord(rec);
        }
      }
      const normalizedUnits = normalizeUnits(units);
      const storedMetadata: Record<string, unknown> = metadata ? { ...metadata } : {};
      if (normalizedUnits !== undefined) {
        storedMetadata['units'] = normalizedUnits;
      }
      const created: StoredApproval = {
        approval_id: `apr_${randomUUID()}`,
        kind,
        status: 'pending',
        request_hash: requestHash,
        caller_key: callerKey,
        caller_label: callerLabel,
        summary,
        metadata: Object.freeze(storedMetadata),
        units: normalizedUnits,
        created_at: nowMs,
        expires_at: nowMs + limits.APPROVAL_EXPIRY_MS,
        decided_at: null,
        consumed: false,
      };
      records.set(created.approval_id, created);
      return toPublicRecord(created);
    },

    findExistingPending(callerKey, requestHash, nowMs) {
      for (const rec of records.values()) {
        refreshExpiry(rec, nowMs);
        if (
          rec.caller_key === callerKey &&
          rec.request_hash === requestHash &&
          rec.status === 'pending'
        ) {
          return toPublicRecord(rec);
        }
      }
      return null;
    },

    findApprovedUnconsumed(callerKey, requestHash, nowMs) {
      for (const rec of records.values()) {
        refreshExpiry(rec, nowMs);
        if (
          rec.caller_key === callerKey &&
          rec.request_hash === requestHash &&
          rec.status === 'approved' &&
          !rec.consumed
        ) {
          return toPublicRecord(rec);
        }
      }
      return null;
    },

    claimApproved(callerKey, requestHash, nowMs) {
      for (const rec of records.values()) {
        refreshExpiry(rec, nowMs);
        if (
          rec.caller_key === callerKey &&
          rec.request_hash === requestHash &&
          rec.status === 'approved' &&
          !rec.consumed
        ) {
          rec.consumed = true;
          return toPublicRecord(rec);
        }
      }
      return null;
    },

    list(nowMs) {
      const out: ApprovalRecord[] = [];
      for (const rec of records.values()) {
        refreshExpiry(rec, nowMs);
        out.push(toPublicRecord(rec));
      }
      return out;
    },

    get(approvalId, nowMs) {
      const rec = records.get(approvalId);
      if (!rec) {
        return null;
      }
      refreshExpiry(rec, nowMs);
      return toPublicRecord(rec);
    },

    decide(approvalId, decision, channel, nowMs) {
      const rec = records.get(approvalId);
      if (!rec) {
        throw new EngineApiError('not_found', 'Approval request not found.');
      }
      refreshExpiry(rec, nowMs);
      if (rec.status === 'expired') {
        throw new EngineApiError('bad_request', 'Approval request has expired.');
      }
      if (rec.status !== 'pending') {
        throw new EngineApiError('bad_request', `Approval request is already ${rec.status}.`);
      }
      rec.status = decision === 'approve' ? 'approved' : 'denied';
      rec.decided_at = nowMs;
      rec.decided_by = channel;
      return toPublicRecord(rec);
    },

    toPromptRef(record) {
      return {
        approval_id: record.approval_id,
        approval_url: buildApprovalUrl(dashboardBaseUrl, record.approval_id),
        expires_at: record.expires_at,
        summary: record.summary,
      };
    },

    listNeedsYou(nowMs) {
      const items: NeedsYouItem[] = [];
      for (const rec of records.values()) {
        refreshExpiry(rec, nowMs);
        if (rec.status !== 'pending') {
          continue;
        }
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
  };
}
