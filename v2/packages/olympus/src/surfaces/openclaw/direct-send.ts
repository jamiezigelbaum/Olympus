// Host-side durable direct send for OpenClaw (Plan 6, R18, P8, P11).
// Posts strictly to handoff.owner_target from policy.json — never deliveryContext.to or tool args.

import type { DirectSendHandoff, DirectSendReceipt, SurfaceDeliveryAckInput } from '@olympus/memory-core';
import type { DurableSendPayload } from 'openclaw/plugin-sdk/channel-outbound';
import type { OpenClawDurableSend } from './types.ts';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

export interface ParsedOwnerTarget { readonly channel: string; readonly to: string; }

export function parseOwnerTarget(ownerTarget: string): ParsedOwnerTarget {
  if (typeof ownerTarget !== 'string' || CONTROL_CHARS_RE.test(ownerTarget)) throw new Error('Invalid owner target.');
  const sep = ownerTarget.indexOf(':');
  if (sep <= 0 || sep === ownerTarget.length - 1) throw new Error('Invalid owner target format.');
  const channel = ownerTarget.slice(0, sep).trim().toLowerCase();
  const to = ownerTarget.slice(sep + 1).trim();
  if (!CHANNEL_NAME_RE.test(channel) || to.length === 0) throw new Error('Invalid owner target channel or recipient.');
  return { channel, to };
}

async function loadOpenClawDurableSend(): Promise<OpenClawDurableSend> {
  const sdk = await import('openclaw/plugin-sdk/channel-outbound');
  if (typeof sdk.sendDurableMessageBatch !== 'function') throw new Error('OpenClaw durable outbound SDK unavailable.');
  return sdk.sendDurableMessageBatch;
}

function buildPayloads(handoff: DirectSendHandoff): readonly DurableSendPayload[] {
  if (handoff.mode === 'text_attachment' && handoff.attachment) {
    const header = handoff.parts[0]?.text;
    return [{
      ...(header ? { text: header } : {}),
      attachments: [{ filename: handoff.attachment.filename, mimeType: handoff.attachment.mime_type, content: handoff.attachment.content }],
    }];
  }
  return [...handoff.parts].sort((a, b) => a.index - b.index).map((p) => ({ text: p.text }));
}

export type DirectSendExecutionResult =
  | { readonly ok: true; readonly receipt: DirectSendReceipt }
  | { readonly ok: false; readonly error: string };

export interface DirectSendDeps {
  readonly openClawConfig: unknown;
  readonly sendDurableMessageBatch?: OpenClawDurableSend;
  readonly acknowledgeDirectSend: (input: SurfaceDeliveryAckInput) => Promise<{ readonly acknowledged: true }>;
}

export async function executeDirectSend(handoff: DirectSendHandoff, deps: DirectSendDeps): Promise<DirectSendExecutionResult> {
  const safeAck = async (input: SurfaceDeliveryAckInput): Promise<void> => {
    try { await deps.acknowledgeDirectSend(input); } catch { /* never leak content on ack failure */ }
  };

  let target: ParsedOwnerTarget;
  try { target = parseOwnerTarget(handoff.owner_target); } catch {
    await safeAck({ delivery_id: handoff.delivery_id, status: 'failed', error: 'invalid_owner_target' });
    return { ok: false, error: 'Direct send failed: invalid owner target.' };
  }

  const payloads = buildPayloads(handoff);
  if (payloads.length === 0) {
    await safeAck({ delivery_id: handoff.delivery_id, status: 'failed', error: 'empty_direct_send_payload' });
    return { ok: false, error: 'Direct send failed: no content to deliver.' };
  }

  let sent = false;
  try {
    const send = deps.sendDurableMessageBatch ?? (await loadOpenClawDurableSend());
    const outcome = await send({ cfg: deps.openClawConfig, channel: target.channel, to: target.to, payloads, durability: 'required', bestEffort: false });
    sent = outcome.status === 'sent';
  } catch { sent = false; }

  if (!sent) {
    await safeAck({ delivery_id: handoff.delivery_id, status: 'failed', error: 'direct_send_failed' });
    return { ok: false, error: 'Direct send to the owner chat failed.' };
  }
  await safeAck({ delivery_id: handoff.delivery_id, status: 'sent', parts_sent: handoff.receipt.parts });
  return { ok: true, receipt: { sent: true, chars: handoff.receipt.chars, parts: handoff.receipt.parts } };
}
