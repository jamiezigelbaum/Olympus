import { createHash } from 'node:crypto';
import { expect, test } from '../../../../testkit.ts';
import { ENGINE_V1_ROUTES, type VerbReadRequest } from '../../src/engine/api-types.ts';
import openClawPlugin, {
  type OpenClawCronService,
  type OpenClawToolContext,
} from '../../src/surfaces/openclaw/index.ts';
import { startFakeEngine } from './fake-engine.ts';
import {
  createCodexRuntimeHost,
  CRON_CTX,
  HEARTBEAT_IN_MAIN_CTX,
  MISSING_PROVENANCE_CTX,
  SUBAGENT_CTX,
} from './openclaw-test-host.ts';

async function readTurn(
  context?: OpenClawToolContext,
  list: OpenClawCronService['list'] = () => [],
) {
  const engine = await startFakeEngine();
  try {
    const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
    openClawPlugin.register(host.api);
    await host.startServices({ getCron: () => ({ list }) });
    await host.executeTool('olympus_read', { item_ids: ['fixture-item'] }, context);
    const reads = engine.requests.filter(({ path }) => path === ENGINE_V1_ROUTES.verbRead);
    expect(reads).toHaveLength(1);
    return (reads[0]?.body as VerbReadRequest).turn;
  } finally {
    await engine.close();
  }
}

test('must-hold: heartbeat in the main session is a scheduled job', async () => {
  const jobId = 'job-heartbeat-1';
  const message = 'Check status quietly';
  const turn = await readTurn(HEARTBEAT_IN_MAIN_CTX, () => [{ id: jobId, payload: { message } }]);
  expect(turn).toEqual({
    session_id: HEARTBEAT_IN_MAIN_CTX.sessionId,
    session_kind: 'heartbeat',
    sender_is_owner: false,
    supports_direct_send: false,
    approval_channel: 'openclaw_card',
    scheduled_job: {
      job_id: jobId,
      instructions_hash: createHash('sha256').update(message).digest('hex'),
    },
  });
});

test('must-hold: a subagent cannot vouch for the owner', async () => {
  const turn = await readTurn(SUBAGENT_CTX);
  expect(turn.session_kind).toBe('subagent');
  expect(turn.sender_is_owner).toBe(false);
  expect(turn.supports_direct_send).toBe(false);
  expect(turn.scheduled_job ?? null).toBeNull();
});

test('must-hold: missing provenance cannot vouch for the owner', async () => {
  const turn = await readTurn(MISSING_PROVENANCE_CTX);
  expect(turn.sender_is_owner).toBe(false);
  expect(turn.supports_direct_send).toBe(false);
  expect(turn.turn_id).toBeUndefined();
  expect(turn.scheduled_job ?? null).toBeNull();
});

test('must-hold: read without host context sends no owner or direct-send authority', async () => {
  const turn = await readTurn();
  expect(turn.sender_is_owner).toBe(false);
  expect(turn.supports_direct_send).toBe(false);
});

test('must-hold: cron instructions hash preserves stored whitespace', async () => {
  const jobId = 'job-daily-digest';
  for (const message of ['  Synthetic job instructions\n', ' \t\n']) {
    const turn = await readTurn(CRON_CTX, () => [{ id: jobId, payload: { message } }]);
    expect(turn.session_kind).toBe('cron');
    expect(turn.sender_is_owner).toBe(false);
    expect(turn.scheduled_job).toEqual({
      job_id: jobId,
      instructions_hash: createHash('sha256').update(message).digest('hex'),
    });
  }
});

test('must-hold: a failed cron lookup sends a null scheduled job', async () => {
  const unavailable = await readTurn(CRON_CTX, async () => {
    throw new Error('Synthetic cron lookup failure');
  });
  const missingMessage = await readTurn(CRON_CTX, () => [
    { id: CRON_CTX.inputProvenance?.jobId, payload: { kind: 'agentTurn' } },
  ]);
  expect([unavailable.scheduled_job, missingMessage.scheduled_job]).toEqual([null, null]);
});
