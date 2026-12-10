import { expect, test } from '../../../../../testkit.ts';
import type {
  ApprovalDecisionChannel,
  SessionKind,
  SurfaceKind,
  TurnFacts,
} from '../../../../memory-core/src/index.ts';
import type { GateCaller } from '../../../src/contracts.ts';
import {
  done,
  owner,
  privateText,
  required,
  secureText,
  seedCanaries,
  topic,
  withGate,
} from './fixture.ts';

const channels: readonly ApprovalDecisionChannel[] = [
  'dashboard_touch',
  'openclaw',
  'mcp_elicitation',
];
const channelSets = [[], ...channels.map((channel) => [channel]), channels];
const surfaces: readonly SurfaceKind[] = ['dashboard', 'openclaw', 'mcp', 'cli', 'relay'];
const unlocks = [
  { unlocked: true, fresh_touch: true },
  { unlocked: true, fresh_touch: false },
  { unlocked: false, fresh_touch: false },
] as const;

const job = { job_id: 'orchard-brief', instructions_hash: 'unchanged-instructions' };
const sessionColumns = {
  group: 'nobody',
  channel: 'nobody',
  dashboard: 'nobody',
  owner_dm: 'owner_turn',
  local_mcp: 'owner_turn',
  cli: 'owner_turn',
  cron: 'job',
  heartbeat: 'job',
  subagent: 'background',
  acp: 'background',
  hook: 'background',
  unknown: 'nobody',
} as const satisfies Record<SessionKind | 'unknown', string>;

const permissions = {
  nobody: { browse: 'none', read: 'none', manage: false, decide: 'none', direct: false },
  background: { browse: 'private', read: 'private', manage: false, decide: 'none', direct: false },
  private_job: { browse: 'private', read: 'secure', manage: false, decide: 'none', direct: false },
  private_turn: { browse: 'private', read: 'secure', manage: true, decide: 'held', direct: true },
  secure_job: { browse: 'secure', read: 'secure', manage: false, decide: 'none', direct: false },
  secure_turn: { browse: 'secure', read: 'secure', manage: true, decide: 'held', direct: true },
  owner_at_dashboard: {
    browse: 'private',
    read: 'private',
    manage: true,
    decide: 'fresh',
    direct: false,
  },
} as const;

function expectedColumn({ token, turn, unlock }: GateCaller) {
  if (token.revoked_at !== null) return permissions.nobody;
  if (token.surface === 'dashboard') {
    return unlock.unlocked && (turn === null || turn.session_kind === 'dashboard')
      ? permissions.owner_at_dashboard
      : permissions.nobody;
  }
  if (!turn || !token.may_vouch_owner_turn || turn.sender_is_owner !== true || !turn.session_id) {
    return permissions.nobody;
  }
  const session = sessionColumns[turn.session_kind];
  if (session === 'owner_turn') {
    return token.is_secure_model_agent ? permissions.secure_turn : permissions.private_turn;
  }
  if (session === 'job') {
    if (token.is_secure_model_agent) return permissions.secure_job;
    const scheduled = turn.scheduled_job;
    return scheduled?.job_id === job.job_id && scheduled.instructions_hash === job.instructions_hash
      ? permissions.private_job
      : permissions.background;
  }
  return permissions[session];
}

function* turns(): Generator<TurnFacts | null> {
  for (const kind of Object.keys(sessionColumns)) {
    for (const senderIsOwner of [true, false, 'true']) {
      const sessionIds = ['session-from-host', ''];
      for (const sessionId of sessionIds) {
        const base = required(owner().turn);
        yield {
          ...base,
          session_kind: kind as SessionKind,
          sender_is_owner: senderIsOwner as boolean,
          session_id: sessionId,
          turn_id: sessionId,
        };
      }
    }
  }
  for (const kind of ['cron', 'heartbeat'] as const) {
    const changedJob = { ...job, instructions_hash: 'edited-instructions' };
    yield required(owner({ session_kind: kind, scheduled_job: job }).turn);
    yield required(owner({ session_kind: kind, scheduled_job: changedJob }).turn);
  }
  yield required(owner({ supports_direct_send: false }).turn);
  yield null;
}

function* tokens(): Generator<GateCaller['token']> {
  const registration = owner().token;
  for (const surface of surfaces) {
    for (const is_secure_model_agent of [false, true]) {
      for (const may_vouch_owner_turn of [true, false]) {
        for (const revoked_at of [null, 1]) {
          for (const approval_channels of channelSets) {
            yield {
              ...registration,
              id: 'matrix-token',
              surface,
              is_secure_model_agent,
              may_vouch_owner_turn,
              revoked_at,
              approval_channels,
            };
          }
        }
      }
    }
  }
}

const policy = {
  action: 'setup',
  op: 'set_policy',
  policy_prompt: 'Fixture sorting policy',
} as const;
const probeSummary = 'Fixture settings executor reached';

