// OpenClaw-specific refusal strings, limit bootstrap, and transport option resolution (Plan 11.8, R27).
import type { LimitName, Limits, ResolvedLimitEntry } from '@olympus/memory-core';
import type { ApiErrorCode } from '../../engine/api-types.ts';
import { ENV_PORT } from '../../install-defaults.ts';
import {
  EngineApiError,
  EngineUnavailableError,
  assertLoopbackBaseUrl,
  assertNotReservedPort,
  resolveLoopbackBaseUrl,
  transportBinary,
  transportJson,
  type TransportBinaryResult,
  type TransportCallOptions,
} from '../http-client.ts';
import type { OpenClawTransportOptions } from './types.ts';

export {
  EngineApiError,
  EngineUnavailableError,
  assertLoopbackBaseUrl,
  resolveLoopbackBaseUrl,
  transportBinary,
  transportJson,
  type TransportBinaryResult,
  type TransportCallOptions,
};

const DIGITS_ONLY_RE = /^[0-9]+$/;

const REQUIRED_SURFACE_LIMITS: readonly LimitName[] = [
  'SURFACE_WAIT_BUDGET_MS',
  'MODEL_CONNECT_TIMEOUT_MS',
  'ASYNC_CALL_TTL_MS',
  'OPENCLAW_APPROVAL_CARD_WAIT_MS',
  'LIST_DEFAULT_LIMIT',
  'LIST_MAX_LIMIT',
  'READ_MAX_ITEMS',
  'READ_DEFAULT_WINDOW_MESSAGES',
  'READ_MAX_WINDOW_MESSAGES',
  'SEARCH_DEFAULT_LIMIT',
  'SEARCH_MAX_LIMIT',
];

export const ENGINE_UNAVAILABLE_MESSAGE =
  "Olympus isn't running on this machine. " +
  'Start it with `olympus start` (or check `olympus status`).';

export const REFUSAL_MESSAGES: Readonly<Record<ApiErrorCode, string>> = {
  bad_request: 'The Olympus engine rejected this request as invalid.',
  unauthorized:
    'The Olympus engine refused this surface token. Check that Olympus and OpenClaw are paired.',
  forbidden: 'The Olympus engine refused this request.',
  unlock_required: 'Olympus is locked. The owner needs to unlock Olympus before continuing.',
  fresh_touch_required: 'Olympus requires a fresh owner touch in the dashboard before continuing.',
  approval_required: 'Owner approval is required before Olympus can continue.',
  spending_cap_reached: 'Olympus reached its spending cap for this request.',
  not_found: 'The requested Olympus item or route was not found.',
  rate_limited: 'The Olympus engine is rate limiting requests. Try again shortly.',
  model_error:
    'The Olympus answer model failed to respond. Olympus is still running — try again, narrow the scope, or use list/read.',
  engine_unavailable: ENGINE_UNAVAILABLE_MESSAGE,
  internal_error: 'The Olympus engine encountered an internal error.',
};

export type ApprovalDecisionAction = 'approve' | 'deny';
export type ApprovalDecisionFailureKind = ApiErrorCode | 'unconfirmed_decision';

const DECISION_FAILURE_MESSAGES: Readonly<Record<ApprovalDecisionFailureKind, string>> = {
  ...REFUSAL_MESSAGES,
  unconfirmed_decision: 'The Olympus engine did not confirm the requested approval state.',
};

export interface FailedApprovalDecision {
  readonly decision: ApprovalDecisionAction;
  readonly kind: ApprovalDecisionFailureKind;
}

const DECISION_NOUN: Readonly<Record<ApprovalDecisionAction, string>> = {
  approve: 'approval',
  deny: 'denial',
};

export class UnconfirmedDecisionError extends Error {
  readonly code = 'unconfirmed_decision' as const;
  constructor(message = DECISION_FAILURE_MESSAGES.unconfirmed_decision) {
    super(message);
    this.name = 'UnconfirmedDecisionError';
  }
}

export function classifyRefusalKind(err: unknown): ApprovalDecisionFailureKind {
  if (err instanceof UnconfirmedDecisionError) return 'unconfirmed_decision';
  if (err instanceof EngineUnavailableError) return 'engine_unavailable';
  if (err instanceof EngineApiError) return err.code;
  return 'internal_error';
}

export function formatDecisionFailureNotice(failure: FailedApprovalDecision): string {
  return (
    `The owner's ${DECISION_NOUN[failure.decision]} decision was not recorded by Olympus; ` +
    `the item is still waiting under Needs you. ${DECISION_FAILURE_MESSAGES[failure.kind]}`
  );
}

/** Builds a frozen Limits object from StatusResponse.limits without touching DEFAULT_LIMITS. */
export function limitsFromStatusEntries(entries: readonly ResolvedLimitEntry[]): Limits {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Engine status response is missing limits.');
  }
  const record: Record<string, number> = {};
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.name !== 'string' ||
      !Number.isInteger(entry.value) ||
      entry.value < 0
    ) {
      throw new Error('Engine status response contains an invalid limit entry.');
    }
    record[entry.name] = entry.value;
  }
  for (const name of REQUIRED_SURFACE_LIMITS) {
    if (!(name in record)) {
      throw new Error(`Engine status response is missing required limit "${name}".`);
    }
  }
  return Object.freeze(record) as Limits;
}

export interface ResolvedInstallEndpoint {
  readonly host: string;
  readonly port: number;
}

export function parseConfigPort(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return DIGITS_ONLY_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
  }
  return Number.NaN;
}

export function resolveTransportOptions(
  options: OpenClawTransportOptions,
  pluginConfig: unknown,
  install?: ResolvedInstallEndpoint,
): OpenClawTransportOptions {
  const cfg =
    pluginConfig && typeof pluginConfig === 'object' && !Array.isArray(pluginConfig)
      ? (pluginConfig as Record<string, unknown>)
      : {};
  const cfgBase = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim() || undefined : undefined;
  const cfgPort = parseConfigPort(cfg.port);
  if (cfgPort !== undefined) {
    assertNotReservedPort(cfgPort, 'pluginConfig.port');
  }
  const cfgToken =
    typeof cfg.bearerToken === 'string' ? cfg.bearerToken.trim() || undefined : undefined;
  const cfgSecureToken =
    typeof cfg.secureBearerToken === 'string'
      ? cfg.secureBearerToken.trim() || undefined
      : undefined;
  let baseUrl = options.baseUrl ?? cfgBase;
  if (baseUrl === undefined && install) {
    assertNotReservedPort(install.port, cfgPort !== undefined ? 'pluginConfig.port' : ENV_PORT);
    baseUrl = `http://${install.host}:${install.port}`;
  }
  if (baseUrl !== undefined) {
    baseUrl = assertLoopbackBaseUrl(baseUrl);
  }
  const bearerToken = options.bearerToken ?? cfgToken;
  const secureBearerToken = options.secureBearerToken ?? cfgSecureToken;
  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    ...(secureBearerToken !== undefined ? { secureBearerToken } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
}
