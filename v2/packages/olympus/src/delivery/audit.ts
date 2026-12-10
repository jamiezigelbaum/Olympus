// Content-free audit log (`audit.jsonl`) with no-follow opens, size rotation, and post-send delivery acks (R12, R18, A46).

import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  CallerContext,
  DirectSendReceipt,
  Limits,
  ReadResult,
  SurfaceKind,
} from '@olympus/memory-core';
import { EngineApiError, type SecureSendMode } from '../contracts.ts';
import type {
  DeliveryAckRefusalCode,
  DeliveryAckRequest,
  DeliveryAckResponse,
} from '../engine/api-types.ts';
import { confirmDirectSendResult } from './direct-send.ts';

export interface SecureAuditEntry {
  readonly ts: number;
  readonly event: 'secure_read' | 'secure_direct_send' | 'secure_answer' | 'delivery_ack';
  readonly item_ids: readonly string[];
  readonly chars: number;
  readonly mode: SecureSendMode;
  readonly surface: SurfaceKind;
  readonly surface_token_id: string;
  readonly session_id: string;
  readonly turn_id: string | null;
  readonly delivery_id?: string;
  readonly status?: 'handed_off' | 'sent' | 'failed' | 'not_confirmed';
  readonly parts_sent?: number;
}

export type AuditCallerMeta = Pick<
  CallerContext,
  'surface' | 'surface_token_id' | 'session_id' | 'turn_id'
>;

export interface PendingDelivery {
  readonly caller: AuditCallerMeta;
  readonly itemIds: readonly string[];
  readonly mode: SecureSendMode;
  readonly createdAt: number;
  readonly reply: ReadResult;
  readonly receipt: DirectSendReceipt;
  readonly includeSecureMarker?: boolean;
}

export type AuditLogger = ReturnType<typeof createAuditLogger>;

const OWNER_ONLY_FILE_MODE = 0o600; // number-ok: POSIX owner-only file mode (rw-------)
const AUDIT_OPEN_FLAGS =
  constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
const NON_REGULAR_ERRNOS = new Set(['ELOOP', 'EISDIR', 'ENOTDIR', 'ENXIO']);

export const nonRegularGateFileError = (): EngineApiError =>
  new EngineApiError('forbidden', 'Gate state file must be a regular file.', {
    reason: 'non_regular_file',
  });

/** Opens `filePath` with `O_NOFOLLOW` and verifies it is a regular file; returns null on ENOENT when allowed. */
export function openRegularFileSync(
  filePath: string,
  flags: number,
  allowMissing = false,
): { readonly fd: number; readonly size: number } | null {
  let fd: number;
  try {
    fd = openSync(filePath, flags | constants.O_NOFOLLOW, OWNER_ONLY_FILE_MODE);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (allowMissing && code === 'ENOENT') return null;
    if (typeof code === 'string' && NON_REGULAR_ERRNOS.has(code)) throw nonRegularGateFileError();
    throw err;
  }
  const st = fstatSync(fd);
  if (!st.isFile()) {
    closeSync(fd);
    throw nonRegularGateFileError();
  }
  return { fd, size: st.size };
}

const ackRefusal = (
  code: 'not_found' | 'forbidden' | 'bad_request',
  reason: DeliveryAckRefusalCode,
  message: string,
): EngineApiError => new EngineApiError(code, message, { reason });

export function createAuditLogger(params: { readonly dataDir?: string; readonly limits: Limits }) {
  const filePath = params.dataDir ? join(params.dataDir, 'audit.jsonl') : null;
  const pending = new Map<string, PendingDelivery>();
  let failedCount = 0;
  let dirReady = false;

  const appendEntry = (entry: SecureAuditEntry): void => {
    if (!filePath) return;
    if (!dirReady) {
      mkdirSync(dirname(filePath), { recursive: true });
      dirReady = true;
    }
    const line = `${JSON.stringify(entry)}\n`;
    const incoming = Buffer.byteLength(line, 'utf8');
    let opened = openRegularFileSync(filePath, AUDIT_OPEN_FLAGS)!;
    if (opened.size > 0 && opened.size + incoming > params.limits.AUDIT_LOG_MAX_BYTES) {
      closeSync(opened.fd);
      renameSync(filePath, `${filePath}.1`);
      opened = openRegularFileSync(filePath, AUDIT_OPEN_FLAGS)!;
    }
    try {
      writeSync(opened.fd, line, undefined, 'utf8');
    } finally {
      closeSync(opened.fd);
    }
  };

  const endDelivery = (
    deliveryId: string,
    info: PendingDelivery,
    status: 'sent' | 'failed' | 'not_confirmed',
    nowMs: number,
    partsSent?: number,
  ): void => {
    pending.delete(deliveryId);
    if (status !== 'sent') failedCount += 1;
    const { surface, surface_token_id, session_id, turn_id } = info.caller;
    appendEntry({
      ts: nowMs,
      event: 'delivery_ack',
      item_ids: info.itemIds,
      chars: info.receipt.chars,
      mode: info.mode,
      surface,
      surface_token_id,
      session_id,
      turn_id: turn_id ?? null,
      delivery_id: deliveryId,
      status,
      parts_sent: partsSent,
    });
  };

  const expireDeliveries = (nowMs: number): void => {
    if (pending.size === 0) return;
    const windowMs = params.limits.TURN_FALLBACK_WINDOW_MS;
    for (const [id, info] of Array.from(pending.entries())) {
      if (nowMs >= info.createdAt + windowMs) endDelivery(id, info, 'not_confirmed', nowMs);
    }
  };

  return {
    record: async (entry: SecureAuditEntry): Promise<void> => appendEntry(entry),
    registerDelivery: (id: string, info: PendingDelivery): void => void pending.set(id, info),
    expireDeliveries,
    async acknowledgeDelivery(p: {
      readonly deliveryId: string;
      readonly surfaceTokenId: string;
      readonly ack: DeliveryAckRequest;
      readonly nowMs: number;
    }): Promise<DeliveryAckResponse> {
      const info = pending.get(p.deliveryId);
      if (!info) {
        expireDeliveries(p.nowMs);
        throw ackRefusal('not_found', 'unknown_delivery', 'Pending delivery not found.');
      }
      if (info.caller.surface_token_id !== p.surfaceTokenId) {
        throw ackRefusal('forbidden', 'caller_mismatch', 'Delivery belongs to another token.');
      }
      const expired = p.nowMs >= info.createdAt + params.limits.TURN_FALLBACK_WINDOW_MS;
      endDelivery(
        p.deliveryId,
        info,
        expired ? 'not_confirmed' : p.ack.status,
        p.nowMs,
        expired ? undefined : p.ack.parts_sent,
      );
      expireDeliveries(p.nowMs);
      if (expired) {
        throw ackRefusal('bad_request', 'expired', 'Delivery acknowledgement window has expired.');
      }
      return {
        acknowledged: true,
        result:
          p.ack.status === 'sent'
            ? confirmDirectSendResult(info.reply, info.receipt, info.includeSecureMarker)
            : info.reply,
      };
    },
    counts(nowMs?: number) {
      if (nowMs !== undefined) expireDeliveries(nowMs);
      return { pending: pending.size, failed: failedCount };
    },
  };
}
