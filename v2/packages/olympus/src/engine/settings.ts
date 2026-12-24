// Engine settings ManageExecutor (Walls 2 & 3, Amendments 11, 13, 16).
// Every management call has one commit point; tap: 'check' writes nothing.

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ApprovedLimitRaises,
  type CallerContext,
  type ConnectorRegistryView,
  type Extractor,
  type LimitName,
  loadLimitsFromDataDir,
  mergeLimitsOverrides,
  type ModelRouter,
  parseLimitsYaml,
  type Queue,
  type QueueStageCounts,
  type ReadScope,
  type ReconcileIngestionResult,
  type ResolvedLimits,
  type Store,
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
  DoctorExtractorEntry,
  DoctorIngestionReport,
  HealthResponse,
  ManageOperation,
  ManageSetupOp,
  StatusAvailableConnector,
  StatusResponse,
} from './api-types.ts';
import type { BackgroundStartPart } from './deps.ts';
import { type PolicyStore, reconcileApprovedLimitRaises, writeFileAtomic } from './policy.ts';
import { runEngineDoctor } from './service-files.ts';
import type { TokenManager } from './tokens.ts';
import type { UnlockManager } from './unlock.ts';

const ENGINE_SETUP_OPS = new Set<ManageSetupOp['op']>([
  'open_dashboard_link',
  'set_policy',
  'set_limit',
  'prioritize_judge',
]);

export interface SettingsExecutorDeps {
  readonly dataDir: string;
  readonly dashboardBaseUrl: string;
  readonly homeDir?: string;
  readonly isHeadlessSession?: boolean;
  readonly engineVersion: string;
  readonly limits: ResolvedLimits;
  readonly policy: PolicyStore;
  readonly tokens: TokenManager;
  readonly unlock: UnlockManager;
  readonly queue: Queue;
  readonly models: ModelRouter;
  readonly store?: Store;
  readonly elevatedScope?: ReadScope;
  readonly extractors?: readonly Extractor[];
  readonly connectorRegistry?: ConnectorRegistryView;
  readonly getGate: () => Gate;
  readonly getStatusParts: () => StatusParts;
  readonly getHealth: () => HealthResponse;
  readonly getPort: () => number;
  readonly isStoreOpen: () => boolean;
  readonly getFailedBackgroundParts: () => readonly BackgroundStartPart[];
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
  const requireGateCaller = (caller: CallerContext): GateCaller => {
    const active = activeGateCaller.getStore();
    if (!active || active.token.id !== caller.surface_token_id) {
      throw new EngineApiError('engine_unavailable', 'No active request caller');
    }
    return active;
  };

  const buildStatus = async (caller: CallerContext): Promise<StatusResponse> => {
    const health = deps.getHealth();
    const statusParts = deps.getStatusParts();
    const gateCaller = requireGateCaller(caller);
    const [
      sources,
      gateNeeds,
      spending,
      downloading_models,
      estimated_remaining_ms,
      qs,
      model_config,
    ] = await Promise.all([
      statusParts.sources(),
      deps.getGate().needsYou(gateCaller),
      statusParts.spending(),
      statusParts.downloadingModels(),
      statusParts.estimatedRemainingMs(),
      deps.queue.status(),
      statusParts.modelConfig ? statusParts.modelConfig() : Promise.resolve(undefined),
    ]);
    const needs_you = [...gateNeeds];
    const seenReconnect = new Set(
      needs_you.filter((n) => n.kind === 'reconnect_source').map((n) => n.target_id),
    );
    for (const src of sources) {
      if (src.status !== 'auth_error' && src.status !== 'needs_owner') continue;
      if (seenReconnect.has(src.source)) continue;
      seenReconnect.add(src.source);
      const label = src.display_name || src.source;
      const isMigratedNeverSynced = src.last_success_at === null && src.item_count > 0;
      needs_you.push({
        id: `reconnect:${src.account_id}`,
        kind: 'reconnect_source',
        target_id: src.source,
        title: `${label} needs sign-in`,
        detail: isMigratedNeverSynced
          ? 'Migrated items are indexed, but this source has not signed in yet; reconnect to resume syncing new items.'
          : src.status === 'auth_error'
            ? 'Authentication expired; reconnect to resume syncing new items.'
            : 'This source needs your attention before syncing can continue.',
        action_label: 'Reconnect',
      });
    }
    const seenCap = new Set(
      needs_you.filter((n) => n.kind === 'spending_cap').map((n) => n.target_id),
    );
    for (const sp of spending) {
      if (sp.cap_microusd === null || sp.spent_microusd < sp.cap_microusd) continue;
      if (seenCap.has(sp.bucket)) continue;
      seenCap.add(sp.bucket);
      needs_you.push({
        id: `spending_cap:${sp.bucket}`,
        kind: 'spending_cap',
        target_id: sp.bucket,
        title: `${sp.bucket} reached its daily spending cap`,
        detail: 'Continue or raise the daily cap to resume work in this bucket.',
        action_label: 'Continue',
      });
    }
    const connectedBySource = new Map<string, number>();
    for (const src of sources) {
      connectedBySource.set(src.source, (connectedBySource.get(src.source) ?? 0) + 1);
    }
    const available_connectors: readonly StatusAvailableConnector[] | undefined =
      deps.connectorRegistry
        ? deps.connectorRegistry.descriptors
            .map((d) => ({
              source_id: d.sourceId,
              display_name: d.displayName,
              auth_kind: d.auth.kind,
              connected_count: connectedBySource.get(d.sourceId) ?? 0,
              ...(d.parts.some((p) => p.freshness.mode === 'push') ? { push_supported: true } : {}),
              ...(d.auth.kind === 'api_key'
                ? {
                    auth_label: d.auth.label,
                    ...(d.auth.help_url ? { auth_help_url: d.auth.help_url } : {}),
                  }
                : {}),
            }))
            .sort((a, b) => a.display_name.localeCompare(b.display_name))
        : undefined;
    const tp = qs.throughput;
    const effectiveRemainingMs = estimated_remaining_ms ?? tp?.estimated_remaining_ms ?? null;
    return {
      engine_version: deps.engineVersion,
      uptime_ms: health.uptime_ms,
      summary_line:
        needs_you.length === 1
          ? '1 item needs you'
          : needs_you.length > 1
            ? `${needs_you.length} items need you`
            : 'All sources healthy',
      sources,
      ...(available_connectors ? { available_connectors } : {}),
      needs_you,
      in_progress: {
        extracting: stageActive(qs.stages.extract),
        judging: stageActive(qs.stages.judge),
        embedding: stageActive(qs.stages.embed),
        downloading_models,
        estimated_remaining_ms: effectiveRemainingMs,
        ...(tp
          ? {
              extract_per_min: tp.extract_per_min,
              judge_per_min: tp.judge_per_min,
              embed_per_min: tp.embed_per_min,
              total_per_min: tp.total_per_min,
            }
          : {}),
        ...(qs.judge_priority && qs.judge_priority.length > 0
          ? { judge_priority: qs.judge_priority }
          : {}),
      },
      spending,
      models: deps.models.listJobAssignments(),
      ...(model_config ? { model_config } : {}),
      limits: deps.limits.entries,
      ...(deps.limits.unapprovedRaises.length > 0
        ? { unapproved_limit_raises: deps.limits.unapprovedRaises }
        : {}),
    };
  };

