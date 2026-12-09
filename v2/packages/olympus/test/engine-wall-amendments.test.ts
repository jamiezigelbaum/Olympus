import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DEFAULT_LIMITS, type ApprovalPromptRef, type ReadInput } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { EngineApiError, type GateCaller, type TapProof } from '../src/contracts.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type ApprovalCheckRequest,
  type ManageRequest,
  type VerbListResponse,
} from '../src/engine/api-types.ts';
import { endpoint, inFixture, json, refusingGate, turn } from './engine-wall-fixture.ts';

const approvalCheckRoute = '/v1/approvals/check';

test('must-hold: approval check calls the gate once with the caller', async () => {
  const request = { verb: 'read', input: { item_ids: ['fixture'] }, turn } satisfies {
    verb: 'read';
    input: ReadInput;
    turn: typeof turn;
  };
  const approval = {
    approval_id: 'fixture-approval',
    approval_url: '/fixture-approval',
    expires_at: DEFAULT_LIMITS.APPROVAL_EXPIRY_MS,
    summary: 'Fixture tap required',
  } satisfies ApprovalPromptRef;
  const calls: Array<{ caller: GateCaller; request: unknown }> = [];
  await withTempDir('engine-approval-check-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const issued = await engine.tokens.issue({
          surface: 'openclaw',
          label: 'fixture host',
          may_vouch_owner_turn: false,
        });
        const response = await endpoint(engine.url, approvalCheckRoute, issued.token, request);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ approval_required: approval });
        expect(calls).toEqual([
          {
            caller: { token: issued.record, turn, unlock: { unlocked: false, fresh_touch: false } },
            request,
          },
        ]);
      },
      {
        createGate: () => ({
          ...refusingGate,
          async checkApproval(caller: GateCaller, input: unknown) {
            calls.push({ caller, request: input });
            return approval;
          },
        }),
      },
    );
  });
});

test('must-hold: a settings tap check decides without writing', async () => {
  const tighten = {
    action: 'setup',
    op: 'set_policy',
    secure_send_mode: 'ask_me_first',
  } satisfies ManageRequest['operation'];
  const relax = { ...tighten, secure_send_mode: 'send_it' } satisfies ManageRequest['operation'];
  const changePrompt = {
    action: 'setup',
    op: 'set_policy',
    policy_prompt: 'Fixture changed prompt',
  } satisfies ManageRequest['operation'];
  const outcomes: unknown[] = [];
  await withTempDir('engine-tap-check-', async (dir) => {
    await inFixture(
      dir,
      async (engine) => {
        const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        const response = await endpoint(engine.url, routes.manage, token, {
          operation: tighten,
          turn,
        });
        expect(response.ok).toBe(true);
        const path = join(dir, 'policy.json');
        const before = await readFile(path, 'utf8');
        for (const operation of [relax, changePrompt]) {
          const check = await endpoint(engine.url, approvalCheckRoute, token, {
            verb: 'manage',
            operation,
            turn,
          });
          expect(check.status).toBe(200);
          await check.text();
        }
        expect(outcomes).toEqual([
          { status: 'needs_tap', kind: 'switch_to_send_it' },
          { status: 'no_tap_needed', kind: undefined },
        ]);
        expect(await readFile(path, 'utf8')).toBe(before);
      },
      {
        createGate(deps) {
          function execute(
            caller: GateCaller,
            operation: ManageRequest['operation'],
            tap: TapProof,
          ) {
            const executor = deps.executors.find((part) => part.handles(operation));
            if (!executor) {
              throw new EngineApiError('not_found', 'No fixture executor for this operation');
            }
            return executor.execute(
              operation,
              {
                ...turn,
                ...caller.turn,
                surface: caller.token.surface,
                surface_token_id: caller.token.id,
                is_secure_model_agent: caller.token.is_secure_model_agent,
              },
              tap,
            );
          }
          return {
            ...refusingGate,
            async manage(caller, operation) {
              const result = await execute(caller, operation, 'none');
              if (result.status === 'settled') return result.outcome;
              throw new EngineApiError('approval_required', 'Fixture settings require a tap');
            },
            async checkApproval(caller: GateCaller, request: ApprovalCheckRequest) {
              if (request.verb !== 'manage') return null;
              const result = await execute(caller, request.operation, 'check');
              outcomes.push({
                status: result.status,
                kind: 'kind' in result ? result.kind : undefined,
              });
              return null;
            },
          };
        },
      },
    );
  });
});

test('must-hold: immediate polls wait through three budgets and settle on the fourth call', async () => {
  const id = 'fixture-call';
  const expectedStatuses = ['running', 'running', 'running', 'done'] as const;
  const calls: Array<string | undefined> = [];
  const done: VerbListResponse = {
    status: 'done',
    kind: 'count',
    total_matching: 1,
    next_cursor: null,
  };
  await withTempDir('engine-poll-wait-', async (dir) => {
    const budget = DEFAULT_LIMITS.LOCAL_MODEL_START_POLL_MS / 2;
    await writeFile(join(dir, 'limits.yaml'), `SURFACE_WAIT_BUDGET_MS: ${budget}\n`);
    await inFixture(
      dir,
      async (engine) => {
        const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
        let callId: string | undefined;
        for (const expected of expectedStatuses) {
          const response = await endpoint(engine.url, routes.verbList, token, {
            input: { kind: 'count', ...(callId ? { call_id: callId } : {}) },
            turn,
          });
          const outcome = await json<VerbListResponse>(response);
          expect(outcome.status).toBe(expected);
          if (outcome.status === 'running') callId = outcome.call_id;
          else expect(outcome).toEqual(done);
        }
        expect(calls).toEqual([undefined, id, id, id]);
      },
      {
        createGate: ({ limits }) => {
          let work: Promise<VerbListResponse> | undefined;
          return {
            ...refusingGate,
            async list(_caller, input) {
              calls.push(input.call_id);
              const budget = limits.SURFACE_WAIT_BUDGET_MS;
              const running: VerbListResponse = { status: 'running', call_id: id };
              // The fake's single operation completes halfway through the fourth wait.
              work ??= wait(budget * (expectedStatuses.length - 1 / 2), done, { ref: false });
              return Promise.race([work, wait(budget, running, { ref: false })]);
            },
          };
        },
      },
    );
  });
});
