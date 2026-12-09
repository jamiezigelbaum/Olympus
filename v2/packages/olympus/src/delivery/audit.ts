// Content-free audit log (`audit.jsonl`) with size-based rotation and delivery ack tracking (R12, R18).

import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CallerContext, Limits, SurfaceKind } from '@olympus/memory-core';
import type { SecureSendMode } from '../contracts.ts';
import type { DeliveryAckRequest } from '../engine/api-types.ts';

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
  readonly status?: 'sent' | 'failed';
  readonly parts_sent?: number;
}

export interface PendingDelivery {
  readonly surfaceTokenId: string;
  readonly surface: SurfaceKind;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly itemIds: readonly string[];
  readonly chars: number;
  readonly mode: SecureSendMode;
  readonly createdAt?: number;
}

export interface FailedDeliveryRef {
  readonly deliveryId: string;
  readonly itemIds: readonly string[];
}

export type AuditLogger = ReturnType<typeof createAuditLogger>;

export function createAuditLogger(params: { readonly dataDir?: string; readonly limits: Limits }) {
  const filePath = params.dataDir ? join(params.dataDir, 'audit.jsonl') : null;
  const pending = new Map<string, PendingDelivery>();
  const unnotifiedFailed: FailedDeliveryRef[] = [];
  let failedCount = 0;
  let dirReady = false;
  let currentBytes: number | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const record = async (entry: SecureAuditEntry): Promise<void> => {
    if (!filePath) return;
    const line = `${JSON.stringify(entry)}\n`;
    const incoming = Buffer.byteLength(line, 'utf8');
    const run = async (): Promise<void> => {
      if (!dirReady) {
        await mkdir(dirname(filePath), { recursive: true });
        dirReady = true;
      }
      if (currentBytes === null) {
        currentBytes = await stat(filePath).then(
          (s) => s.size,
          (err: { code?: unknown }) => {
            if (err?.code === 'ENOENT') return 0;
            throw err;
          },
        );
      }
      if (currentBytes > 0 && currentBytes + incoming > params.limits.AUDIT_LOG_MAX_BYTES) {
        await rename(filePath, `${filePath}.1`);
        currentBytes = 0;
      }
      await appendFile(filePath, line, 'utf8');
      currentBytes += incoming;
    };
    writeChain = writeChain.then(run, run);
    await writeChain;
  };

  /** Single path that ends any pending delivery; every non-sent ending stays until noticed. */
  const endDelivery = async (
    deliveryId: string,
    status: 'sent' | 'failed',
    nowMs: number,
    partsSent?: number,
  ): Promise<boolean> => {
    const info = pending.get(deliveryId);
    if (!info) return false;
    pending.delete(deliveryId);
    if (status !== 'sent') {
      failedCount += 1;
      unnotifiedFailed.push({ deliveryId, itemIds: info.itemIds });
    }
    await record({
      ts: nowMs,
      event: 'delivery_ack',
      item_ids: info.itemIds,
      chars: info.chars,
      mode: info.mode,
      surface: info.surface,
      surface_token_id: info.surfaceTokenId,
      session_id: info.sessionId,
      turn_id: info.turnId,
      delivery_id: deliveryId,
      status,
      parts_sent: partsSent,
    });
    return true;
  };

  return {
    record,
    registerDelivery: (id: string, info: PendingDelivery): void => void pending.set(id, info),
    async acknowledgeDelivery(p: {
      readonly deliveryId: string;
      readonly surfaceTokenId: string;
      readonly ack: DeliveryAckRequest;
      readonly nowMs: number;
    }): Promise<boolean> {
      const info = pending.get(p.deliveryId);
      if (!info || info.surfaceTokenId !== p.surfaceTokenId) return false;
      return endDelivery(p.deliveryId, p.ack.status, p.nowMs, p.ack.parts_sent);
    },
    async takeFailedDeliveries(
      c: CallerContext,
      nowMs: number,
    ): Promise<readonly FailedDeliveryRef[]> {
      const curTurn = c.turn_id ?? null;
      for (const [id, info] of Array.from(pending.entries())) {
        const sameTurn =
          info.surfaceTokenId === c.surface_token_id &&
          info.sessionId === c.session_id &&
          info.turnId === curTurn &&
          (info.turnId !== null ||
            info.createdAt === undefined ||
            nowMs < info.createdAt + params.limits.TURN_FALLBACK_WINDOW_MS);
        if (!sameTurn) await endDelivery(id, 'failed', nowMs);
      }
      return unnotifiedFailed.splice(0);
    },
    counts: () => ({ pending: pending.size, failed: failedCount }),
  };
}
