// Engine settings ManageExecutor (Walls 2 & 3, Amendments 11, 13, 16).
// Every management call has one commit point; tap: 'check' writes nothing.

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ApprovedLimitRaises,
  type CallerContext,
  type LimitName,
  loadLimitsFromDataDir,
  mergeLimitsOverrides,
  type ModelRouter,
  parseLimitsYaml,
  type Queue,
  type QueueStageCounts,
  type ResolvedLimits,
  type SurfaceTokenRecord,
  type TurnFacts,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type Gate,
  type GateCaller,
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
import { type PolicyStore, reconcileApprovedLimitRaises, writeFileAtomic } from './policy.ts';
import { defaultInspectUnsandboxedShell, runEngineDoctor } from './service-files.ts';
import type { TokenManager } from './tokens.ts';
import type { UnlockManager } from './unlock.ts';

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
  readonly getGate: () => Gate;
  readonly getStatusParts: () => StatusParts;
  readonly getHealth: () => HealthResponse;
  readonly getPort: () => number;
  readonly isStoreOpen: () => boolean;
  readonly inspectUnsandboxedShell?: () => Promise<UnsandboxedShellObservation>;
  readonly requestRestart: () => Promise<void> | void;
}

const activeGateCaller = new AsyncLocalStorage<GateCaller>();

export function runWithActiveGateCaller<T>(caller: GateCaller, fn: () => Promise<T>): Promise<T> {
  return activeGateCaller.run(caller, fn);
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

function requestedValuesFromResolved(resolved: ResolvedLimits): Record<LimitName, number> {
  const values: Record<string, number> = { ...resolved.values };
  for (const detail of resolved.unapprovedRaiseDetails) {
    values[detail.name] = detail.requested;
  }
  return values as Record<LimitName, number>;
}

function editSingleLimitRow(
  existingText: string | null,
  name: LimitName,
  value: number,
  limitsPath: string,
): string {
  if (existingText === null || existingText.length === 0) {
    return `${name}: ${value}\n`;
  }
  const lines = existingText.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const lineRe = new RegExp(
    `^([ \\t]*)${name}[ \\t]*:[ \\t]*([^\\r\\n]*?)([ \\t]+#[^\\r\\n]*)?(\\r?\\n?)$`,
  );
  let matchIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lineRe.test(lines[i]!)) {
      if (matchIdx !== -1) {
        throw new EngineApiError(
          'bad_request',
          `Cannot update ${name} in ${limitsPath}: multiple matching rows found`,
        );
      }
      matchIdx = i;
    }
  }
  if (matchIdx >= 0) {
    const match = lineRe.exec(lines[matchIdx]!)!;
    const [, indent = '', , trailingComment = '', eol = ''] = match;
    const nextLines = [...lines];
    nextLines[matchIdx] = `${indent}${name}: ${value}${trailingComment}${eol}`;
    return nextLines.join('');
  }
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const prefix = existingText.endsWith('\n') ? existingText : `${existingText}${eol}`;
  return `${prefix}${name}: ${value}${eol}`;
}

function prepareLimitsYamlUpdate(
  existingText: string | null,
  beforeResolved: ResolvedLimits,
  approvedRaises: ApprovedLimitRaises,
  name: LimitName,
  value: number,
  limitsPath: string,
): string {
  const nextText = editSingleLimitRow(existingText, name, value, limitsPath);
  let afterResolved: ResolvedLimits;
  try {
    afterResolved = parseLimitsYaml(nextText, approvedRaises);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new EngineApiError(
      'bad_request',
      `Cannot update ${name} in ${limitsPath} with a single-line edit: ${detail}`,
      undefined,
      { cause: err },
    );
  }
  const beforeRequested = requestedValuesFromResolved(beforeResolved);
  const afterRequested = requestedValuesFromResolved(afterResolved);
  for (const entry of beforeResolved.entries) {
    const expected = entry.name === name ? value : beforeRequested[entry.name];
    if (afterRequested[entry.name] !== expected) {
      throw new EngineApiError(
        'bad_request',
        `Cannot update ${name} in ${limitsPath} without altering other rows`,
      );
    }
  }
  return nextText;
}

