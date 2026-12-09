// Class door: registered olympus_read over loopback HTTP (OpenClaw), Gate.read (other apps).
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  LEVEL_PRIVATE,
  type ReadInput,
  type ReadResult,
  type TurnFacts,
} from '@olympus/memory-core';
import { expect, test } from '../../../../testkit.ts';
import {
  ENGINE_V1_ROUTES,
  type DeliveryAckRequest,
  type EngineReadResult,
  type VerbReadRequest,
} from '../../src/engine/api-types.ts';
import { createOpenClawPlugin } from '../../src/surfaces/openclaw/index.ts';
import {
  done,
  limits,
  owner,
  required,
  withGate,
  type Fixture,
} from '../gate/must-hold/fixture.ts';
import { startFakeEngine } from './fake-engine.ts';
import { createCodexRuntimeHost, OWNER_DM_CTX } from './openclaw-test-host.ts';

const rawCap = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;

async function seedReadMix(fixture: Fixture) {
  const account = required((await fixture.store.listAccounts())[0]);
  const folder = await fixture.store.upsertFolder({
    account_id: account.id,
    external_id: 'index-only fixture folder',
    name: 'Index only',
    sync_mode: 'names_only',
  });
  const putPrivate = async (...args: Parameters<Fixture['put']>) => {
    const item = await fixture.put(...args);
    await fixture.judge(item, LEVEL_PRIVATE);
    return item.item_id;
  };
  const privateId = await putPrivate('Field notes', 'Résumé 🍐\r\n\r\n  exact whitespace\r\n');
  const longId = await putPrivate(
    'Long notebook',
    '·'.repeat(limits.TOOL_RESULT_VERBATIM_MAX_CHARS + 1),
  );
  const namesId = await putPrivate('Index card', '', {
    body_text: null,
    chunks: [],
    folder_ids: [folder.id],
  });
  const unreadableId = await putPrivate('Damaged page', '', {
    body_text: null,
    chunks: [],
    extract_status: 'failed',
  });
  const pendingId = await putPrivate('Incoming page', '', {
    body_text: null,
    chunks: [],
    extract_status: 'pending',
  });
  const secureIds: string[] = [];
  for (let index = 0; index < rawCap + 2; index += 1) {
    const item = await fixture.put(`Restricted page ${index}`, `  Secure entry ${index}\r\n  `);
    secureIds.push(item.item_id);
  }
  const conversation = await fixture.store.upsertConversation({
    account_id: account.id,
    external_id: 'orchard chat',
    kind: 'dm',
    title: 'Orchard chat',
  });
  const conversation_id = conversation.id;
  await putPrivate('Released message', 'Private message 🍐\r\n', {
    conversation_id,
    authored_at: 1,
  });
  await fixture.put('Held message', 'Secure message\r\n', {
    conversation_id,
    authored_at: 2,
  });
  return { privateId, longId, namesId, unreadableId, pendingId, secureIds, conversation_id };
}

function drawReads(mix: Awaited<ReturnType<typeof seedReadMix>>, send_to_owner: boolean) {
  const cases: { label: string; input: ReadInput; overCap?: boolean }[] = [];
  for (let count = 0; count <= mix.secureIds.length; count += 1) {
    // Rotate the drawn mix so withholding rows occur before, between and after bodies.
    const pool = [
      ...mix.secureIds.slice(0, count),
      mix.longId,
      mix.namesId,
      mix.unreadableId,
      mix.pendingId,
      ...(count === 0 ? [] : [mix.privateId]),
    ];
    const offset = (count + Number(send_to_owner)) % pool.length;
    const item_ids = [...pool.slice(offset), ...pool.slice(0, offset)];
    cases.push({
      label: `Secure=${count}`,
      input: { item_ids, send_to_owner },
      overCap: count > rawCap,
    });
  }
  cases.push({ label: 'chat', input: { conversation_id: mix.conversation_id, send_to_owner } });
  return cases;
}

const appTurns = {
  openclaw: 'owner_dm',
  mcp: 'local_mcp',
  cli: 'cli',
  relay: 'owner_dm',
  dashboard: 'dashboard',
} as const satisfies Record<
  ReturnType<typeof owner>['token']['surface'],
  TurnFacts['session_kind']
