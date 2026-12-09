// Content-free audit log (`audit.jsonl`) with size-based rotation and delivery ack tracking (R12, R18).

import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Limits, SurfaceKind } from '@olympus/memory-core';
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

interface PendingDelivery {
  readonly surfaceTokenId: string;
  readonly surface: SurfaceKind;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly itemIds: readonly string[];
  readonly chars: number;
  readonly mode: SecureSendMode;
}

export interface AuditLogger {
  record(entry: SecureAuditEntry): Promise<void>;
  registerDelivery(deliveryId: string, info: PendingDelivery): void;
  acknowledgeDelivery(params: {
    readonly deliveryId: string;
    readonly surfaceTokenId: string;
    readonly ack: DeliveryAckRequest;
    readonly nowMs: number;
  }): Promise<boolean>;
}

async function fileSizeOrZero(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).size;
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return 0;
    throw err;
  }
}

export function createAuditLogger(params: {
  readonly dataDir?: string;
  readonly limits: Limits;
}): AuditLogger {
  const filePath = params.dataDir ? join(params.dataDir, 'audit.jsonl') : null;
  const pendingDeliveries = new Map<string, PendingDelivery>();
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
        currentBytes = await fileSizeOrZero(filePath);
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

  return {
    record,
    registerDelivery(deliveryId, info) {
      pendingDeliveries.set(deliveryId, info);
    },
    async acknowledgeDelivery({ deliveryId, surfaceTokenId, ack, nowMs }) {
      const pending = pendingDeliveries.get(deliveryId);
      if (!pending || pending.surfaceTokenId !== surfaceTokenId) return false;
      pendingDeliveries.delete(deliveryId);
      await record({
        ts: nowMs,
        event: 'delivery_ack',
        item_ids: pending.itemIds,
        chars: pending.chars,
        mode: pending.mode,
        surface: pending.surface,
        surface_token_id: pending.surfaceTokenId,
        session_id: pending.sessionId,
        turn_id: pending.turnId,
        delivery_id: deliveryId,
        status: ack.status,
        parts_sent: ack.parts_sent,
      });
      return true;
    },
  };
}