export function createEngineSettingsExecutor(deps: SettingsExecutorDeps): ManageExecutor {
  const resolveGateCaller = async (caller: CallerContext): Promise<GateCaller> => {
    const active = activeGateCaller.getStore();
    if (active && active.token.id === caller.surface_token_id) return active;
    const listed = await deps.tokens.list();
    const token: SurfaceTokenRecord = listed.find((t) => t.id === caller.surface_token_id) ?? {
      id: caller.surface_token_id,
      surface: caller.surface,
      label: caller.surface,
      is_secure_model_agent: caller.is_secure_model_agent,
      may_vouch_owner_turn: caller.sender_is_owner,
      approval_channels: [],
      created_at: 0,
      revoked_at: null,
    };
    const turn: TurnFacts = {
      session_id: caller.session_id,
      ...(caller.turn_id !== undefined ? { turn_id: caller.turn_id } : {}),
      session_kind: caller.session_kind,
      sender_is_owner: caller.sender_is_owner,
      ...(caller.scheduled_job !== undefined ? { scheduled_job: caller.scheduled_job } : {}),
      supports_direct_send: caller.supports_direct_send,
      approval_channel: caller.approval_channel,
    };
    return {
      token,
      turn,
      unlock: {
        unlocked: caller.session_kind === 'dashboard' && caller.sender_is_owner,
        fresh_touch: false,
      },
    };
  };

  const buildStatus = async (caller: CallerContext): Promise<StatusResponse> => {
    const health = deps.getHealth();
    const statusParts = deps.getStatusParts();
    const gateCaller = await resolveGateCaller(caller);
    const [sources, needs_you, spending, downloading_models, estimated_remaining_ms, qs] =
      await Promise.all([
        statusParts.sources(),
        deps.getGate().needsYou(gateCaller),
        statusParts.spending(),
        statusParts.downloadingModels(),
        statusParts.estimatedRemainingMs(),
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
      const link = await deps.unlock.createOneTimeLink('/', false);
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
      const outcome = await deps.policy.transact<ManageExecution>(
        async (currentPolicy, writePolicy) => {
          let latestPolicy = currentPolicy;
          let existingText: string | null = null;
          try {
            existingText = await readFile(limitsPath, 'utf8');
          } catch (err) {
            if ((err as { code?: unknown } | null)?.code !== 'ENOENT') {
              throw new EngineApiError('internal_error', 'Failed to save limits', undefined, {
                cause: err,
              });
            }
          }
          let persisted: ResolvedLimits;
          try {
            persisted =
              existingText === null
                ? mergeLimitsOverrides(undefined, latestPolicy.approved_limit_raises)
                : parseLimitsYaml(existingText, latestPolicy.approved_limit_raises);
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new EngineApiError(
              'bad_request',
              `Cannot update ${known.name} in ${limitsPath}: ${detail}`,
              undefined,
              { cause: err },
            );
          }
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

          const beforeRequested = requestedValuesFromResolved(persisted);
          const fileValue = beforeRequested[entry.name];
          const currentApproval = latestPolicy.approved_limit_raises[entry.name];
          const effectiveApproval =
            currentApproval !== undefined && currentApproval > entry.defaultValue
              ? currentApproval
              : entry.defaultValue;
          const needsLimitsWrite = fileValue !== value;
          const needsPolicyWrite = needsTap && currentApproval !== value;
          const policyBinds = needsTap && fileValue > effectiveApproval;

          const nextYamlText = needsLimitsWrite
            ? prepareLimitsYamlUpdate(
                existingText,
                persisted,
                latestPolicy.approved_limit_raises,
                entry.name,
                value,
                limitsPath,
              )
            : null;

          let commitErr: unknown = null;
          if (policyBinds) {
            if (nextYamlText !== null) {
              try {
                await writeFileAtomic(limitsPath, nextYamlText);
              } catch (err) {
                throw new EngineApiError('internal_error', 'Failed to save limits', undefined, {
                  cause: err,
                });
              }
            }
            if (needsPolicyWrite) {
              try {
                latestPolicy = await writePolicy({
                  approved_limit_raises: { [entry.name]: value },
                });
              } catch (err) {
                commitErr = err;
              }
            }
          } else {
            if (needsPolicyWrite) {
              try {
                latestPolicy = await writePolicy({
                  approved_limit_raises: { [entry.name]: value },
                });
              } catch (err) {
                throw new EngineApiError('internal_error', 'Failed to save limits', undefined, {
                  cause: err,
                });
              }
            }
            if (nextYamlText !== null) {
              try {
                await writeFileAtomic(limitsPath, nextYamlText);
              } catch (err) {
                commitErr = err;
              }
            }
          }

          try {
            await reconcileApprovedLimitRaises(deps.dataDir, latestPolicy, writePolicy);
          } catch (reconcileErr) {
            console.error('[olympus-engine] policy approval reconcile failed:', reconcileErr);
          }

          if (commitErr !== null) {
            throw new EngineApiError('internal_error', 'Failed to save limits', undefined, {
              cause: commitErr,
            });
          }

          return {
            write: false,
            result: {
              status: 'settled',
              outcome: {
                status: 'done',
                action: 'setup',
                summary: `Limit ${entry.name} saved as ${value}; engine restarting to apply it.`,
              },
            },
          };
        },
      );
      if (outcome.status === 'settled') {
        try {
          await deps.requestRestart();
        } catch (err) {
          console.error('[olympus-engine] restart request failed after limit commit:', err);
          return {
            status: 'settled',
            outcome: {
              status: 'done',
              action: 'setup',
              summary: `Limit ${known.name} saved as ${value}; restart the engine to apply it.`,
            },
          };
        }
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
    async execute(operation, caller, tap) {
      if (operation.action === 'status') {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const data = await buildStatus(caller);
        return {
          status: 'settled',
          outcome: { status: 'done', action: 'status', summary: data.summary_line, data },
        };
      }
      if (operation.action === 'doctor') {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const qs = await deps.queue.status();
        let pendingRestartLimits: LimitName[] = [];
        let savedLimitsError: string | undefined;
        try {
          const saved = await loadLimitsFromDataDir(
            deps.dataDir,
            deps.policy.get().approved_limit_raises,
          );
          pendingRestartLimits = saved.entries
            .filter((entry) => entry.value !== deps.limits.values[entry.name])
            .map((entry) => entry.name);
        } catch (err) {
          savedLimitsError = err instanceof Error ? err.message : String(err);
        }
        const doc = await runEngineDoctor({
          readyForReads: deps.getHealth().ready_for_reads,
          port: deps.getPort(),
          storeOpen: deps.isStoreOpen(),
          tokens: await deps.tokens.list(),
          passkeys: deps.unlock.listPasskeys(),
          limits: deps.limits,
          pendingRestartLimits,
          savedLimitsError,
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