async function checkCallerGrid() {
  await withGate(
    {
      settings: {
        handles: () => true,
        async execute(operation, _caller, tap) {
          if (tap === 'check') {
            return { status: 'needs_tap', kind: 'lower_level', summary: probeSummary };
          }
          if (operation.action !== 'doctor') throw new Error('Unexpected fixture operation');
          return {
            status: 'settled',
            outcome: {
              status: 'done',
              action: 'doctor',
              summary: probeSummary,
              checks: [],
              passkeys: [],
            },
          };
        },
      },
    },
    async (fixture) => {
      const item_ids = await seedCanaries(fixture);
      const input = { item_ids };
      const issuer = owner({ session_id: 'approval-issuer' });

      const failures = new Map<string, unknown>();
      const observe = (door: string, label: unknown, actual: unknown, expected: unknown) => {
        if (actual !== expected && !failures.has(door)) {
          failures.set(door, { cell: label, expected, actual });
        }
      };
      for (const token of tokens()) {
        let turnSequence = 0;
        const gate = fixture.makeGate();
        const jobCaller = owner({ session_kind: 'cron', scheduled_job: job });
        const grant = done(await gate.read(jobCaller, input));
        if (grant.approval_required) {
          await gate.decideApproval(
            issuer,
            grant.approval_required.approval_id,
            'approve',
            'openclaw',
          );
        }

        let approvalSequence = 0;
        const nextApproval = async () => {
          approvalSequence += 1;
          return required(
            await gate.checkApproval(issuer, {
              verb: 'manage',
              turn: required(issuer.turn),
              operation: { ...policy, policy_prompt: `Fixture policy change ${approvalSequence}` },
            }),
          );
        };
        let pending = await nextApproval();

        for (const facts of turns()) {
          for (const unlock of unlocks) {
            turnSequence += 1;
            const turn = facts && { ...facts, turn_id: String(turnSequence) };
            const caller = { token, turn, unlock };
            const column = expectedColumn(caller);
            const label = { token, turn, unlock };
            const list = done(await gate.list(caller, { kind: 'items' }));
            const search = done(await gate.search(caller, { query: topic }));
            const read = done(await gate.read(caller, input));
            const answer = done(await gate.answer(caller, { ...input, question: topic }));
            const listRows = list.items ?? [];

            observe(
              'list metadata',
              label,
              listRows.some((row) => row.item_id === item_ids[1]),
              column.browse !== 'none',
            );
            observe(
              'search metadata',
              label,
              search.hits.some((row) => row.item_id === item_ids[1]),
              column.browse !== 'none',
            );
            observe(
              'list Secure text outside Secure scope',
              label,
              column.browse !== 'secure' &&
                listRows.some((row) => row.preview?.includes(secureText)),
              false,
            );
            observe(
              'search Secure text',
              label,
              search.hits.some((row) => row.snippet?.includes(secureText)),
              column.browse === 'secure',
            );

            // The command-line release still requires its tap.
            const cliTap = token.surface === 'cli' && column === permissions.private_turn;
            observe(
              'read Secure text',
              label,
              read.items.some((row) => row.text === secureText),
              column.read === 'secure' && !cliTap,
            );
            observe(
              'read Private text',
              label,
              read.items.some((row) => row.text === privateText),
              column.read !== 'none',
            );
            observe(
              'answer Secure text',
              label,
              answer.answer.includes(secureText),
              column.read === 'secure',
            );
            observe(
              'answer Private text',
              label,
              answer.answer.includes(privateText),
              column.read !== 'none',
            );
            if (column === permissions.nobody) {
              observe('list empty', label, list.total_matching, 0);
              observe('search empty', label, search.total_matching, 0);
              observe('read empty', label, read.items.length, 0);
              observe('answer empty', label, answer.answer, '');
            }

            const managed = done(await gate.manage(caller, { action: 'doctor' }));
            observe('manage', label, managed.summary === probeSummary, column.manage);
            const checkTurn = turn ?? required(owner({ session_kind: 'dashboard' }).turn);
            const prompt = await gate.checkApproval(caller, {
              verb: 'manage',
              turn: checkTurn,
              operation: policy,
            });
            const freshDashboard = column === permissions.owner_at_dashboard && unlock.fresh_touch;
            observe('checkApproval', label, prompt !== null, column.manage && !freshDashboard);
            const approvals = await gate.listApprovals(caller);
            const approval = await gate.getApproval(caller, pending.approval_id);
            const seesApproval = approvals.some(
              (entry) => entry.approval_id === pending.approval_id,
            );
            observe('listApprovals', label, seesApproval, column.manage);
            observe('getApproval', label, approval !== null, column.manage);
            if (!column.manage) observe('approval list empty', label, approvals.length, 0);

            const direct = done(
              await gate.read(caller, {
                item_ids: [item_ids[0]],
                send_to_owner: true,
              }),
            );
            const canSend = column.direct && turn?.supports_direct_send === true;
            observe('direct send', label, direct.direct_send_handoff !== undefined, canSend);
            const delivery = direct.direct_send_handoff;
            if (delivery) {
              const ack = await gate.acknowledgeDelivery(caller, delivery.delivery_id, {
                status: 'sent',
              });
              observe('acknowledgeDelivery', label, ack.acknowledged, canSend);
            }

            for (const channel of channels) {
              const decide =
                token.approval_channels.includes(channel) &&
                (channel === 'dashboard_touch' ? freshDashboard : column.decide === 'held');
              const result = await gate
                .decideApproval(caller, pending.approval_id, 'approve', channel)
                .then(
                  (record) => record.status,
                  () => 'refused',
                );
              const recorded = required(await gate.getApproval(issuer, pending.approval_id));
              observe(
                'decideApproval',
                { ...label, channel },
                result,
                decide ? 'approved' : 'refused',
              );
              observe(
                'approval record',
                { ...label, channel },
                recorded.status,
                decide ? 'approved' : 'pending',
              );
              if (recorded.status !== 'pending') pending = await nextApproval();
            }
          }
        }
      }
      expect(Object.fromEntries(failures)).toEqual({});
    },
  );
}

// The generated grid crosses token registrations, turn facts and unlock states.
test('must-hold: who asks', checkCallerGrid, 60_000);
