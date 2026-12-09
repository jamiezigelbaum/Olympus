// Named limits (Plan section 13, R28): the ONE place in v2 where a timer, retry,
// cap, or size check has a number. Count cap: 75 entries.
// Every timeout obeys the 16 Nov standing rule: never cancels progressing work;
// triggers only on silence/stall and reports what it waited on.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import yaml from 'js-yaml';

export const LIMITS_MAX_COUNT = 75;

export const DEFAULT_LIMITS = {
  // 1. Default `list` page size (R19)
  LIST_DEFAULT_LIMIT: 20,
  // 2. Max `list` page size
  LIST_MAX_LIMIT: 100,
  // 3. Cap before "1000+" on `list`/`search` (R19), and the most rows one read of the store returns outside a page (L0 Amendment 31)
  TOTAL_MATCHING_CAP: 1_000,
  // 4. Max item IDs per `read` or `answer` call, and the replies listed on one search hit
  READ_MAX_ITEMS: 10,
  // 5. Default chat-window size in `read` (R19)
  READ_DEFAULT_WINDOW_MESSAGES: 50,
  // 6. Max chat-window messages per `read` call
  READ_MAX_WINDOW_MESSAGES: 200,
  // 7. Default `search` hit count
  SEARCH_DEFAULT_LIMIT: 20,
  // 8. Max `search` hit count
  SEARCH_MAX_LIMIT: 50,
  // 9. FTS candidate pool entering merge/facets (R35)
  SEARCH_FTS_CANDIDATES: 200,
  // 10. Vector candidate pool entering merge (R35)
  SEARCH_VECTOR_CANDIDATES: 200,
  // 11. Candidates sent to reranker (tuned by M0 test 7)
  RERANK_MAX_CANDIDATES: 50,
  // 12. Max distinct Secure chats/threads/docs sent raw per turn to private model (R18) [owner tap to raise]
  PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 3,
  // 13. Session window when host omits turn ID (R18)
  TURN_FALLBACK_WINDOW_MS: 600_000,
  // 14. Secure-derived answer size flowing without Ask-me tap (R20 default) [owner tap to raise]
  PRIVATE_MODEL_ANSWER_FLOW_CHARS: 1_500,
  // 15. Hard per-turn Secure answer cap for private-model agents (R20 default) [owner tap to raise]
  PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS: 6_000,
  // 16. Lifetime of a pending approval, and of a sign-in that an approved call began, counted from
  // that call (10 min, R18; Amendment 51)
  APPROVAL_EXPIRY_MS: 600_000,
  // 17. OpenClaw card wait before falling back to Home -> Needs you (R18)
  OPENCLAW_APPROVAL_CARD_WAIT_MS: 120_000,
  // 18. Parts above which Telegram direct send attaches `.txt` (R18)
  DIRECT_SEND_MAX_INLINE_PARTS: 3,
  // 19. Max chars per Telegram direct-send part (room for header under 4,096)
  DIRECT_SEND_PART_MAX_CHARS: 3_800,
  // 20. MCP `read` verbatim cutoff before link-only fallback (M0 test 13, locked 8 Dec: 45,000)
  TOOL_RESULT_VERBATIM_MAX_CHARS: 45_000,
  // 21. Single-use dashboard link expiry (5 min, R39); the link carries no unlock of its own (section 11.11)
  ONE_TIME_DASHBOARD_LINK_TTL_MS: 300_000,
  // 22. Browser unlock session lifetime (30 days, R18)
  DASHBOARD_SESSION_TTL_MS: 2_592_000_000,
  // 23. Target document chunk size (R35)
  CHUNK_TARGET_CHARS: 1_600,
  // 24. Overlap between adjacent document chunks
  CHUNK_OVERLAP_CHARS: 200,
  // 25. Max messages per chat stretch chunk (tuned in M2, R35), and the members one chunk may hold (L0 Amendment 31)
  CHAT_STRETCH_MAX_MESSAGES: 8,
  // 26. Gap splitting a chat stretch (30 min, R35)
  CHAT_STRETCH_MAX_GAP_MS: 1_800_000,
  // 27. Failures before parking an item in `work_failures` (R9)
  WORK_MAX_ATTEMPTS: 5,
  // 28. Base exponential backoff for failed queue stages (R9)
  WORK_RETRY_BASE_MS: 30_000,
  // 29. Max retry backoff cap (1 hour)
  WORK_RETRY_MAX_MS: 3_600_000,
  // 30. Short items grouped per `sort` call (R40)
  JUDGE_BATCH_SIZE: 8,
  // 31. Overlap between whole-item judge windows (R24)
  JUDGE_WINDOW_OVERLAP_CHARS: 400,
  // 32. Inactivity window before full-speed local indexing (5 min, R43)
  LAPTOP_IDLE_THRESHOLD_MS: 300_000,
  // 33. Max background model workers when on battery or in use (R43)
  LAPTOP_TRICKLE_CONCURRENCY: 1,
  // 34. Log any SQL statement slower than this by name (R40)
  SLOW_SQL_LOG_MS: 50,
  // 35. Stall timer: silence with 0 tokens/bytes from model stream (R9)
  MODEL_STREAM_STALL_MS: 30_000,
  // 36. Stall timer: TCP/TLS connect to model server
  MODEL_CONNECT_TIMEOUT_MS: 10_000,
  // 37. Idle timeout before stopping local model runner (10 min, R50)
  LOCAL_MODEL_IDLE_SHUTDOWN_MS: 600_000,
  // 38. Sync wait before returning `{status:'running', call_id}` (R36)
  SURFACE_WAIT_BUDGET_MS: 25_000,
  // 39. Retention of finished `call_id` results (15 min, R36)
  ASYNC_CALL_TTL_MS: 900_000,
  // 40. Bound on sections read in one `deep_read` before reporting coverage gap (R38)
  DEEP_READ_MAX_SECTIONS: 40,
  // 41. Tokens reserved for prompt/citations/reply when sizing evidence (R46)
  ANSWER_CONTEXT_RESERVE_TOKENS: 1_024,
  // 42. Items sampled per label-check batch (R43)
  LABEL_CHECK_SAMPLE_SIZE: 20,
  // 43. Missed intervals before marking account `stale` (R11)
  ACCOUNT_STALE_MISSED_INTERVALS: 3,
  // 44. Min age before an ask triggers `on_ask` sync (10 min, R3, R34)
  ON_ASK_FRESHNESS_MIN_AGE_MS: 600_000,
  // 45. Max wait for `on_ask` check before answering from stored data (R3)
  ON_ASK_FRESHNESS_WAIT_MS: 3_000,
  // 46. Default daily spend cap ($0.50) for X bookmarks (R3, P7)
  X_BOOKMARKS_DAILY_CAP_MICROUSD: 500_000,
  // 47. Default daily cap ($5.00) across paid secure providers (R43, R50)
  PROVIDER_DAILY_CAP_MICROUSD: 5_000_000,
  // 48. Stall timer: idle socket on connector HTTP call
  CONNECTOR_HTTP_STALL_MS: 30_000,
  // 49. Max retries on transient 429/5xx provider errors
  CONNECTOR_HTTP_MAX_RETRIES: 4,
  // 50. Contiguous known IDs required to stop incremental paging (R34)
  CONNECTOR_OVERLAP_STOP_ITEMS: 5,
  // 51. Stall timer: silence on stdout from scheduled user source (R31)
  USER_CONNECTOR_STALL_MS: 60_000,
  // 52. Max items per `POST /v1/ingest` batch (R31, R50)
  PUSH_BATCH_MAX_ITEMS: 500,
  // 53. Max concurrent SQLite reader connections (P13)
  DB_READER_POOL_MAX: 4,
  // 54. SQLite busy wait on write lock
  DB_BUSY_TIMEOUT_MS: 5_000,
  // 55. Max file/photo size (64 MB) passed to extract/prepare (R50), and the largest response body one connector request may return
  EXTRACT_MAX_FILE_BYTES: 67_108_864,
  // 56. Stall timer: silence from no-network extractor child process (R37)
  EXTRACT_CHILD_STALL_MS: 60_000,
  // 57. Max long edge of prepared JPEG (`photo-embeddings.md`, R50)
  PHOTO_MAX_LONG_EDGE_PX: 1_024,
  // 58. Min edge; smaller images stay names-only
  PHOTO_MIN_EDGE_PX: 64,
  // 59. Min file size (1 KB); tiny icons stay names-only
  PHOTO_MIN_BYTES: 1_024,
  // 60. Orphan media-cache sweep age (24 h)
  PHOTO_CACHE_ORPHAN_TTL_MS: 86_400_000,
  // 61. Rotation size (50 MB) for `audit.jsonl` (R12)
  AUDIT_LOG_MAX_BYTES: 52_428_800,
  // 62. Retention window for `changes` rows (R50)
  UNDO_HISTORY_MAX_DAYS: 90,
  // 63. How long one touch covers the taps that prove it is him (10 min, section 11.11)
  UNLOCK_FRESH_TOUCH_MS: 600_000,
  // 64. Default polling interval for frequent interval-mode sources (15 min, freeze review B.6)
  SYNC_INTERVAL_FREQUENT_MS: 900_000,
  // 65. Default polling interval for daily interval/scheduled sources (24 h, freeze review B.6)
  SYNC_INTERVAL_DAILY_MS: 86_400_000,
  // 66. The longest stretch of audio given to one transcribe call; a starting value tuned on the proving ground (seconds only; freeze review M)
  AUDIO_CHUNK_MAX_SECONDS: 600,
  // 67. Stall timer: silence from sending a model request to the first byte of its response (10 min; a starting value, tuned on the proving ground)
  MODEL_FIRST_BYTE_STALL_MS: 600_000,
  // 68. How long a trust check that rests on a provider's own list stays good before it is run again (10 min)
  MODEL_TRUST_RECHECK_MS: 600_000,
  // 69. Interval between health checks while a local model server starts
  LOCAL_MODEL_START_POLL_MS: 1_000,
  // 70. Largest JSON body the engine API reads on any route except `/v1/ingest` (1 MiB)
  API_REQUEST_MAX_BYTES: 1_048_576,
  // 71. How long the credential store waits on the operating system's keyring command before it reports the keyring as not answering (Amendment 12)
  KEYRING_COMMAND_STALL_MS: 15_000,
  // 72. A helper program that has neither ended nor written output for this long is stopped (L0 Amendment 17)
  HELPER_COMMAND_STALL_MS: 60_000,
  // 73. The opening of the text on a list card, and the cut around a match on a search hit (L0 Amendment 26)
  SNIPPET_MAX_CHARS: 200,
  // 74. Rows one statement of a walk inside the store reads at a time: a search by meaning and every other paged walk (L0 Amendments 28, 31)
  STORE_PAGE_ROWS: 2_048,
} as const;

