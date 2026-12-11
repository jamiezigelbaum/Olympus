// Named limits (Plan §13, R28): sole table of timers, retries, caps, and sizes (cap: 75).
// Stall timers fire only on silence/stall, never on progressing work.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import yaml from 'js-yaml';

export const LIMITS_MAX_COUNT = 75;

export const DEFAULT_LIMITS = {
  LIST_DEFAULT_LIMIT: 20,
  LIST_MAX_LIMIT: 100,
  TOTAL_MATCHING_CAP: 1_000,
  READ_MAX_ITEMS: 20,
  READ_DEFAULT_WINDOW_MESSAGES: 50,
  READ_MAX_WINDOW_MESSAGES: 200,
  SEARCH_DEFAULT_LIMIT: 20,
  SEARCH_MAX_LIMIT: 50,
  SEARCH_FTS_CANDIDATES: 200,
  SEARCH_VECTOR_CANDIDATES: 200,
  RERANK_MAX_CANDIDATES: 50,
  PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 10, // owner tap to raise
  TURN_FALLBACK_WINDOW_MS: 600_000,
  PRIVATE_MODEL_ANSWER_FLOW_CHARS: 1_500, // owner tap to raise
  PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6_000, // owner tap to raise
  APPROVAL_EXPIRY_MS: 600_000,
  OPENCLAW_APPROVAL_CARD_WAIT_MS: 120_000,
  DIRECT_SEND_MAX_INLINE_PARTS: 3,
  DIRECT_SEND_PART_MAX_CHARS: 3_800,
  TOOL_RESULT_VERBATIM_MAX_CHARS: 45_000,
  ONE_TIME_DASHBOARD_LINK_TTL_MS: 300_000,
  DASHBOARD_SESSION_TTL_MS: 2_592_000_000,
  CHUNK_TARGET_CHARS: 1_600,
  CHUNK_OVERLAP_CHARS: 200,
  CHAT_STRETCH_MAX_MESSAGES: 8,
  CHAT_STRETCH_MAX_GAP_MS: 1_800_000,
  WORK_MAX_ATTEMPTS: 5,
  WORK_RETRY_BASE_MS: 30_000,
  WORK_RETRY_MAX_MS: 3_600_000,
  JUDGE_BATCH_SIZE: 8,
  JUDGE_WINDOW_OVERLAP_CHARS: 400,
  LAPTOP_IDLE_THRESHOLD_MS: 300_000,
  LAPTOP_TRICKLE_CONCURRENCY: 1,
  SLOW_SQL_LOG_MS: 50,
  MODEL_STREAM_STALL_MS: 30_000,
  MODEL_CONNECT_TIMEOUT_MS: 10_000,
  LOCAL_MODEL_IDLE_SHUTDOWN_MS: 600_000,
  SURFACE_WAIT_BUDGET_MS: 25_000,
  ASYNC_CALL_TTL_MS: 900_000,
  DEEP_READ_MAX_SECTIONS: 40,
  ANSWER_CONTEXT_RESERVE_TOKENS: 1_024,
  LABEL_CHECK_SAMPLE_SIZE: 20,
  ACCOUNT_STALE_MISSED_INTERVALS: 3,
  ON_ASK_FRESHNESS_MIN_AGE_MS: 600_000,
  ON_ASK_FRESHNESS_WAIT_MS: 3_000,
  X_BOOKMARKS_DAILY_CAP_MICROUSD: 500_000,
  PROVIDER_DAILY_CAP_MICROUSD: 5_000_000,
  CONNECTOR_HTTP_STALL_MS: 30_000,
  CONNECTOR_HTTP_MAX_RETRIES: 4,
  CONNECTOR_OVERLAP_STOP_ITEMS: 5,
  USER_CONNECTOR_STALL_MS: 60_000,
  PUSH_BATCH_MAX_ITEMS: 500,
  DB_READER_POOL_MAX: 4,
  DB_BUSY_TIMEOUT_MS: 5_000,
  EXTRACT_MAX_FILE_BYTES: 67_108_864,
  EXTRACT_CHILD_STALL_MS: 60_000,
  PHOTO_MAX_LONG_EDGE_PX: 1_024,
  PHOTO_MIN_EDGE_PX: 64,
  PHOTO_MIN_BYTES: 1_024,
  PHOTO_CACHE_ORPHAN_TTL_MS: 86_400_000,
  AUDIT_LOG_MAX_BYTES: 52_428_800,
  UNDO_HISTORY_MAX_DAYS: 90,
  UNLOCK_FRESH_TOUCH_MS: 600_000,
  SYNC_INTERVAL_FREQUENT_MS: 900_000,
  SYNC_INTERVAL_DAILY_MS: 86_400_000,
  AUDIO_CHUNK_MAX_SECONDS: 600,
  MODEL_FIRST_BYTE_STALL_MS: 600_000,
  MODEL_TRUST_RECHECK_MS: 600_000,
  LOCAL_MODEL_START_POLL_MS: 1_000,
  API_REQUEST_MAX_BYTES: 1_048_576,
  KEYRING_COMMAND_STALL_MS: 15_000,
  HELPER_COMMAND_STALL_MS: 60_000,
  SNIPPET_MAX_CHARS: 200,
  STORE_PAGE_ROWS: 2_048,
} as const;

export type LimitName = keyof typeof DEFAULT_LIMITS;
export type Limits = { readonly [K in LimitName]: number };

export const OWNER_TAP_TO_RAISE_LIMITS: ReadonlySet<LimitName> = new Set<LimitName>([
  'PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN',
  'PRIVATE_MODEL_ANSWER_FLOW_CHARS',
  'PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS',
]);

