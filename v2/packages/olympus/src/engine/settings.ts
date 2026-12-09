// Engine settings ManageExecutor (Walls 2 & 3, Amendments 11, 13, 16).
// Every check and the write it guards happen in one serialized step; tap: 'check' writes nothing.

import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import {
  loadLimitsFromDataDir,
  type ModelRouter,
  type Queue,
  type QueueStageCounts,
  type ResolvedLimits,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type ManageExecution,
  type ManageExecutor,
  type StatusParts,
  type TapProof,
} from '../contracts.ts';
import type {
  HealthResponse,
  ManageOperation,
  ManageSetupOp,
  StatusResponse,
} from './api-types.ts';
import type { UnsandboxedShellObservation } from './deps.ts';
import { commitHolderWrites, type HolderWrite, type PolicyStore } from './policy.ts';
import { defaultInspectUnsandboxedShell, runEngineDoctor } from './service-files.ts';
import type { TokenManager } from './tokens.ts';
import type { UnlockManager } from './unlock.ts';

export interface RequestSessionRenewal {
  readonly cookie: string;
  done: boolean;
  renewed: boolean;
}

const sessionRenewalStore = new AsyncLocalStorage<RequestSessionRenewal>();

/** Runs a route handler with an active dashboard session renewal scope so multi-holder writes include unlock.json. */
export function runWithSessionRenewal<T>(
  renewal: RequestSessionRenewal,
  fn: () => Promise<T>,
): Promise<T> {
  return sessionRenewalStore.run(renewal, fn);
}

const ENGINE_SETUP_OPS = new Set<ManageSetupOp['op']>([
  'open_dashboard_link',
  'set_policy',
  'set_limit',
]);

export interface SettingsExecutorDeps {
  readonly dataDir: string;
  readonly homeDir?: string;
  readonly engineVersion: string;
  readonly limits: ResolvedLimits;
  readonly policy: PolicyStore;
  readonly tokens: TokenManager;
  readonly unlock: UnlockManager;
  readonly queue: Queue;
  readonly models: ModelRouter;
  readonly statusParts: StatusParts;
  readonly getHealth: () => HealthResponse;
  readonly getPort: () => number;
  readonly isStoreOpen: () => boolean;
  readonly inspectUnsandboxedShell?: () => Promise<UnsandboxedShellObservation>;
  readonly requestRestart: () => Promise<void> | void;
}

const stageActive = (s?: QueueStageCounts): number =>
  s ? s.pending + s.in_flight + s.retrying : 0;

function tapDecision(
  tap: TapProof,
  needsTap: boolean,
  prompt: Extract<ManageExecution, { status: 'needs_tap' }>,
): ManageExecution | null {
  if (tap === 'check') return needsTap ? prompt : { status: 'no_tap_needed' };
  if (needsTap && tap === 'none') return prompt;
  return null;
}