>;

async function checkReadConservation() {
  const failures: Record<string, string[]> = {};
  const reasons = new Set<string>();
  for (const mode of ['send_it', 'ask_me_first'] as const) {
    const recorded: ReadResult[] = [];
    await withGate(
      {
        mode,
        requireRealVerbs: true,
        wrapVerbs(verbs) {
          return {
            ...verbs,
            async read(scope, input, options) {
              const result = await verbs.read(scope, input, options);
              if (!options?.probe) recorded.push(done(result));
              return result;
            },
          };
        },
      },
      async (fixture) => {
        const mix = await seedReadMix(fixture);
        const captured: (EngineReadResult & { status: 'done' })[] = [];
        let sentBodies: Buffer[] = [];
        const deliveryAcks: DeliveryAckRequest[] = [];
        let acknowledged: ReadResult | undefined;
        let handoffCaller: ReturnType<typeof owner> | undefined;
        const engine = await startFakeEngine({
          async reply(request, response) {
            if (request.path === ENGINE_V1_ROUTES.verbRead) {
              const { input, turn } = request.body as VerbReadRequest;
              handoffCaller = owner(turn);
              const wire = done(await fixture.gate.read(handoffCaller, input));
              captured.push(wire);
              response.setHeader('content-type', 'application/json');
              response.end(JSON.stringify(wire));
              return true;
            }
            const handoff = captured[0]?.direct_send_handoff;
            if (!handoff) return false;
            const ackPath = ENGINE_V1_ROUTES.deliveryAck.replace(
              ':delivery_id',
              handoff.delivery_id,
            );
            if (request.path !== ackPath) return false;
            const ack = request.body as DeliveryAckRequest;
            deliveryAcks.push(ack);
            const confirmation = await fixture.gate.acknowledgeDelivery(
              required(handoffCaller),
              handoff.delivery_id,
              ack,
            );
            acknowledged = confirmation.result;
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify(confirmation));
            return true;
          },
        });
        try {
          const host = createCodexRuntimeHost();
          createOpenClawPlugin({
            baseUrl: engine.baseUrl,
            async saveMediaBuffer(buffer) {
              const path = join(fixture.dataDir, 'recorded-handoff.txt');
              await writeFile(path, buffer);
              return { path };
            },
            async sendDurableMessageBatch({ payloads }) {
              for (const payload of payloads) {
                if (payload.mediaUrl) {
                  sentBodies.push(await readFile(payload.mediaUrl));
                } else {
                  const text = required(payload.text);
                  const separator = text.indexOf('\n\n');
                  if (separator < 0) throw new Error('Expected the direct-send part header');
                  sentBodies.push(Buffer.from(text.slice(separator + '\n\n'.length)));
                }
              }
              return {
                status: 'sent',
                receipt: { platformMessageIds: [], parts: [], sentAt: Date.now() },
                results: [],
                payloadOutcomes: payloads.map((_payload, index) => ({
                  index,
                  status: 'sent',
                  results: [],
                })),
              };
            },
          }).register(host.api);
          await host.startServices();
          for (const [app, kind] of Object.entries(appTurns)) {
            for (const send_to_owner of [false, true]) {
              for (const { label, input, overCap } of drawReads(mix, send_to_owner)) {
                const cell = `${mode} / ${app} / send=${send_to_owner} / ${label}`;
                const problems: string[] = [];
                const direct = app === 'openclaw' && send_to_owner;
                const acknowledgementsBefore = deliveryAcks.length;
                acknowledged = undefined;
                sentBodies = [];
                captured.length = 0;
                recorded.length = 0;
                let reply: ReadResult;
                if (app === 'openclaw') {
                  const result = await host.executeTool('olympus_read', input, {
                    ...OWNER_DM_CTX,
                    runId: cell,
                  });
                  const {
                    status: _done,
                    direct_send_handoff: _handoff,
                    ...modelReply
                  } = required(captured[0]);
                  try {
                    const { status: _status, ...payload } = JSON.parse(
                      required(result.content[0]?.text),
                    );
                    reply = payload;
                  } catch {
                    reply = { items: [], omitted_secure_count: 0 };
                  }
                  if (
                    result.isError === true ||
                    !isDeepStrictEqual(
                      reply,
                      JSON.parse(JSON.stringify(acknowledged ?? modelReply)),
                    )
                  ) {
                    problems.push('OpenClaw changed the engine reply');
                  }
                } else {
                  const caller = owner({
                    session_kind: kind,
                    supports_direct_send: false,
                    turn_id: cell,
                  });
                  reply = done(
                    await fixture.gate.read(
                      {
                        ...caller,
                        token: { ...caller.token, surface: app as keyof typeof appTurns },
                        unlock: { unlocked: true, fresh_touch: true },
                      },
                      input,
                    ),
                  );
                }
                const resolved = required(recorded[0]);
                const before = [...resolved.items, ...(resolved.messages ?? [])];
                const after = [...(reply.items ?? []), ...(reply.messages ?? [])];
                for (const item of before) {
                  if (item.omitted_reason) reasons.add(item.omitted_reason);
                }
                if (
                  !isDeepStrictEqual(
                    after.map((row) => row.item_id),
                    before.map((row) => row.item_id),
                  )
                ) {
                  problems.push('reply lost or reordered resolved entries');
                }
                if (
                  app === 'openclaw' &&
                  mode === 'send_it' &&
                  overCap &&
                  !reply.denied_reason?.includes('answer')
                ) {
                  problems.push('reply lost the cap refusal');
                }
                const markedBodies: string[] = [];
                for (const [index, original] of before.entries()) {
                  const entry = after[index];
                  if (!entry || entry.item_id !== original.item_id) continue;
                  if (direct && original.text !== null) {
                    if (entry.omitted_reason === 'sent_to_owner') markedBodies.push(original.text);
                    const heading = 'heading' in entry ? entry.heading : entry.formatted_line;
                    if (
                      entry.omitted_reason !== 'sent_to_owner' ||
                      entry.text !== null ||
                      heading !== null
                    ) {
                      problems.push(`invalid sent entry: ${entry.item_id}`);
                    }
                  } else if (
                    entry.text !== original.text ||
                    entry.omitted_reason !== original.omitted_reason ||
                    (entry.text === null && !entry.omitted_reason) ||
                    (direct && !isDeepStrictEqual(entry, JSON.parse(JSON.stringify(original)))) ||
                    (original.omitted_reason === 'truncated_to_link' &&
                      (!('exact_text_url' in entry) ||
                        !entry.exact_text_url ||
                        entry.exact_text_url !== original.exact_text_url))
                  ) {
                    problems.push(`changed unsent entry: ${entry.item_id}`);
                  }
                }
                const expectedBodies = direct
                  ? before.flatMap((row) => (row.text === null ? [] : [row.text]))
                  : [];
                const buffers =
                  expectedBodies.length > limits.DIRECT_SEND_MAX_INLINE_PARTS
                    ? [Buffer.from(expectedBodies.join('\n\n'))]
                    : expectedBodies.map((body) => Buffer.from(body));
                if (!isDeepStrictEqual(sentBodies, buffers)) {
                  problems.push('recording sender did not receive the released bytes');
                }
                if (!isDeepStrictEqual(markedBodies, expectedBodies)) {
                  problems.push('reply did not mark every delivered entry sent_to_owner');
                }
                if (reply.direct_send?.sent !== (expectedBodies.length > 0 ? true : undefined)) {
                  problems.push('reply has the wrong delivery receipt');
                }
                const acks = deliveryAcks.slice(acknowledgementsBefore);
                if (
                  acks.length !== Number(expectedBodies.length > 0) ||
                  acks.some((ack) => ack.status !== 'sent')
                ) {
                  problems.push('OpenClaw did not acknowledge the released text exactly once');
                }
                if (problems.length) failures[cell] = problems;
              }
            }
          }
        } finally {
          await engine.close();
        }
      },
    );
  }
  expect([...reasons].sort()).toEqual([
    'names_only',
    'pending_extract',
    'secure_withheld',
    'truncated_to_link',
    'unreadable',
  ]);
  expect(failures).toEqual({});
}

// The generated grid crosses apps, send settings, send flags and resolved item mixes.
test(
  'must-hold: read replies conserve resolved entries and exact delivered text',
  checkReadConservation,
  15_000,
);
