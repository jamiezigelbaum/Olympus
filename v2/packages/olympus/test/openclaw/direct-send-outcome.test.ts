// Class door: registered olympus_read over loopback HTTP with the real Gate and store.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ReadResult } from '@olympus/memory-core';
import { expect, test } from '../../../../testkit.ts';
import {
  ENGINE_V1_ROUTES,
  type DeliveryAckRequest,
  type DeliveryAckResponse,
  type EngineReadResult,
  type VerbReadRequest,
} from '../../src/engine/api-types.ts';
import { EngineApiError } from '../../src/contracts.ts';
import { createOpenClawPlugin } from '../../src/surfaces/openclaw/index.ts';
import { done, limits, owner, required, withGate } from '../gate/must-hold/fixture.ts';
import { startFakeEngine } from './fake-engine.ts';
import { createCodexRuntimeHost, OWNER_DM_CTX } from './openclaw-test-host.ts';

const sendCases = [
  'accepted',
  'refused',
  'partly accepted',
  'sender throws',
  'acknowledgement unavailable',
  'never acknowledged before expiry',
] as const;

function draw<T>(values: readonly T[], seed: string) {
  const rank = (value: T) => createHash('sha256').update(seed).update(String(value)).digest('hex');
  return [...values].sort((a, b) => rank(a).localeCompare(rank(b)));
}

function modelFields(result: unknown) {
  if (!result || typeof result !== 'object') return null;
  const { status, ...fields } = result as ReadResult & { status?: unknown };
  return JSON.parse(JSON.stringify(fields));
}