export const requiresOwnerTapToRaise = (name: LimitName): boolean =>
  OWNER_TAP_TO_RAISE_LIMITS.has(name);

if (Object.keys(DEFAULT_LIMITS).length > LIMITS_MAX_COUNT) {
  throw new Error(`Named limits count exceeds cap ${LIMITS_MAX_COUNT}`);
}

export type ApprovedLimitRaises = Readonly<Partial<Record<LimitName, number>>>;

export interface UnapprovedLimitRaise {
  readonly name: LimitName;
  readonly requested: number;
  readonly applied: number;
  readonly defaultValue: number;
  readonly approvedCap: number | null;
}

export interface ResolvedLimitEntry {
  readonly name: LimitName;
  readonly value: number;
  readonly defaultValue: number;
  readonly overridden: boolean;
  readonly requiresOwnerTapToRaise: boolean;
}

export interface ResolvedLimits {
  readonly values: Limits;
  readonly overrides: Readonly<Partial<Record<LimitName, number>>>;
  readonly overriddenNames: readonly LimitName[];
  readonly unapprovedRaises: readonly LimitName[];
  readonly unapprovedRaiseDetails: readonly UnapprovedLimitRaise[];
  readonly entries: readonly ResolvedLimitEntry[];
}

function assertNonNegativeInteger(key: string, val: unknown, sourceLabel: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val) || val < 0) {
    throw new Error(
      `Invalid value for limit "${key}" in ${sourceLabel}: expected a non-negative integer, got ${JSON.stringify(val)}`,
    );
  }
  return val;
}

export function mergeLimitsOverrides(
  overrides: unknown,
  approvedRaises?: ApprovedLimitRaises,
): ResolvedLimits {
  if (
    overrides !== undefined &&
    (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides))
  ) {
    throw new Error('limits.yaml must contain a YAML mapping of limit names to integer values');
  }
  if (
    approvedRaises !== undefined &&
    (approvedRaises === null || typeof approvedRaises !== 'object' || Array.isArray(approvedRaises))
  ) {
    throw new Error(
      'approvedRaises must be a mapping of limit names to non-negative integer values',
    );
  }

  const raw = (overrides ?? {}) as Record<string, unknown>;
  const knownKeys = new Set<string>(Object.keys(DEFAULT_LIMITS));
  const validatedApproved = new Map<LimitName, number>();
  if (approvedRaises) {
    for (const [key, val] of Object.entries(approvedRaises)) {
      if (val === undefined) continue;
      if (!knownKeys.has(key)) throw new Error(`Unknown limit name in approvedRaises: "${key}"`);
      validatedApproved.set(key as LimitName, assertNonNegativeInteger(key, val, 'approvedRaises'));
    }
  }

  const merged: Record<string, number> = { ...DEFAULT_LIMITS };
  const appliedOverrides: Partial<Record<LimitName, number>> = {};
  const overriddenNames: LimitName[] = [];
  const unapprovedRaises: LimitName[] = [];
  const unapprovedRaiseDetails: UnapprovedLimitRaise[] = [];

  for (const [key, val] of Object.entries(raw)) {
    if (!knownKeys.has(key)) throw new Error(`Unknown limit name in limits.yaml: "${key}"`);
    const requested = assertNonNegativeInteger(key, val, 'limits.yaml');
    const name = key as LimitName;
    const defaultValue = DEFAULT_LIMITS[name];
    let applied = requested;

    if (OWNER_TAP_TO_RAISE_LIMITS.has(name) && requested > defaultValue) {
      const approvedCap = validatedApproved.get(name);
      const effectiveCap =
        approvedCap !== undefined && approvedCap > defaultValue ? approvedCap : defaultValue;
      if (requested > effectiveCap) {
        applied = effectiveCap;
        unapprovedRaises.push(name);
        unapprovedRaiseDetails.push({
          name,
          requested,
          applied,
          defaultValue,
          approvedCap: approvedCap !== undefined && approvedCap > defaultValue ? approvedCap : null,
        });
      }
    }

    merged[name] = applied;
    if (applied !== defaultValue) {
      appliedOverrides[name] = applied;
      overriddenNames.push(name);
    }
  }

  const values = Object.freeze(merged) as Limits;
  const entries: ResolvedLimitEntry[] = (Object.keys(DEFAULT_LIMITS) as LimitName[]).map(
    (name) => ({
      name,
      value: values[name],
      defaultValue: DEFAULT_LIMITS[name],
      overridden: name in appliedOverrides,
      requiresOwnerTapToRaise: OWNER_TAP_TO_RAISE_LIMITS.has(name),
    }),
  );

  return {
    values,
    overrides: Object.freeze(appliedOverrides),
    overriddenNames: Object.freeze(overriddenNames),
    unapprovedRaises: Object.freeze(unapprovedRaises),
    unapprovedRaiseDetails: Object.freeze(unapprovedRaiseDetails),
    entries: Object.freeze(entries),
  };
}

export function parseLimitsYaml(
  yamlText: string,
  approvedRaises?: ApprovedLimitRaises,
): ResolvedLimits {
  if (yamlText.split('\n').every((l) => !l.trim() || l.trim().startsWith('#'))) {
    return mergeLimitsOverrides(undefined, approvedRaises);
  }
  return mergeLimitsOverrides(yaml.load(yamlText), approvedRaises);
}

export async function loadLimitsFromDataDir(
  dataDir: string,
  approvedRaises?: ApprovedLimitRaises,
): Promise<ResolvedLimits> {
  try {
    return parseLimitsYaml(await readFile(join(dataDir, 'limits.yaml'), 'utf8'), approvedRaises);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
      return mergeLimitsOverrides(undefined, approvedRaises);
    }
    throw err;
  }
}
