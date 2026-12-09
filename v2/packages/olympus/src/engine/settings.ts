// Engine settings ManageExecutor (Walls 2 & 3, Amendments 11, 13, 16).
// Every check and the write it guards happen in one serialized step; tap: 'check' writes nothing.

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
import { type PolicyStore, writeFileAtomic } from './policy.ts';
import { defaultInspectUnsandboxedShell, runEngineDoctor } from './service-files.ts';
import type { TokenManager } from './tokens.ts';
import type { UnlockManager } from './unlock.ts';

const ENGINE_SETUP_OPS = new Set<ManageSetupOp['op']>([
  'open_dashboard_link',
  'set_policy',
  'set_limit',
  'register_secure_agent',
  'revoke_secure_agent',
]);

export interface SettingsExecutorDeps {
  readonly dataDir: string;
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

  const executeSetup = async (op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> => {
    if (op.op === 'open_dashboard_link') {
      if (tap === 'check') return { status: 'no_tap_needed' };
      const link = deps.unlock.createOneTimeLink('/', false);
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
      const known = op.limit_name
        ? deps.limits.entries.find((entry) => entry.name === op.limit_name)
        : undefined;
      if (!known || typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new EngineApiError('bad_request', 'Invalid limit_name or limit_value');
      }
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
            afterWrite: () => writeFileAtomic(join(deps.dataDir, 'limits.yaml'), yamlBody),
            result: settled,
          };
        }
        await writeFileAtomic(join(deps.dataDir, 'limits.yaml'), yamlBody);
        return { write: false, result: settled };
      });
      if (outcome.status === 'settled') {
        await deps.requestRestart();
      }
      return outcome;
    }

    if (op.op === 'register_secure_agent') {
      const name = op.agent_name?.trim();
      if (!name) throw new EngineApiError('bad_request', 'agent_name is required');
      const gated = tapDecision(tap, true, {
        status: 'needs_tap',
        kind: 'register_secure_agent',
        summary: `Registering secure-model agent "${name}" requires owner approval`,
        metadata: { agent_name: name },
      });
      if (gated) return gated;
      const issued = await deps.tokens.issue({
        surface: 'openclaw',
        label: name,
        is_secure_model_agent: true,
        may_vouch_owner_turn: true,
        approval_channels: [],
      });
      return {
        status: 'settled',
        outcome: {
          status: 'done',
          action: 'setup',
          summary: `Registered secure-model agent ${issued.record.label}`,
          detail: { token_id: issued.record.id, token: issued.token, record: issued.record },
        },
      };
    }

    if (op.op === 'revoke_secure_agent') {
      if (tap === 'check') return { status: 'no_tap_needed' };
      const target = op.agent_name?.trim() || op.account_id?.trim();
      if (!target) throw new EngineApiError('bad_request', 'agent_name is required');
      const revoked = await deps.tokens.revoke(target);
      if (!revoked) throw new EngineApiError('not_found', 'Token not found');
      return {
        status: 'settled',
        outcome: { status: 'done', action: 'setup', summary: `Revoked token ${target}` },
      };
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
          inspectUnsandboxedShell: deps.inspectUnsandboxedShell ?? defaultInspectUnsandboxedShell,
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