  const executeSetup = async (op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> => {
    if (op.op === 'prioritize_judge') {
      if (tap === 'check') return { status: 'no_tap_needed' };
      if (op.clear) {
        const cleared = deps.queue.clearJudgePriority ? deps.queue.clearJudgePriority() : [];
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'setup',
            summary:
              cleared.length > 0
                ? `Cleared ${cleared.length} judge priority target(s).`
                : 'No active judge priority targets.',
            detail: { cleared },
          },
        };
      }
      if (!deps.queue.prioritizeJudge) {
        throw new EngineApiError(
          'engine_unavailable',
          'Queue does not support judge prioritization',
        );
      }
      const conversationId = op.conversation_id?.trim() || undefined;
      const accountId = op.account_id?.trim() || undefined;
      const source = op.source?.trim() || undefined;
      if (!conversationId && !accountId && !source) {
        throw new EngineApiError(
          'bad_request',
          'prioritize_judge requires conversation, conversation_id, account_id, source, or clear: true.',
        );
      }
      const res = await deps.queue.prioritizeJudge({
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(accountId ? { account_id: accountId } : {}),
        ...(source ? { source } : {}),
      });
      const scopeDesc = conversationId
        ? `conversation ${conversationId}`
        : accountId
          ? `account ${accountId}`
          : `source ${source}`;
      return {
        status: 'settled',
        outcome: {
          status: 'done',
          action: 'setup',
          summary: `Prioritized judging for ${scopeDesc} (${res.pending_in_scope} pending item(s)).`,
          detail: {
            pending_in_scope: res.pending_in_scope,
            targets: res.targets,
          },
        },
      };
    }

    if (op.op === 'open_dashboard_link') {
      if (tap === 'check') return { status: 'no_tap_needed' };
      const link = await deps.unlock.createOneTimeLink('/', false);
      const dashboard_url = new URL(
        `/?link=${encodeURIComponent(link.token)}`,
        deps.dashboardBaseUrl,
      ).toString();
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

          const writeLimitsFile =
            nextYamlText !== null ? () => writeFileAtomic(limitsPath, nextYamlText) : null;
          const writeApproval = needsPolicyWrite
            ? async () => {
                latestPolicy = await writePolicy({
                  approved_limit_raises: { [entry.name]: value },
                });
              }
            : null;
          const [firstWrite, commitWrite] = policyBinds
            ? [writeLimitsFile, writeApproval]
            : [writeApproval, writeLimitsFile];

          if (firstWrite) {
            try {
              await firstWrite();
            } catch (err) {
              throw new EngineApiError('internal_error', 'Failed to save limits', undefined, {
                cause: err,
              });
            }
          }
          let commitErr: unknown = null;
          if (commitWrite) {
            try {
              await commitWrite();
            } catch (err) {
              commitErr = err;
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
        let reconciled: ReconcileIngestionResult | undefined;
        if (operation.fix && deps.queue.reconcileIngestion) {
          reconciled = await deps.queue.reconcileIngestion({ force: true });
        }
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
        let ingestion: DoctorIngestionReport | undefined;
        if (operation.ingestion && deps.store?.getIngestionAudit && deps.elevatedScope) {
          const audit = await deps.store.getIngestionAudit(deps.elevatedScope);
          const extractorEntries: DoctorExtractorEntry[] = (deps.extractors ?? []).map((ext) => {
            const doc = ext.doctor?.();
            return {
              name: ext.name,
              capability_version: ext.capabilityVersion ?? '1',
              supported_mime_count: ext.supportedMimeTypes.length,
              ...(doc ? { doctor: doc } : {}),
            };
          });
          ingestion = {
            ...audit,
            extractors: extractorEntries,
            see_model_configured: deps.models.getActiveModel('see') !== null,
            transcribe_model_configured: deps.models.getActiveModel('transcribe') !== null,
            ...(reconciled ? { reconciled } : {}),
          };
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
          failedBackgroundParts: deps.getFailedBackgroundParts(),
          homeDir: deps.homeDir,
          dataDir: deps.dataDir,
          platform: process.platform,
          isHeadlessSession: deps.isHeadlessSession,
          ingestion,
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