export type LimitName = keyof typeof DEFAULT_LIMITS;
export type Limits = { readonly [K in LimitName]: number };

// Rows 12, 14, and 15 govern how much Secure material a private model may receive.
// Raising them requires an owner tap (section 13); lowering never does.
export const OWNER_TAP_TO_RAISE_LIMITS: ReadonlySet<LimitName> = new Set<LimitName>([
  'PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN',
  'PRIVATE_MODEL_ANSWER_FLOW_CHARS',
  'PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS',
]);

export function requiresOwnerTapToRaise(name: LimitName): boolean {
  return OWNER_TAP_TO_RAISE_LIMITS.has(name);
}

export function assertLimitsCountWithinCap(
  limitsObj: Readonly<Record<string, unknown>> = DEFAULT_LIMITS,
): number {
  const count = Object.keys(limitsObj).length;
  if (count > LIMITS_MAX_COUNT) {
    throw new Error(
      `Named limits count ${count} exceeds cap ${LIMITS_MAX_COUNT} (Plan section 13, R28)`,
    );
  }
  return count;
}

// Fail fast at load time if the table ever grows past the 75-entry cap.
assertLimitsCountWithinCap(DEFAULT_LIMITS);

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
  if (overrides !== undefined) {
    if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new Error('limits.yaml must contain a YAML mapping of limit names to integer values');
    }
  }
  if (approvedRaises !== undefined) {
    if (
      approvedRaises === null ||
      typeof approvedRaises !== 'object' ||
      Array.isArray(approvedRaises)
    ) {
      throw new Error(
        'approvedRaises must be a mapping of limit names to non-negative integer values',
      );
    }
  }

  const raw = (overrides ?? {}) as Record<string, unknown>;
  const knownKeys = new Set<string>(Object.keys(DEFAULT_LIMITS));
  const validatedApproved = new Map<LimitName, number>();
  if (approvedRaises) {
    for (const [key, val] of Object.entries(approvedRaises)) {
      if (val === undefined) continue;
      if (!knownKeys.has(key)) {
        throw new Error(`Unknown limit name in approvedRaises: "${key}"`);
      }
      validatedApproved.set(key as LimitName, assertNonNegativeInteger(key, val, 'approvedRaises'));
    }
  }

  const merged: Record<string, number> = { ...DEFAULT_LIMITS };
  const appliedOverrides: Partial<Record<LimitName, number>> = {};
  const overriddenNames: LimitName[] = [];
  const unapprovedRaises: LimitName[] = [];
  const unapprovedRaiseDetails: UnapprovedLimitRaise[] = [];

  for (const [key, val] of Object.entries(raw)) {
    if (!knownKeys.has(key)) {
      throw new Error(`Unknown limit name in limits.yaml: "${key}"`);
    }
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

function hasOnlyBlankOrCommentLines(yamlText: string): boolean {
  for (const line of yamlText.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && !trimmed.startsWith('#')) {
      return false;
    }
  }
  return true;
}

export function parseLimitsYaml(
  yamlText: string,
  approvedRaises?: ApprovedLimitRaises,
): ResolvedLimits {
  if (hasOnlyBlankOrCommentLines(yamlText)) {
    return mergeLimitsOverrides(undefined, approvedRaises);
  }
  const parsed = yaml.load(yamlText);
  return mergeLimitsOverrides(parsed, approvedRaises);
}

export async function loadLimitsFromDataDir(
  dataDir: string,
  approvedRaises?: ApprovedLimitRaises,
): Promise<ResolvedLimits> {
  const filePath = join(dataDir, 'limits.yaml');
  try {
    const text = await readFile(filePath, 'utf8');
    return parseLimitsYaml(text, approvedRaises);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') {
      return mergeLimitsOverrides(undefined, approvedRaises);
    }
    throw err;
  }
}