test('must-hold: the model learns the direct-send outcome only after acknowledgement', async () => {
  await withGate({ requireRealVerbs: true }, async (fixture) => {
    let now = 1;
    const { gate, status } = fixture.makeGateBundle(() => now);
    const paragraph = 'o'.repeat(Math.ceil(limits.DIRECT_SEND_PART_MAX_CHARS / 2));
    const document = await fixture.put('Orchard notes', paragraph);
    const appendix = await fixture.put('Orchard appendix', paragraph);
    const plain = await fixture.put('Other notes', 'Unrelated orchard notes');
    const sentIds = [document.item_id, appendix.item_id];
    const input = { item_ids: sentIds, send_to_owner: true };
    const plainRead = { item_ids: [plain.item_id] };
    const refusal = async (caller: ReturnType<typeof owner>, deliveryId: string) => {
      try {
        await gate.acknowledgeDelivery(caller, deliveryId, { status: 'sent' });
        return 'accepted';
      } catch (error) {
        return error instanceof EngineApiError ? error.detail?.reason : undefined;
      }
    };
    const window = limits.TURN_FALLBACK_WINDOW_MS;
    const problems: Record<string, unknown> = {};

    for (const ending of draw(sendCases, 'handoff outcome order')) {
      const sessionId = `owner/${ending}`;
      const runId = `send/${ending}`;
      const ctx = { ...OWNER_DM_CTX, sessionId, runId };
      let captured: EngineReadResult | undefined;
      let sentCaller: ReturnType<typeof owner> | undefined;
      let acknowledgement: DeliveryAckResponse | undefined;
      let observedAck: DeliveryAckRequest | undefined;
      let handoffStillPending = false;
      let wrongToken: unknown;
      let unknownId: unknown;
      let lateAck: unknown;
      let attemptedParts = 0;
      const unrelated: ReadResult[] = [];
      const before = status();
      const engine = await startFakeEngine({
        async reply(request, response) {
          if (request.path === ENGINE_V1_ROUTES.verbRead) {
            const { input, turn } = request.body as VerbReadRequest;
            sentCaller = owner(turn);
            captured = done(await gate.read(sentCaller, input));
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify(captured));
            return true;
          }
          const handoff = captured?.direct_send_handoff;
          if (!handoff) return false;
          const ackPath = ENGINE_V1_ROUTES.deliveryAck.replace(
            ':delivery_id',
            encodeURIComponent(handoff.delivery_id),
          );
          if (request.path !== ackPath) return false;
          observedAck = request.body as DeliveryAckRequest;
          response.setHeader('content-type', 'application/json');
          try {
            if (
              ending === 'acknowledgement unavailable' ||
              ending === 'never acknowledged before expiry'
            ) {
              throw new Error('Offline engine');
            }
            acknowledgement = await gate.acknowledgeDelivery(
              required(sentCaller),
              handoff.delivery_id,
              observedAck,
            );
            response.end(JSON.stringify(acknowledgement));
          } catch (error) {
            lateAck = error instanceof EngineApiError ? error.detail?.reason : undefined;
            response.statusCode = 500;
            response.end(JSON.stringify({ error: { code: 'internal_error', message: 'No ack' } }));
          }
          return true;
        },
      });
      try {
        const host = createCodexRuntimeHost();
        createOpenClawPlugin({
          baseUrl: engine.baseUrl,
          async sendDurableMessageBatch({ payloads }) {
            attemptedParts = payloads.length;
            const interleavings = ['same session, new turn', 'other session'];
            for (const turn_id of draw(interleavings, ending)) {
              const caller = owner({
                session_id: turn_id === 'other session' ? 'second owner session' : sessionId,
                turn_id,
              });
              unrelated.push(done(await gate.read(caller, plainRead)));
              const other = done(await gate.read(caller, { ...plainRead, send_to_owner: true }));
              const otherHandoff = required(other.direct_send_handoff);
              await gate.acknowledgeDelivery(caller, otherHandoff.delivery_id, {
                status: 'sent',
                parts_sent: otherHandoff.parts.length,
              });
            }
            const caller = required(sentCaller);
            const id = required(captured?.direct_send_handoff).delivery_id;
            const otherToken = {
              ...caller,
              token: { ...caller.token, id: 'other registered host' },
            };
            wrongToken = await refusal(otherToken, id);
            unknownId = await refusal(caller, 'unknown fixture delivery');
            handoffStillPending = status().pending_deliveries === 1;
            if (ending === 'sender throws') throw new Error('Synthetic send failure');
            if (ending === 'refused') {
              return { status: 'failed', error: 'Host refused', stage: 'queue' };
            }
            const partial = ending === 'partly accepted';
            const receipt = { platformMessageIds: [], parts: [], sentAt: now };
            const payloadOutcomes = payloads.map((_payload, index) => {
              if (!partial || index === 0) return { index, status: 'sent' as const, results: [] };
              return {
                index,
                status: 'failed' as const,
                sentBeforeError: false,
                stage: 'queue' as const,
                error: 'Host refused the second part',
              };
            });
            if (partial) {
              return {
                status: 'partial_failed',
                error: 'Host refused the second part',
                sentBeforeError: true,
                receipt,
                results: [],
                payloadOutcomes,
              };
            }
            return { status: 'sent', receipt, results: [], payloadOutcomes };
          },
        }).register(host.api);
        await host.startServices();
        const result = await host.executeTool('olympus_read', input, ctx);

        const read = required(captured);
        const { direct_send_handoff: handoff, ...readWithoutHandoff } = read;
        const id = required(handoff).delivery_id;
        const modelText = required(result.content[0]?.text);
        let model: unknown;
        try {
          model = JSON.parse(modelText);
        } catch {
          model = null;
        }
        const ackResult = acknowledgement?.result;
        const accepted = ending === 'accepted';
        const expectedReason = accepted ? 'sent_to_owner' : 'send_not_confirmed';
        const expectedAckStatus =
          ending === 'refused' || ending === 'partly accepted' || ending === 'sender throws'
            ? 'failed'
            : 'sent';
        const pending = status().pending_deliveries;
        const pendingUntilTimeout =
          ending === 'acknowledgement unavailable' || ending === 'never acknowledged before expiry';
        const followUp = owner({ session_id: sessionId, turn_id: 'follow-up' });
        const otherFollowUp = owner({
          session_id: 'second owner session',
          turn_id: 'follow-up',
        });
        unrelated.push(done(await gate.read(followUp, plainRead)));
        if (pendingUntilTimeout) {
          now += window - 1;
          unrelated.push(done(await gate.read(otherFollowUp, plainRead)));
        }
        const pendingBeforeWindow = status().pending_deliveries;
        now += 2;
        if (ending === 'never acknowledged before expiry') {
          lateAck = await refusal(required(sentCaller), id);
        }
        unrelated.push(done(await gate.read(followUp, plainRead)));
        unrelated.push(done(await gate.read(otherFollowUp, plainRead)));
        const after = status();
        const repeatedAck = await refusal(required(sentCaller), id);
        const audit = (await readFile(join(fixture.dataDir, 'audit.jsonl'), 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.delivery_id === id);
        const readSaysPending =
          read.direct_send === undefined &&
          !Object.hasOwn(required(handoff), 'receipt') &&
          read.items.length === sentIds.length &&
          read.items.every(
            (item) => item.text === null && item.omitted_reason === 'send_not_confirmed',
          );
        const modelReply = model as ReadResult | null;
        const observed = {
          handoffStillPending,
          wrongToken,
          unknownId,
          lateAck,
          repeatedAckAccepted: repeatedAck === 'accepted',
          attemptedParts,
          readSaysPending,
          ackStatus: observedAck?.status,
          partsAcknowledged: observedAck?.parts_sent,
          ackTook: acknowledgement?.acknowledged === true,
          ackReturnedKeptReply:
            (ackResult !== undefined) === (accepted || expectedAckStatus === 'failed'),
          replyUnchanged: isDeepStrictEqual(
            modelFields(model),
            modelFields(ackResult ?? readWithoutHandoff),
          ),
          itemIds: modelReply?.items?.map((row) => row.item_id),
          reasons: modelReply?.items?.map((row) => row.omitted_reason),
          text: modelReply?.items?.map((row) => row.text),
          receipt: modelReply?.direct_send,
          bodyLeaked: modelText.includes(paragraph),
          laterMentionsDelivery: unrelated.some((reply) => {
            const text = JSON.stringify(reply);
            return text.includes(id) || sentIds.some((itemId) => text.includes(itemId));
          }),
          pending,
          pendingBeforeWindow,
          pendingAfterWindow: after.pending_deliveries,
          failedCount: after.failed_deliveries - before.failed_deliveries,
          auditLines: audit.length,
          auditClaimedSent: audit.some((entry) => entry.status === 'sent'),
          auditFirstClaimedSent: audit[0]?.status === 'sent',
        };
        const expected = {
          handoffStillPending: true,
          wrongToken: 'caller_mismatch',
          unknownId: 'unknown_delivery',
          lateAck: ending === 'never acknowledged before expiry' ? 'expired' : undefined,
          repeatedAckAccepted: false,
          attemptedParts: sentIds.length,
          readSaysPending: true,
          ackStatus: expectedAckStatus,
          partsAcknowledged:
            ending === 'partly accepted' ? 1 : expectedAckStatus === 'sent' ? sentIds.length : 0,
          ackTook: accepted || expectedAckStatus === 'failed',
          ackReturnedKeptReply: true,
          replyUnchanged: true,
          itemIds: sentIds,
          reasons: sentIds.map(() => expectedReason),
          text: sentIds.map(() => null),
          receipt: accepted
            ? { sent: true, chars: paragraph.length * sentIds.length, parts: sentIds.length }
            : undefined,
          bodyLeaked: false,
          laterMentionsDelivery: false,
          pending: Number(pendingUntilTimeout),
          pendingBeforeWindow: Number(pendingUntilTimeout),
          pendingAfterWindow: 0,
          failedCount: Number(!accepted),
          auditLines: 2,
          auditClaimedSent: accepted,
          auditFirstClaimedSent: false,
        };
        const mismatches = Object.keys(expected).filter((key) => {
          return !isDeepStrictEqual(Reflect.get(observed, key), Reflect.get(expected, key));
        });
        if (mismatches.length > 0) problems[ending] = mismatches;
      } finally {
        await engine.close();
      }
    }
    expect(problems).toEqual({});
  });
});