export function createEngineSettingsExecutor(deps: SettingsExecutorDeps): ManageExecutor {
  const buildStatus = async (): Promise<StatusResponse> => {
    const health = deps.getHealth();
    const [sources, needs_you, spending, downloading_models, estimated_remaining_ms, qs] =
      await Promise.all([
        deps.statusParts.sources(),
        deps.statusParts.needsYou(),
        deps.statusParts.spending(),
        deps.statusParts.downloadingModels(),
        deps.statusParts.estimatedRemainingMs(),
        deps.queue.status(),
      ]);
    return {
      engine_version: deps.engineVersion,
      uptime_ms: health.uptime_ms,
      summary_line:
        needs_you.length > 0 ? `${needs_you.length} item(s) need you` : 'All sources healthy',
      sources,
      needs_you,
      in_progress: {
        extracting: stageActive(qs.stages.extract),
        judging: stageActive(qs.stages.judge),
        embedding: stageActive(qs.stages.embed),
        downloading_models,
        estimated_remaining_ms,
      },
      spending,
      models: deps.models.listJobAssignments(),
      limits: deps.limits.entries,
      ...(deps.limits.unapprovedRaises.length > 0
        ? { unapproved_limit_raises: deps.limits.unapprovedRaises }
        : {}),
    };
  };

  const commitWithSessionRenewal = async (writes: readonly HolderWrite[]): Promise<void> => {
    const renewal = sessionRenewalStore.getStore();
    if (!renewal || renewal.done) {
      await commitHolderWrites(deps.dataDir, writes);
      return;
    }
    const { renewed } = await deps.unlock.withSessionRenewalWrite(
      renewal.cookie,
      async (unlockWrite) => {
        await commitHolderWrites(deps.dataDir, unlockWrite ? [...writes, unlockWrite] : writes);
      },
    );
    renewal.done = true;
    renewal.renewed = renewed;
  };

  const executeSetup = async (op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> => {
    if (op.op === 'open_dashboard_link') {
      if (tap === 'check') return { status: 'no_tap_needed' };
      const renewal = sessionRenewalStore.getStore();
      const link = await deps.unlock.createOneTimeLink('/', false, renewal?.cookie ?? null);
      if (renewal && !renewal.done) {
        renewal.done = true;
        renewal.renewed = link.renewed;
      }
      const dashboard_url = `http://localhost:${deps.getPort()}/?link=${encodeURIComponent(link.token)}`;
      return {
        status: 'settled',
        outcome: {
          status: 'done',
          action: 'setup',
          summary: 'One-time dashboard link created',
          dashboard_url,
          detail: { expires_at: link.expires_at },
        },
      };
    }

    if (op.op === 'set_policy') {
      return deps.policy.transact((current) => {
        const needsTap =
          op.secure_send_mode === 'send_it' && current.secure_send_mode === 'ask_me_first';
        const gated = tapDecision(tap, needsTap, {
          status: 'needs_tap',
          kind: 'switch_to_send_it',
          summary: 'Switching Secure send mode to Send it requires owner approval',
        });
        if (gated) return { write: false, result: gated };
        const nextMode = op.secure_send_mode ?? current.secure_send_mode;
        return {
          write: true,
          patch: {
            ...(op.policy_prompt !== undefined ? { policy_prompt: op.policy_prompt } : {}),
            ...(op.secure_send_mode !== undefined ? { secure_send_mode: op.secure_send_mode } : {}),
          },
          commit: commitWithSessionRenewal,
          result: {
            status: 'settled',
            outcome: {
              status: 'done',
              action: 'setup',
              summary: 'Policy updated',
              detail: { secure_send_mode: nextMode },
            },
          },
        };
      });
    }

    if (op.op === 'set_limit') {
      const value = op.limit_value;
      if (
        typeof op.limit_name !== 'string' ||
        !op.limit_name.trim() ||
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < 0
      ) {
        throw new EngineApiError('bad_request', 'Invalid limit_name or limit_value');
      }
      const known = deps.limits.entries.find((entry) => entry.name === op.limit_name);
      if (!known) {
        throw new EngineApiError('not_found', `Unknown limit "${op.limit_name}"`);
      }
      const limitsPath = join(deps.dataDir, 'limits.yaml');
      const outcome = await deps.policy.transact<ManageExecution>(async (currentPolicy) => {
        const persisted = await loadLimitsFromDataDir(
          deps.dataDir,
          currentPolicy.approved_limit_raises,
        );
        const entry = persisted.entries.find((e) => e.name === known.name)!;
        const needsTap =
          entry.requiresOwnerTapToRaise && value > entry.defaultValue && value > entry.value;
        const gated = tapDecision(tap, needsTap, {
          status: 'needs_tap',
          kind: 'raise_privacy_limit',
          summary: `Raising ${entry.name} to ${value} requires owner approval`,
          metadata: { limit_name: entry.name, limit_value: value },
        });
        if (gated) return { write: false, result: gated };
        const nextOverrides = { ...persisted.overrides, [entry.name]: value };
        const yamlBody = `${Object.entries(nextOverrides)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n')}\n`;
        const settled: ManageExecution = {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'setup',
            summary: `Limit ${entry.name} saved as ${value}; engine restarting to apply it.`,
          },
        };
        const prevApproved = currentPolicy.approved_limit_raises[entry.name];
        const updateCap =
          needsTap ||
          (entry.requiresOwnerTapToRaise && prevApproved !== undefined && value < prevApproved);
        if (updateCap) {
          return {
            write: true,
            patch: { approved_limit_raises: { [entry.name]: value } },
            companionWrites: [{ filePath: limitsPath, content: yamlBody }],
            commit: commitWithSessionRenewal,
            result: settled,
          };
        }
        await commitWithSessionRenewal([{ filePath: limitsPath, content: yamlBody }]);
        return { write: false, result: settled };
      });
      if (outcome.status === 'settled') {
        await deps.requestRestart();
      }
      return outcome;
    }

    throw new EngineApiError('not_found', `Setup op "${op.op}" is not an engine setting`);
  };

  return {
    handles(operation: ManageOperation): boolean {
      if (operation.action === 'status' || operation.action === 'doctor') return true;
      return operation.action === 'setup' && ENGINE_SETUP_OPS.has(operation.op);
    },
    async execute(operation, _caller, tap) {
      if (operation.action === 'status') {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const data = await buildStatus();
        return {
          status: 'settled',
          outcome: { status: 'done', action: 'status', summary: data.summary_line, data },
        };
      }
      if (operation.action === 'doctor') {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const qs = await deps.queue.status();
        const doc = await runEngineDoctor({
          readyForReads: deps.getHealth().ready_for_reads,
          port: deps.getPort(),
          storeOpen: deps.isStoreOpen(),
          tokens: await deps.tokens.list(),
          passkeys: deps.unlock.listPasskeys(),
          limits: deps.limits,
          journalClearOwedSince: qs.journal_clear_owed_since,
          inspectUnsandboxedShell:
            deps.inspectUnsandboxedShell ?? (() => defaultInspectUnsandboxedShell(deps.homeDir)),
        });
        return { status: 'settled', outcome: { status: 'done', action: 'doctor', ...doc } };
      }
      if (operation.action === 'setup') {
        return executeSetup(operation, tap);
      }
      throw new EngineApiError('not_found', `Manage action "${operation.action}" not handled`);
    },
  };
}
