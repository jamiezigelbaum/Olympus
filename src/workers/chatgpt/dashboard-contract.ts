import type { PRIVATE_ANSWER_OPTIONS, PrivateAnswerOption } from '../../core/privacy-language.ts';
import type { ModelInstallFailedReason } from '../../core/model-install-failure.ts';
/**
 * The ChatGPT dashboard view-model, version 1: `structuredContent` of the
 * `olympus_dashboard` tool, rendered by `ui://olympus/dashboard`. The engine
 * produces every state except `mac_offline` and `not_connected` (the relay
 * answers those) and `relay_unavailable` (the UI derives it when a tool call
 * fails). See docs/design/chatgpt-plugin.md.
 *
 * `not_connected` is a caller with no Olympus token: the relay cannot tell an
 * owner who installed Olympus but has not linked ChatGPT from one who has no
 * install, so it offers Connect and carries the install link beside it.
 * `not_installed` stays in the union for UI compatibility; nothing produces it.
 *
 * Copy: the UI owns the wording of the connection states (the relay renders
 * two of them without vocabulary.ts). Every other sentence comes from
 * src/workers/dashboard/vocabulary.ts, which the dashboard lane owns. Nothing
 * tiered Private or Secret is ever included, folder names included: every
 * value passes the allowlisted response builder before it leaves the engine
 * (structuredContent, _meta, errors alike).
 *
 * Not states here, by design: OAuth revoked (ChatGPT itself shows reconnect on
 * 401).
 * Stale status is derived by the UI from `generatedAt`. Multiple Macs per
 * ChatGPT account is v2.
 */
import type { DashboardStatus, DashboardUnreadableReasonCode } from '../dashboard/vocabulary.ts';
import type { SourceFailureKind } from '../dashboard/source-failure.ts';

export type ConnectionState = 'not_connected' | 'not_installed' | 'installing' | 'restarting' | 'ready' | 'mac_offline' | 'relay_unavailable';

export interface DashboardFix {
  label: string;
  /**
   * Run through tools/call from the UI. Every Fix the engine sends names one
   * with its `args` (a Setup tool below, or `olympus_dashboard` to check
   * again); optional in the type only so the UI can render its own fixtures.
   */
  tool?: string;
  args?: Record<string, unknown>;
  /**
   * olympusplugin.ai only: openExternal needs the plugin's redirect domains.
   * Beside a tool, it is the page for a repair only the computer can make:
   * since 2026-10-09 the /open/ page that opens Olympus on the computer
   * there (open/connect/<source>/, open/fix/<section>/; core/open-targets.ts),
   * which falls back to help/on-your-computer/. The UI links it next to the
   * control ("Fix this on your computer" beside a problem, "Do this on your computer" elsewhere).
   */
  href?: string;
  /**
   * Contract v1 addition (2026-10-09): the control itself opens `href` (Connect
   * or Reconnect for a source set up on the computer, such as X or Readwise)
   * instead of calling `tool`, which is then only the fallback for a panel
   * that predates this field.
   */
  openHref?: true;
  /**
   * The control runs its source once (a budget's Run once): the row reads
   * "Checking…" until that run's result arrives, as Sync now does.
   */
  runsSource?: true;
  /** Shown on a disabled control. */
  disabledReason?: string;
  /** The UI confirms first; matches the tool's destructive annotation. */
  destructive?: boolean;
  /**
   * Delete indexed data only: this source also keeps Olympus's own copies of
   * the raw messages (and media), which the delete removes, so the
   * confirmation says so. A fixed enum; the UI owns the words.
   */
  deletesCopies?: 'messages' | 'messages_and_media';
}

export interface DashboardItem {
  id: string;
  sentence: string;
  fix: DashboardFix;
}

/** Why a source's ingestion is not moving. Fixed codes; the UI owns the words. */
export type SourceStalledReason =
  /** The source's sign-in is missing or expired: fix is `olympus_connect_source`. */
  | 'waiting_for_credentials'
  /** No folders or mail chosen yet: fix is `olympus_scope_list`. */
  | 'scope_pending'
  /** A chosen root is gone; choose folders again. */
  | 'scope_root_missing'
  /** The computer will not let Olympus open a chosen folder (a Mac privacy switch); it checks again soon. */
  | 'scope_root_permission_needed'
  /** The Mac cannot ask about a chosen folder because Olympus is not running through its helper app (or runs as OpenClaw's own worker); the fix is not a privacy switch. */
  | 'scope_root_helper_needed'
  /** The person's own account may not open a chosen folder (ordinary file permissions); System Settings cannot change that. */
  | 'scope_root_unreadable'
  /** The provider keeps failing or refusing reads; it retries on its own. */
  | 'provider_unavailable'
  /** Indexing waits for the built-in search model to finish downloading. */
  | 'model_downloading';

/**
 * One source's ingestion, at the first stage that is not finished:
 * `listing` (finding the provider's items), `reading` (text extracted),
 * `indexing` (searchable on the current model), or `done`. `done`/`total`
 * count `unit` at that stage; `total` is 0 while it is not known yet (a first
 * listing), and then `percent` is 0 too unless the listing's own walk is
 * sized (folders), when `percent` is that walk's share. Items kept as names
 * only (metadata-only folders) are finished once listed: they are never
 * counted as unread.
 */
/** Why a sync failed or a source is paused: dashboard/source-failure.ts. */
export type { SourceFailureKind };

/**
 * What stopped a stalled source (contract v1 addition, 2026-10-10), behind
 * its row's See why:
 * - `failing`: its syncs keep failing (`failure`, `failures` in a row, when it
 *   last worked, when it tries next);
 * - `paused`: Olympus paused it itself (a daily limit or the provider's rate
 *   limit), until `nextTryAt`;
 * - `switched_off`: the `stage` it is stuck at is switched off on the computer;
 * - `no_movement`: nothing moved for `stillSeconds` and nothing says why.
 */
export interface SourceStallDetail {
  cause: 'failing' | 'paused' | 'switched_off' | 'no_movement';
  failure?: SourceFailureKind;
  failures?: number;
  lastWorkedAt?: string;
  nextTryAt?: string;
  stillSeconds?: number;
  stage?: 'listing' | 'reading' | 'indexing';
  /** `failure: 'unknown'` only: the reference Olympus's log carries the message under. */
  ref?: string;
}

export interface SourceProgress {
  stage: 'listing' | 'reading' | 'indexing' | 'done';
  /** 'initial' during a first sync; 'refresh' for routine incremental updates on an already-connected source. */
  phase?: 'initial' | 'refresh';
  unit: 'files' | 'messages' | 'items';
  /** Absent when the store cannot measure the numerator. */
  done?: number;
  total: number;
  percent?: number;
  stalled: boolean;
  /** Only when `stalled`, and only when the reason is known. */
  stalledReason?: SourceStalledReason;
  /** Only when `stalled` on something other than a fix the owner makes (sign-in, folders). */
  stall?: SourceStallDetail;
}

export interface DashboardSource {
  /** Code-only details for support, rebuilt at the release boundary. */
  supportDetails?: string;
  id: string;
  label: string;
  /** How a sentence names this source ("your files"); absent: the label. */
  syncNoun?: string;
  group: 'local' | 'cloud';
  status: DashboardStatus;
  /** True when an already-connected source is running a routine day-to-day sync check. */
  syncing?: true;
  detail?: string;
  lastSyncAt?: string;
  primary?: DashboardFix;
  /**
   * Present only while a sign-in started for this source is still outstanding
   * (a connect link or OAuth start the owner has not finished). `expiresAt` is
   * when that attempt lapses (ISO). While present, `status` is `Needs you`,
   * `primary` is `olympus_connect_source {source}` (a fresh link replaces the
   * outstanding one), and Disconnect in `menu` cancels the attempt.
   */
  connecting?: { expiresAt: string };
  /**
   * Connected sources only (absent for Off and while `connecting`). Honesty
   * rule: `status` is never `Fresh` while `progress.stage` is not `done`; it
   * is `Working` while listing, reading or indexing, and `Needs you` when
   * stalled on `waiting_for_credentials` or `scope_pending`, with `primary`
   * the matching fix.
   */
  progress?: SourceProgress;
  /** Secondary actions for the ⋯ menu. */
  menu?: DashboardFix[];
  /**
   * In-scope items extraction gave up on for good (damaged, or a format
   * nothing reads). A fact, not a problem: `detail` already says it in words.
   * Absent when zero, and never a path.
   * Contract v1 addition (2026-10-09): this was a bare count. `reasons` is a
   * closed list (today one code: the engine records a single permanent
   * failure) whose counts add up to `count`; `many` is set past the share
   * where it stops being a few damaged files. A reader that still gets a bare
   * number treats it as `{count}` with no reasons.
   * Contract v1 addition (2026-10-10, owner ruling reversing "never a file
   * name"): `names` are the newest unreadable files' names (file names may
   * reach ChatGPT, even of Private items; only content is Private), and
   * `more` opens the computer's full list when `count` is more than `names`
   * shows. Secrets items are never counted or named here.
   */
  unreadable?: DashboardUnreadable;
  /**
   * The owner's last Sync now press, while it is still news (about ten
   * minutes, and only until a later sync). `newItems` is absent when the lane
   * reports no changed-item count. Counts and a closed outcome only.
   * `checking` (contract v1 addition, 2026-10-09): the press started a sync
   * that has not finished yet; `at` is when it started. Sync now answers at
   * once (`olympus_sync_source`), and the result arrives here on a later read.
   */
  lastManualSync?: {
    at: string;
    outcome: ManualSyncOutcome;
    newItems?: number;
    /** `failed` only: why, and for `unknown` the log reference. */
    failure?: SourceFailureKind;
    ref?: string;
  };
}

export interface DashboardUnreadable {
  count: number;
  reasons: Array<{ code: DashboardUnreadableReasonCode; count: number }>;
  many?: true;
  /**
   * The newest unreadable files' names, newest failure first: at most
   * UNREADABLE_NAMES_IN_RESULT, each at most UNREADABLE_NAME_MAX_CHARS.
   * Absent when the engine has no names to give.
   */
  names?: string[];
  /**
   * "and N more" (N = `count` minus the names shown): opens
   * olympusplugin.ai/open/unreadable/<source>/ (`openHref`), which opens the
   * computer's dashboard with See why expanded on this source, where every
   * file is listed. Absent when `names` already shows them all.
   */
  more?: DashboardFix;
}

/** At most this many unreadable file names per source in the tool result. */
export const UNREADABLE_NAMES_IN_RESULT = 5;
/** A longer file name is cut to this many characters (ending in "…"). */
export const UNREADABLE_NAME_MAX_CHARS = 120;
/** At most this many unreadable files per source in the computer's own list. */
export const COMPUTER_UNREADABLE_FILES_LIMIT = 200;

/** File names as display text: one line, no control characters, at most UNREADABLE_NAME_MAX_CHARS. */
export function unreadableNames(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((value) => {
    if (typeof value !== 'string') return [];
    // eslint-disable-next-line no-control-regex
    const line = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!line) return [];
    const chars = Array.from(line);
    return [chars.length > UNREADABLE_NAME_MAX_CHARS ? `${chars.slice(0, UNREADABLE_NAME_MAX_CHARS - 1).join('')}…` : line];
  });
}

/**
 * A source waiting on a daily API budget or a rate limit (#1044). `reason` is
 * a closed word; `api` names whose budget it is ("X"); `resumesAt` is an ISO
 * time when known (a daily budget resets at 00:00 UTC).
 */
export interface DashboardSourceWait {
  sourceId: string;
  label: string;
  reason: 'daily_budget' | 'rate_limit' | 'limit';
  limitLabel?: string;
  limit?: number | null;
  used?: number | null;
  unit?: string;
  since?: string;
  waiting?: { items?: number; runs?: number };
  fix?: DashboardFix;
  api: string;
  resumesAt?: string;
}

/** A Sync now press's state on the row: `checking` while its sync runs, then what it found. */
export type ManualSyncOutcome = 'checking' | 'checked' | 'failed' | 'busy';

export interface DashboardViewModelV1 {
  v: 1;
  /** State and data only: the UI holds the copy for connection states. */
  connection: {
    state: ConnectionState;
    /** ISO time; `mac_offline` only. */
    lastSeenAt?: string;
    /**
     * `connect` (`not_connected` only) has no href: the dashboard result
     * carries `_meta["mcp/www_authenticate"]`, ChatGPT's own linking trigger.
     */
    action?: { id: 'connect' | 'install' | 'open_olympus' | 'wake_mac' | 'retry'; href?: string };
    /** `not_connected` only: where to install Olympus when it is not on the Mac yet. */
    installHref?: string;
    /** `installing` only: model download, first index. */
    progress?: { percent: number; label: string };
  };
  /** At most one banner. */
  blocker?: DashboardItem;
  /** Includes an unreachable local model; models never block on their own. */
  needsYou: DashboardItem[];
  /**
   * Sources Olympus parked on its own budget or a provider's rate limit
   * (#1044): nothing for the owner to do and no Sync now, only the reason and
   * when it resumes. Absent when none waits.
   */
  waits?: DashboardSourceWait[];
  /**
   * Server-ordered, one list: sources that need the owner first, then
   * connected sources, then sources not connected yet (2026-10-09). `group`
   * stays on each source for older panels; the panel no longer heads groups.
   */
  sources: DashboardSource[];
  /** The sum of every connected source's `progress`; absent once all are `done`. */
  progress?: {
    /** What is being counted, and whether this is the first build or a refresh. */
    unit: 'files' | 'messages' | 'items';
    phase: 'initial' | 'refresh';
    /** Searchable (indexed) items over the in-scope total: read but unindexed is not done. */
    /** Both omitted when the numerator is unknown. */
    percent?: number;
    itemsLeft?: number;
    /** Only once a rate has been measured. */
    etaSeconds?: number;
    stalled: boolean;
    details: Array<{ stage: string; unit: 'files' | 'messages' | 'items'; done: number; total: number }>;
  };
  models: {
    embedding: {
      kind: 'built_in' | 'custom';
      /** `verifying`: the downloaded files are being checked against their pinned checksums. */
      /** `loading`: a previously ready search model is reloading into memory. */
      state: ModelInstallState | 'loading';
      /** `downloading` and `verifying` only. */
      percent?: number;
      /** `downloading` and `verifying` (built-in) only, when known. */
      bytesDone?: number;
      bytesTotal?: number;
      /** `failed` (built-in) only; its fix is a `model:embedding` needsYou item (`olympus_model_retry`). */
      failedReason?: ModelInstallFailedReason;
    };
    answers?: {
      kind: 'built_in' | 'venice' | 'tinfoil' | 'local';
      label: string;
      ready: boolean;
      /** Built-in only, while it is not ready. A failed install's fix is a `model:answers` needsYou item. */
      install?: ModelInstall;
    };
    /**
     * The built-in transcription model (contract v1 addition, 2026-10-09),
     * when it is this machine's transcriber. Absent otherwise.
     */
    transcription?: TranscriptionModelView;
    /** Status only in ChatGPT: carries `disabledReason` (models change on the computer). */
    change?: DashboardFix;
  };
  /**
   * The owner's privacy settings (olympus_privacy_get / olympus_privacy_set):
   * whether they have been set yet, and how many items wait for the privacy
   * check (held Private until judged). While `configured` is false,
   * `needsYou` carries `{id: 'privacy:setup'}` whose fix is
   * `olympus_privacy_get`. Counts only; never a description or a rule.
   */
  privacy?: {
    configured: boolean; pendingCount: number; ruleCount: number;
    /**
     * Contract v1 addition (2026-11-15): how many items a minute the private
     * model has been checking, when measured, so Home can say about how long
     * the waiting items take. The waiting items are machine work, In progress
     * on Home, never Needs you.
     */
    judgePerMinute?: number;
    /** Cumulative earlier-build body holds and completed privacy checks. */
    legacyPersonalBodies?: { held: number; judged: number; waiting?: number };
  };
  /**
   * Contract v1 addition (2026-10-10, remote mode): present only when the
   * engine declares it runs on a server (core/remote-open.ts; owner decision:
   * the engine declares it, the panel does not infer it). A "do this on your
   * computer" control then shows how to open Olympus on the owner's computer
   * (a tunnel on `port`, the engine's own port number, and a one-time link)
   * instead of the olympus:// page, which cannot reach a server.
   * `sshTarget` is the owner's own `user@host` for the server, when they set
   * one. `agent`: Olympus runs inside OpenClaw, so the owner's assistant can
   * open it for them ("Ask your assistant"); otherwise only the by-hand lines.
   */
  remote?: DashboardRemoteMode;
  /**
   * Contract v1 addition (2026-10-12): the olympusplugin.ai page that opens
   * Olympus on the computer (open/dashboard/; core/open-targets.ts), where
   * the On this computer section lives (Private answers, Keys, Agents, Build
   * a connector). Away from the computer the panel ends with one line naming
   * them, whose Open opens this page.
   */
  computerControls?: { href: string };
  /**
   * Contract v1 addition (2026-11-16): a busy engine, said on the page. On an
   * engine that runs as two processes the page is served by one while the
   * other writes; when the writer has not reported for over ten seconds,
   * `stateAgeSeconds` is how old the state shown was at `generatedAt`, and
   * `applying` counts the owner's changes the writer has received and not
   * finished. Absent when the state is fresh and nothing waits.
   */
  engine?: { stateAgeSeconds?: number; applying?: number };
  generatedAt: string;
}

export interface DashboardRemoteMode {
  port: number;
  sshTarget?: string;
  /** Linux worker transport only; absent retains the legacy Mac TCP handoff. */
  socketPath?: string;
  agent: boolean;
}

/**
 * The built-in transcription model's line in Models (contract v1 addition,
 * 2026-10-09). `not_needed`: never started because the chosen sources hold no
 * audio; `not_downloaded`: no readable record it is on disk; `interrupted`: a
 * download stopped part way; `load_failed`: downloaded but would not start.
 * `download` is its one control: Download now (`olympus_model_retry {model:
 * 'transcription'}`) while it is not needed, not downloaded, interrupted or
 * failed, or Try again after `load_failed`.
 */
export interface TranscriptionModelView {
  state: 'not_needed' | 'not_downloaded' | 'interrupted' | 'downloading' | 'verifying' | 'loading' | 'ready' | 'failed' | 'load_failed';
  /** `downloading` and `verifying` only. */
  percent?: number;
  bytesDone?: number;
  bytesTotal?: number;
  /** `failed` only. */
  failedReason?: ModelInstallFailedReason;
  /** `load_failed` only (contract v1 addition, 2026-10-10): why it would not start. */
  loadFailedReason?: ModelLoadFailedReason;
  download?: DashboardFix;
}

/**
 * Why a downloaded built-in model would not start, from Olympus's own start-up
 * errors: its server is missing or incomplete, it stopped while starting, it
 * took too long to load, another program had its port, or none of those.
 */
export type ModelLoadFailedReason = 'not_installed' | 'stopped_while_starting' | 'too_slow' | 'port_taken' | 'unknown';

/** A built-in model's install (contract v1 addition, 2026-10-01). */
export type ModelInstallState = 'downloading' | 'retrying' | 'verifying' | 'ready' | 'failed';
/** Fixed codes only, never the installer's message. */
export type { ModelInstallFailedReason };
export interface ModelInstall {
  state: ModelInstallState;
  /** 0-100. */
  percent?: number;
  bytesDone?: number;
  bytesTotal?: number;
  /** `failed` only. */
  failedReason?: ModelInstallFailedReason;
}

export const DASHBOARD_TOOL_NAME = 'olympus_dashboard';
/** Retrieval only: the released evidence ChatGPT answers from (SearchResult). */
export const SEARCH_TOOL_NAME = 'olympus_search';
export const DASHBOARD_RESOURCE_URI = 'ui://olympus/dashboard';

/* ------------------------------------------------------------------ */
/* Setup from ChatGPT (contract v1 additions, 2026-10-01)              */
/* ------------------------------------------------------------------ */
/*
 * Every tool below needs the owner's Olympus connection (oauth2). Results
 * follow one rule: `structuredContent` and text carry no folder, label or
 * sender names and no secrets. Picker data (names, and the opaque keys and
 * cursors, which for Dropbox are paths) travels only in the picker tools'
 * result `_meta[SCOPE_UI_META_KEY]` (owner decision 2026-10-01: names may
 * reach ChatGPT only through olympus_scope_list / olympus_scope_set, shown in
 * the widget). ChatGPT hands `_meta` to the widget, not the model.
 * Secrets-tier locations (owner tier rules with tier Secrets) are left out
 * even there, and their saved choices are kept on save. No API key is ever
 * entered through ChatGPT (owner decision 2026-10-01): v1 runs keyless on the
 * built-in models, and keyed providers (Venice, Readwise) are set up only on
 * the Mac, in Olympus's own settings.
 *
 * Links: every `openUrl` is `https://mcp.olympusplugin.ai/go/<one-time id>`
 * (single use, 10 minutes). Open it with `openExternal`; the plugin's only
 * redirect domain is mcp.olympusplugin.ai.
 */

export const CONNECT_SOURCE_TOOL_NAME = 'olympus_connect_source';
export const SCOPE_LIST_TOOL_NAME = 'olympus_scope_list';
export const SCOPE_SET_TOOL_NAME = 'olympus_scope_set';
export const DISCONNECT_SOURCE_TOOL_NAME = 'olympus_disconnect_source';
/**
 * App-only, `/mcp` only (never on the directory endpoint, whose listing is
 * pinned): deletes what Olympus indexed from a source that is already
 * disconnected.
 */
export const DELETE_SOURCE_DATA_TOOL_NAME = 'olympus_delete_source_data';
export const MODEL_SET_TOOL_NAME = 'olympus_model_set';
/**
 * App-only: restarts a built-in model's install (`{model: 'embedding' |
 * 'answers' | 'transcription'}`; `transcription` added 2026-10-09, where it
 * also starts the first download ahead of any audio).
 */
export const MODEL_RETRY_TOOL_NAME = 'olympus_model_retry';

/**
 * App-only (contract v1 addition, 2026-10-09): Sync now for one connected
 * source (`{source_id}`). It starts the sync and answers at once
 * (`SyncSourceResult`); what the sync found arrives as the source's
 * `lastManualSync` on a later `olympus_dashboard` read. At most one run per
 * source a minute; it skips Olympus's own daily budget (owner ruling), never
 * the provider's.
 */
export const SYNC_SOURCE_TOOL_NAME = 'olympus_sync_source';

/* ------------------------------------------------------------------ */
/* Olympus's own hosts (unified dashboard phase 4, 2026-10-09)          */
/* ------------------------------------------------------------------ */
/*
 * The same `ui://olympus/dashboard` page also runs inside two hosts Olympus
 * owns: the local dashboard at /dashboard on the computer, and the native
 * OpenClaw Control UI tab. Each answers `ui/initialize` the way ChatGPT does
 * and adds one namespaced `hostContext` key, so the panel can tell it is not
 * in ChatGPT. ChatGPT never sends the key; every field is optional.
 */

/** The `hostContext` key an Olympus host adds. */
export const OLYMPUS_HOST_CONTEXT_KEY = 'olympus/host';

export interface OlympusHostContext {
  /** `computer`: /dashboard on the computer; `openclaw`: the Control UI tab. */
  kind: 'computer' | 'openclaw';
  /** The local dashboard controls are locked: every control is disabled with the locked reason. */
  readOnly?: boolean;
  /** Computer only: the local pages the "On this computer" section opens. */
  links?: Partial<Record<'keys' | 'agents' | 'privateAnswers' | 'overrideReviews' | 'connector' | 'help', string>>;
  /**
   * Computer only, in the first `ui/initialize` answer only: the source an
   * open link asked to land on (core/open-targets.ts `unreadable/<source>`).
   * The panel opens the requested control or expands that source's See why.
   */
  landing?: { sourceId: string; import?: true; scope?: true };
}

/**
 * Computer only: the `olympus_dashboard` result's `_meta` key carrying what
 * only the computer shows (Index faster's position, which paired chat apps
 * Unpair can end, every unreadable file with its open token). ChatGPT never
 * sees it.
 */
export const COMPUTER_META_KEY = 'olympus/computer';

export interface ComputerDashboardMeta {
  /** Chosen missing roots; this metadata is never sent through ChatGPT. */
  missingFolders?: Array<{ sourceId: string; paths: string[] }>;
  /**
   * Sources stalled on a folder the Mac will not let Olympus open, with the
   * System Settings page that fixes it (macOS only; absent elsewhere).
   */
  permissionSettings?: Array<{ sourceId: string; url: string }>;
  /** Present while the overnight guard reports a known state; `on` is the operator override. */
  indexFaster?: { on: boolean };
  /**
   * The paired chat apps (Telegram, WhatsApp) whose pairing session this
   * computer holds, so Unpair can end it: the ⋯ menu entry, and the engine's
   * own confirmation sentence (what stays, and where to unlink the device).
   */
  unpair?: ComputerUnpairEntry[];
  /**
   * Every unreadable file per source, newest failure first, up to
   * COMPUTER_UNREADABLE_FILES_LIMIT (`more` counts the rest, which
   * UNREADABLE_FILES_PAGE_TOOL_NAME lists). For an unlocked session, a file
   * with a place to open carries a one-time `token` for
   * OPEN_UNREADABLE_FILE_TOOL_NAME, bound to that session; the engine keeps
   * where it opens (never a path in the browser).
   */
  unreadable?: ComputerUnreadableEntry[];
  /**
   * How many private questions wait for this computer (design
   * background-agents.md, "Dashboard changes" 2): the computer's one Needs
   * you line, linking to Private answers. Only for a local control session,
   * never the Gateway bearer; absent when none wait.
   */
  waitingPrivateQuestions?: number;
  /** Detector kinds on changed Personal overrides awaiting this local owner. */
  overrideReviewKinds?: string[];
  /**
   * How many items Olympus has indexed across every source, for Home's
   * status line (dashboard redesign, owner 2026-11-07, final-6). A count
   * only; absent when nothing is indexed yet.
   */
  indexedItems?: number;
  /**
   * The setup checklist (#1077, core/setup-checklist.ts): the same steps,
   * states and ways forward `olympus setup status` gives the owner's agent.
   * Names and states only; computer only.
   */
  setup?: import('../../core/setup-checklist.ts').SetupChecklist;
  /**
   * Imported archives and the imports waiting on the person, for the
   * Archives row (archive-import/dashboard.ts). The list, with the folders
   * the person's files are in, is only ever in this meta; what needs the
   * person reaches both surfaces as Needs you items, by name only.
   */
  archives?: ComputerArchivesMeta;
  /**
   * The archives that are one input of a source (design archive-live-one-dataset.md,
   * section 5), each source's own, shown inside that source's card: progress,
   * findings, how many of its items the source already held, and Stop. The
   * Archives row lists only the imports that stay under Archives.
   */
  sourceImports?: ComputerSourceImportsMeta[];
  /**
   * The sources an archive can be imported into from their own card (owner,
   * 2026-10-25): each card here gets Import an archive in its ⋯ menu, which
   * opens the picker for that source's exports only and approves with
   * `source_id`. A source is listed once its connector reads archives as
   * inputs (archive-import/source-targets.ts); every other export goes
   * through Import another archive, under Other archives.
   */
  archiveSources?: ComputerArchiveSourceMeta[];
  /**
   * Every export guide's step pages, by format id (Get my archive, #660), for
   * Import another archive: present with `archives`, whatever sources run.
   */
  archiveGuideLinks?: Record<string, Array<string | null>>;
  /**
   * Each import-only source's card (Reflect, Roam: a format no live connector
   * reads names its card in the format registry): the imports of its formats,
   * listed as the Archives row lists its own, with Remove. `sourceId` is the card.
   */
  archiveCards?: ComputerArchivesMeta[];
}

/** One source whose card imports its own exports. */
export interface ComputerArchiveSourceMeta {
  /** The dashboard row (the source's card), and the `source_id` the approval names. */
  sourceId: string;
  /** What the owner calls the source ("Telegram"). */
  label: string;
  /** The picker's opening sentence: the exports this source reads, and how to choose one. */
  intro: string;
  /**
   * The export guides (Get my archive, #660) this source's picker offers, by
   * format id: each step's https page, or null for a step without one; absent:
   * none. The pages travel here, not in the page's own words, so the page
   * source names no outside origin.
   */
  guideLinks?: Record<string, Array<string | null>>;
}

/** The imports that joined one source, and the history that source's inputs cover. */
export interface ComputerSourceImportsMeta {
  /** The dashboard row (the source's card) these belong under. */
  sourceId: string;
  imports: ComputerSourceImportEntry[];
  /**
   * The history each input covers: what the imports hold (their earliest and
   * latest item dates, YYYY-MM-DD) and the day the source began reading live.
   * Absent parts are not known.
   */
  covers?: { importedFrom?: string; importedTo?: string; liveSince?: string };
  /** An import here is importing but would never run: Olympus's background syncing is off (`disabled`) or leaves archives out (`not_selected`). */
  notRunning?: 'disabled' | 'not_selected';
}

/**
 * One import inside its source's card. Names, folders and paths are written
 * for display like the Archives row's (workers/dashboard/display-text.ts).
 */
export interface ComputerSourceImportEntry {
  id: string;
  name: string;
  format: string;
  /** The source family ("email", "chat"): what its items are called. */
  family?: string;
  /** The folder it is in, home folder shown as ~. */
  where: string;
  /** Stopped keeps everything imported so far. */
  status: 'importing' | 'imported' | 'stopped';
  /** Items this archive held, as far as it was read: counted once each. */
  read: number;
  /** Of those, how many the source already held (it read them live, or from another archive). */
  alreadyThere: number;
  /** While importing: how much of its bytes are read, 0 to 99. */
  percent?: number;
  earliest?: string;
  latest?: string;
  startedAt: string;
  importedAt?: string;
  /** Why it stopped: a closed code (`stopped_by_owner` is the person's own Stop). */
  stop?: { code: string; file?: string };
  gaps: Array<{ kind: string; count: number; file?: string }>;
  skipped: Array<{ kind: string; count: number }>;
}

/** The Archives row's own list, on the computer only. */
export interface ComputerArchivesMeta {
  /** The dashboard row these belong under. */
  sourceId: string;
  archives: ComputerArchiveEntry[];
  requests: ComputerArchiveRequest[];
  /**
   * Whether the private model is judging held items now (`ready`), set up but
   * not answering or not approved (`waiting`), or not set up at all (`off`).
   */
  privateModel: 'ready' | 'waiting' | 'off';
  /**
   * The list of imports (or of the imports asked for) cannot be read: why,
   * as a closed code, which list it is, and where it is kept (home folder
   * shown as ~). The lists above are then what could still be read, or empty.
   */
  unreadable?: { reason: 'damaged' | 'unknown_form' | 'permission' | 'other'; file: string; list: 'archives' | 'requests' };
  /**
   * With any archive here, imports and removals cannot run: Olympus's
   * background syncing is turned off (`disabled`), or its list of sources
   * leaves archives out (`not_selected`). An import or a removal then shows
   * as not running, and Remove is shown but cannot be pressed.
   */
  notRunning?: 'disabled' | 'not_selected';
}

export interface ComputerArchiveEntry {
  id: string;
  /**
   * The chosen file's or folder's name. Every name, folder and path in this
   * list is written for display: what cannot be seen or reorders its
   * neighbours is shown as `⟨U+XXXX⟩` and the value is direction-isolated
   * (workers/dashboard/display-text.ts).
   */
  name: string;
  /** The format's own label ("Mail (mbox)"). */
  format: string;
  /**
   * The source family of the format ("email", "note", "chat"): what its items
   * are called (a message, a note). Absent from an older engine's entry; the
   * page then says items.
   */
  family?: string;
  /** The folder it is in, home folder shown as ~. */
  where: string;
  status: 'importing' | 'imported' | 'stopped' | 'removing';
  /** Items stored from it so far; placeholders while countsPending or countsUnavailable. */
  items: number;
  /** Of those, judged by the private model (or by the rules) already. */
  judged: number;
  /** Of those, still held Private until the private model judges them. */
  held: number;
  /**
   * Olympus could not read how many items it holds from this archive (its
   * index could not be opened): the three numbers above are placeholders.
   */
  countsUnavailable?: true;
  /** The first tally is still running; hide all three numbers until it finishes. */
  countsPending?: true;
  /** While importing: how much of its bytes are read, 0 to 99. */
  percent?: number;
  /** The earliest and latest item dates (YYYY-MM-DD). */
  earliest?: string;
  latest?: string;
  startedAt: string;
  importedAt?: string;
  /** Why it stopped (a closed code) and the file that did it. */
  stop?: { code: string; file?: string };
  /**
   * What could not be read fully, per closed kind; for an archive of several
   * files, per file too (`file`, its name). Where in a file is kept in the
   * record, never shown.
   */
  gaps: Array<{ kind: string; count: number; file?: string }>;
  /** What was left out on purpose, per closed kind. */
  skipped: Array<{ kind: string; count: number }>;
}

export interface ComputerArchiveRequest {
  id: string;
  /**
   * What is asked: to import a file or folder, or (an agent's only) to remove
   * an imported archive. Absent: an import.
   */
  kind?: 'import' | 'remove';
  /** The file's name; for a removal, the archive's. */
  name: string;
  /** The folder it is in; for a removal, the folder the archive was imported from. */
  where: string;
  /**
   * The whole path asked for, as the person reads what they approve; for a
   * removal, the path the archive was imported from. Written out in full,
   * with every character that cannot be seen shown as `⟨U+XXXX⟩`.
   */
  path?: string;
  /** An agent asked (waiting for Approve or Decline), or the person chose it here. */
  origin: 'agent' | 'dashboard';
  status: 'pending' | 'checking' | 'already_imported' | 'failed';
  /** already_imported: the archive that holds it. A removal: the archive it asks to remove. */
  archiveId?: string;
  archiveName?: string;
  /** failed: why (a closed code). */
  code?: string;
}

export interface ComputerUnpairEntry {
  sourceId: string;
  label: string;
  confirmation: string;
}

export interface ComputerUnreadableEntry {
  sourceId: string;
  files: Array<{
    name: string;
    /** Why it could not be read: a closed code (file-extraction/unreadable-files.ts UNREADABLE_FILE_REASONS). */
    reason?: string;
    token?: string;
    /** A file that came inside another item: the parent's label and the route to its archive or source. */
    parent?: { label?: string; route: { kind: 'archive'; archiveId: string } | { kind: 'source' } };
  }>;
  more: number;
  /** Present when `more` is: the cursor UNREADABLE_FILES_PAGE_TOOL_NAME reads the next page from. */
  after?: string;
}

/**
 * Computer only, never listed to ChatGPT: Index faster (`{on}`), the
 * embedding-priority override the Background page used to switch.
 */
export const INDEX_FASTER_TOOL_NAME = 'olympus_index_faster';

/**
 * Computer only, never listed to ChatGPT: Unpair (`{source_id}`) for a paired
 * chat app, the worker's POST /dashboard/unpair. Pairing happens on the
 * computer, so ending it does too (design, 2026-10-09).
 */
export const UNPAIR_SOURCE_TOOL_NAME = 'olympus_unpair_source';

/**
 * Computer only, never listed to ChatGPT: open one unreadable file
 * (`{token}`, a one-time token from ComputerDashboardMeta.unreadable). The
 * engine opens its synced copy on this computer, or answers `{url}` (the
 * file's own web page) for the panel to open. Never takes a path.
 */
export const OPEN_UNREADABLE_FILE_TOOL_NAME = 'olympus_open_unreadable_file';

/**
 * Computer only, never listed to ChatGPT: the next page of one source's
 * unreadable files (`{source_id, after}`: the `after` cursor the last page
 * gave), past the first COMPUTER_UNREADABLE_FILES_LIMIT, with open tokens.
 * Answers `{status: 'listed', files, more, after?}`.
 */
export const UNREADABLE_FILES_PAGE_TOOL_NAME = 'olympus_unreadable_files';

/**
 * Computer only, never listed to ChatGPT: begin an upload (`{}`). The dashboard
 * is a browser page, so a dropped archive reaches Olympus as file contents,
 * never as paths: the panel begins an upload, the host page streams each file
 * to the engine (`/dashboard/archive-import/upload-file`, not a tool: its body
 * is the file), and the approval then names the upload. Answers `{status:
 * 'started', upload_id}`.
 */
export const ARCHIVE_UPLOAD_START_TOOL_NAME = 'olympus_archive_upload_start';
/**
 * Computer only: how an upload stands (`{upload_id}`): `{status: 'receiving' |
 * 'paused_disk_full' | 'idle', files, bytes}`. `paused_disk_full` is the
 * engine waiting for free space on this computer; it goes on by itself.
 */
export const ARCHIVE_UPLOAD_STATUS_TOOL_NAME = 'olympus_archive_upload_status';
/** Computer only: cancel an upload (`{upload_id}`); what was received is deleted. */
export const ARCHIVE_UPLOAD_CANCEL_TOOL_NAME = 'olympus_archive_upload_cancel';
/**
 * Computer only: import the uploaded file or folder (`{upload_id}`), or
 * an agent's waiting request (`{request_id}`). Answers `{status: 'started' |
 * 'checking' | 'already_imported' | 'confirm_account'}`; a check reads the
 * files whole and its outcome arrives with a later dashboard read.
 * `confirm_account` (an export of a source that cannot be matched to the
 * connected account) imports nothing: the call is made again with
 * `{confirm_account: true}` to add it to that account, or `{keep_apart: true}`
 * to keep it under Archives. With `{upload_id, source_id}` (a source's own Import an
 * archive, `ComputerArchiveSourceMeta`) only that source's formats are
 * recognised: any other export is refused with a route to Import another archive.
 */
export const ARCHIVE_APPROVE_TOOL_NAME = 'olympus_archive_approve';
/** Computer only: decline an agent's request (to import or to remove), or dismiss a finished check (`{request_id}`). */
export const ARCHIVE_DECLINE_TOOL_NAME = 'olympus_archive_decline';
/**
 * Computer only (destructive, the panel confirms): remove one imported archive
 * (`{archive_id}`), or approve an agent's request to remove one (`{request_id}`).
 */
export const ARCHIVE_REMOVE_TOOL_NAME = 'olympus_archive_remove';
/**
 * Computer only: stop one import that is an input of a source (`{archive_id}`).
 * What it imported so far stays in the source; nothing is deleted.
 */
export const ARCHIVE_STOP_TOOL_NAME = 'olympus_archive_stop';

/**
 * Computer only, unlocked local session only: approve the local model the
 * privacy check is waiting on (Needs you, `privacy:classifier_approval`).
 * Takes no arguments: it approves exactly the lane, profile, model and prompt
 * the check reports waiting, as `olympus tier classifier approve` does.
 */
export const CLASSIFIER_APPROVE_TOOL_NAME = 'olympus_privacy_classifier_approve';
/**
 * The archive tools and Approve (the privacy check's local model), which only
 * the person at this computer's dashboard may use: a
 * local-grade control session (workers/http.ts), never the worker bearer nor
 * a session a bearer or its launch ticket minted. The computer's host page
 * opens that session (the local unlock) before the first of them.
 */
export const COMPUTER_LOCAL_SESSION_TOOL_NAMES: readonly string[] = [
  ARCHIVE_UPLOAD_START_TOOL_NAME,
  ARCHIVE_UPLOAD_STATUS_TOOL_NAME,
  ARCHIVE_UPLOAD_CANCEL_TOOL_NAME,
  ARCHIVE_APPROVE_TOOL_NAME,
  ARCHIVE_DECLINE_TOOL_NAME,
  ARCHIVE_REMOVE_TOOL_NAME,
  ARCHIVE_STOP_TOOL_NAME,
  CLASSIFIER_APPROVE_TOOL_NAME,
];

/**
 * Every tool the panel calls, and so the only tools an Olympus host runs for
 * it (POST /dashboard/tools/call, the Control UI's gateway method). Search and
 * the answer tools are the conversation's, not the panel's.
 */
export const PANEL_TOOL_NAMES = [
  'olympus_limits',
  DASHBOARD_TOOL_NAME,
  CONNECT_SOURCE_TOOL_NAME,
  SCOPE_LIST_TOOL_NAME,
  SCOPE_SET_TOOL_NAME,
  DISCONNECT_SOURCE_TOOL_NAME,
  DELETE_SOURCE_DATA_TOOL_NAME,
  MODEL_SET_TOOL_NAME,
  MODEL_RETRY_TOOL_NAME,
  'olympus_privacy_get',
  'olympus_privacy_set',
  'olympus_privacy_questions',
  'olympus_privacy_check',
  SYNC_SOURCE_TOOL_NAME,
] as const;

/**
 * The computer adds Index faster, Unpair, listing and opening unreadable
 * files, importing archives and approving the privacy check's local model
 * to the panel's tools.
 */
export const COMPUTER_HOST_TOOL_NAMES: readonly string[] = [
  ...PANEL_TOOL_NAMES,
  INDEX_FASTER_TOOL_NAME,
  UNPAIR_SOURCE_TOOL_NAME,
  OPEN_UNREADABLE_FILE_TOOL_NAME,
  UNREADABLE_FILES_PAGE_TOOL_NAME,
  ARCHIVE_UPLOAD_START_TOOL_NAME,
  ARCHIVE_UPLOAD_STATUS_TOOL_NAME,
  ARCHIVE_UPLOAD_CANCEL_TOOL_NAME,
  ARCHIVE_APPROVE_TOOL_NAME,
  ARCHIVE_DECLINE_TOOL_NAME,
  ARCHIVE_REMOVE_TOOL_NAME,
  ARCHIVE_STOP_TOOL_NAME,
  CLASSIFIER_APPROVE_TOOL_NAME,
];

/** The `_meta` key carrying the picker's names to the widget only. */
export const SCOPE_UI_META_KEY = 'olympus/scope';

/** Sources a person can connect from ChatGPT with Olympus's own (publisher) apps. */
export type ChatGptOAuthSource = 'gmail' | 'google-drive' | 'dropbox';
/** A registered folder-scoped file source (`core/file-scope-sources.ts`); the registry validates it. */
export type ChatGptFolderSourceId = string;
export type ChatGptMailSourceId = 'gmail.email';
export type ChatGptScopeSourceId = ChatGptFolderSourceId | ChatGptMailSourceId;
export type ChatGptDisconnectSourceId =
  | 'gmail.email'
  | 'google_drive.docs'
  | 'dropbox.files'
  | 'x.bookmarks'
  | 'readwise.library'
  | 'evernote.notes'
  | 'local.files';
/**
 * Sources whose indexed data the panel may delete: the Disconnect set, plus the
 * paired-session chat sources once a CLEAN Unpair has ended their pairing
 * (they have no Disconnect; Unpair is their disconnect). Widening this never
 * widens Disconnect.
 */
export type ChatGptDeleteSourceId = ChatGptDisconnectSourceId | 'telegram.messages' | 'whatsapp.personal.messages';

/**
 * `olympus_connect_source {source}` → structuredContent. The provider's sign-in
 * completes on the engine whichever device opened the link (the provider
 * returns through auth.olympusplugin.ai and the relay to this Mac). The source
 * then shows `Needs you` until its folders or mail are chosen.
 */
export interface ConnectSourceResult {
  status: 'open_link';
  source: ChatGptOAuthSource;
  openUrl: string;
  expiresAt: string;
}

export type ScopeSelectionState = 'ingest' | 'metadata_only' | 'on_demand' | 'exclude';

export interface ScopeSelection {
  /** Opaque provider key from a node. */
  key: string;
  state: ScopeSelectionState;
  /** Root-to-parent keys, as the list returned them, for nearest-choice evaluation. */
  ancestor_keys?: string[];
}

/** One folder (only in `_meta`). */
export interface ScopeFolderNode {
  key: string;
  parent_key?: string;
  name: string;
  /** `file` is for listings that offer files; a source's scope lists folders. */
  kind: 'folder' | 'file';
  has_children: boolean;
  selectable: boolean;
  /**
   * Forwarded from the provider's listing when it reports them (the Dropbox
   * and Drive folder listings do not today); absent otherwise.
   */
  size_bytes?: number;
  file_count?: number;
  /** The computer asks the person before this folder opens (control-ui-contract.ts OlympusFolderAccess). */
  access?: ScopeFolderAccess;
  /** A mounted disk rather than a folder: listed after the folders, tagged Disk. */
  is_disk?: true;
  /** The folder is an Obsidian vault. */
  notes_app?: 'obsidian' | 'reflect';
}

/** Where the computer's own privacy rules stand for a folder, in the words the picker shows. */
export interface ScopeFolderAccess {
  state: 'needs_permission' | 'waiting' | 'denied' | 'needs_helper' | 'needs_full_disk_access';
  message: string;
  settings_url?: string;
}

/**
 * `olympus_scope_list {source_id: Drive|Dropbox, parent_key?, cursor?}`: one
 * level. Mixed is computed by the UI from `selections` and keys. Same
 * semantics as the Mac's folder picker (control-ui-contract.ts
 * OlympusFolderScopeBrowseResult).
 */
export interface FolderScopeList {
  kind: 'folders';
  source_id: ChatGptFolderSourceId;
  account_generation: string;
  scope_revision: string;
  status: 'scope_pending' | 'approved';
  nodes: ScopeFolderNode[];
  next_cursor?: string;
  /** With `next_cursor`: how many more folders follow this page ("N more"). */
  remaining?: number;
  /**
   * The level holds more folders than Olympus reads at once, so some are not
   * listed at all (not on this page or any later one); `remaining` counts
   * only the folders that were read.
   */
  truncated?: true;
  /** Why this level lists no folders, or what the whole computer needs (top level). */
  access?: ScopeFolderAccess;
  /** The source's own words for choosing everything (file-scope-sources.ts), when it has no account. */
  whole_words?: { row: string; prompt: string; confirm: string; summary: string; onlyFull: string; needConfirm: string };
  selections: ScopeSelection[];
  whole_account_selected: boolean;
}

export type MailWindow = '6m' | '1y' | '2y' | '5y' | 'all';
export type MailCategory = 'primary' | 'social' | 'promotions' | 'updates' | 'forums';

/** The mail picker's choices (control-ui-contract.ts OlympusMailScopeDraft). */
export interface MailScopeDraft {
  window: MailWindow;
  skipped_categories: MailCategory[];
  skipped_labels: Array<{ id: string; name: string }>;
  always_private_senders: string[];
  skip_senders: string[];
}

/**
 * `olympus_scope_list {source_id: 'gmail.email', draft?}`: the saved choices
 * (or `draft`, to refresh the estimate) with the labels to choose from.
 */
export interface MailScopeList {
  kind: 'mail';
  source_id: ChatGptMailSourceId;
  account_generation: string;
  scope_revision: string;
  status: 'scope_pending' | 'approved';
  draft: MailScopeDraft;
  /** Labels the person may skip. */
  labels: Array<{ id: string; name: string; system: boolean }>;
  categories: Array<{ category: MailCategory; messages_total?: number }>;
  operator_exclusions?: { gmail_query: boolean; categories: MailCategory[]; other_labels: boolean; verification_codes: boolean };
  /** Frequent senders in a sample, to mark Private or skip. */
  sender_suggestions: Array<{ sender: string; sample_messages: number }>;
  /** Gmail's own estimate for this draft: full-content and metadata-only messages. */
  estimate?: { content_messages: number; metadata_messages: number; total_messages: number };
}

/** The full picker data: `_meta[SCOPE_UI_META_KEY]` of a scope tool result. */
export type ScopeList = FolderScopeList | MailScopeList;

/** A scope tool's `structuredContent`: counts and opaque revision ids only. */
export interface ScopeSummary {
  kind: 'folders' | 'mail';
  source_id: ChatGptScopeSourceId;
  status: 'scope_pending' | 'approved';
  account_generation: string;
  scope_revision: string;
  /** Folders: on this page. Mail: labels offered. */
  shown: number;
  has_more: boolean;
  /** Saved or drafted choices, counted. */
  choices: number;
  whole_account_selected: boolean;
  estimate?: MailScopeList['estimate'];
}

/**
 * `olympus_scope_set`: folders `{source_id, account_generation, scope_revision,
 * selections, whole_account_selected, confirm_whole_account?}` or mail
 * `{source_id: 'gmail.email', account_generation, scope_revision, mail}`.
 * Saves through the same compare-and-swap the Mac picker uses, then starts
 * indexing. Whole account needs `confirm_whole_account: true` (the UI's own
 * visible confirmation).
 */
export type ScopeSetResult =
  | { status: 'saved'; source_id: ChatGptScopeSourceId; scope_revision: string; indexing_started: boolean }
  /** Someone changed the scope first: `current` counts the fresh list, whose data is in `_meta`. */
  | { status: 'conflict'; source_id: ChatGptScopeSourceId; current: ScopeSummary };

/** Sources Sync now can run for from ChatGPT. */
export type ChatGptSyncSourceId = ChatGptDisconnectSourceId;

/**
 * `olympus_sync_source {source_id}` → structuredContent. `checking`: a sync
 * started; `busy`: one was already running, so nothing new started;
 * `too_soon`: this source was pressed less than a minute ago. Counts and
 * enums only, never a file or folder name.
 */
export interface SyncSourceResult {
  status: 'checking' | 'busy' | 'too_soon';
  source_id: ChatGptSyncSourceId;
}

/** `olympus_disconnect_source {source_id}` (destructive: the UI confirms). Indexed data stays. */
export interface DisconnectSourceResult {
  status: 'disconnected';
  source_id: ChatGptDisconnectSourceId;
}

/**
 * `olympus_delete_source_data {source_id}` (destructive: the UI confirms). The
 * source must already be disconnected. `restarting`: the engine's worker is
 * restarting so it stops serving the deleted data from files it still held open.
 */
export interface DeleteSourceDataResult {
  status: 'deleted';
  source_id: ChatGptDeleteSourceId;
  restarting: boolean;
}

/**
 * `olympus_model_set {embedding?: 'built_in', answers?: 'local' | 'venice' | 'tinfoil'}`:
 * switches between options already configured on the Mac; it never takes a
 * key. Embeddings: the built-in model only; moving an index that embeds with
 * another model is a re-embed and is refused (`embedding_change_needs_approval`).
 * Answers: Venice only when its key is already on the Mac, local only when a
 * local answer model is configured (`model_not_configured` otherwise); the
 * engine's worker restarts to apply it. The panel's Models row is status
 * only: `models.change` carries `disabledReason` (change models on the Mac).
 */
export interface ModelSetResult {
  status: 'applied' | 'unchanged';
  embedding: 'built_in' | 'custom';
  answers?: 'local' | 'venice' | 'tinfoil';
  /** The worker restarts to apply the change; the dashboard reads `restarting` while the search model reloads. */
  restarting: boolean;
}

/**
 * `olympus_model_retry {model: 'embedding' | 'answers' | 'transcription'}`
 * (app-only): starts the built-in model's install again after it failed (it
 * resumes a partial download); for `transcription` it is also Download now,
 * ahead of any audio. Answers at once; the dashboard shows the install's
 * progress. `model_not_configured` when that model is not the built-in one
 * here.
 */
export interface ModelRetryResult {
  status: 'retrying';
  model: 'embedding' | 'answers' | 'transcription';
}

/* ------------------------------------------------------------------ */
/* Privacy settings (contract v1 addition, 2026-10-01)                 */
/* ------------------------------------------------------------------ */
/*
 * Set once in setup, inside ChatGPT ("In your own words, what's private for
 * you?"), and editable later from the dashboard; not in the folder picker.
 * Tiers: Personal (reaches ChatGPT through olympus_search), Private (stays on
 * the Mac; the private answer panel only) and Secret (detected automatically,
 * never leaves). Rules name folders, labels or senders that are ALWAYS
 * Private; the description is the owner's own words, which the private
 * classifier on the Mac reads.
 *
 * Names: a rule's `key`, `value` and `display` travel only in
 * `_meta[PRIVACY_META_KEY]`, like the picker. `structuredContent` carries
 * the description (owner-approved: OpenAI may see category words) and counts.
 */

export const PRIVACY_GET_TOOL_NAME = 'olympus_privacy_get';
export const PRIVACY_SET_TOOL_NAME = 'olympus_privacy_set';
export const PRIVACY_QUESTIONS_TOOL_NAME = 'olympus_privacy_questions';
export const PRIVACY_CHECK_TOOL_NAME = 'olympus_privacy_check';
/** The `_meta` key carrying the privacy rules to the widget only. */
export const PRIVACY_META_KEY = 'olympus/privacy';

export type PrivacyRuleKind = 'folder' | 'label' | 'sender' | 'chat';
/** Chat sources an always-Private chat rule may name (privacy-profile.ts RULE_SOURCES.chat). */
export type PrivacyChatSourceId = 'telegram.messages' | 'whatsapp.personal.messages';

/** A folder that is always Private: the picker's opaque node key. */
export interface PrivacyFolderRule {
  kind: 'folder';
  source_id: ChatGptFolderSourceId;
  key: string;
  /** The folder's name when the UI sent it; only ever in `_meta`. */
  display?: string;
}

/** A Gmail label that is always Private: its id, and its name as `value`. */
export interface PrivacyLabelRule {
  kind: 'label';
  source_id: 'gmail.email';
  key: string;
  value: string;
}

/** A sender that is always Private: an address or a whole `@domain`. */
export interface PrivacySenderRule {
  kind: 'sender';
  source_id: 'gmail.email';
  value: string;
}

/**
 * A chat that is always Private: the owner's own whole-chat rule. `key` is the
 * conversation id the chat's messages carry; `display` its name, only in `_meta`.
 */
export interface PrivacyChatRule {
  kind: 'chat';
  source_id: PrivacyChatSourceId;
  key: string;
  display?: string;
}

/**
 * One always-Private rule, as `olympus_privacy_set` takes it and
 * `olympus_privacy_get` returns it (only in `_meta[PRIVACY_META_KEY]`).
 * Caps: 100 rules; key 1024 characters; label name and display 200; sender
 * an address or `@domain` of at most 240.
 */
export type PrivacyRuleView = PrivacyFolderRule | PrivacyLabelRule | PrivacySenderRule | PrivacyChatRule;

/** `olympus_privacy_get {}` → `_meta[PRIVACY_META_KEY]`; also `olympus_privacy_set`'s. */
export interface PrivacySettings {
  /** First-run only; never returned after either setup path chooses a policy. */
  privateAnswerChoice?: { pending: true; options: readonly PrivateAnswerOption[] };
  /** Current Private-answer mode and the same choices first run offers. */
  privateAnswerMode?: { id: typeof PRIVATE_ANSWER_OPTIONS[number]['id'] | 'custom'; label: string; options: readonly PrivateAnswerOption[] };
  /** False until the owner has saved privacy settings once. */
  configured: boolean;
  /** The owner's own words; empty until set. At most 2000 characters. */
  description: string;
  /** At most 100. */
  rules: PrivacyRuleView[];
  /** Items waiting for the privacy check (held Private, keyword-searchable, not embedded). */
  pendingCount: number;
  /**
   * olympus_privacy_get only: the panel's confirmation for a save that
   * lowers protection (see PrivacySetInput). In `_meta`, so the model never
   * sees it.
   */
  confirmation?: string;
  /**
   * Opaque compare-and-swap token over the saved settings (description and
   * every rule, Secrets-location rules included). Send it back as
   * `olympus_privacy_set {revision}`; a save against an older one is refused
   * with status `conflict` and the current settings.
   */
  revision?: string;
}

/** A privacy tool's `structuredContent`: the description and counts, never a rule. */
export interface PrivacySummary {
  /** `conflict`: not saved, the settings changed since `revision`; `_meta` carries the current ones. */
  status: 'current' | 'saved' | 'conflict';
  configured: boolean;
  description: string;
  ruleCount: number;
  pendingCount: number;
}

/**
 * `olympus_privacy_set {description?, rules?}`: each field given replaces
 * the saved one; the other stays. `rules` is the whole list (the UI sends
 * every rule it shows). Validated and size-capped (description 2000
 * characters, 100 rules, display 200); `invalid_params` otherwise. Saving
 * applies the rules to classification at the next sync.
 *
 * Owner-only (review P-1, 2026-10-02): the tool is hidden from the model, and
 * a save that removes a saved rule or changes the description is refused
 * (`privacy_owner_only`) unless it carries `confirmation` from a recent
 * olympus_privacy_get (30 minutes, spent by the save). Adding rules needs
 * no confirmation.
 *
 * With `revision`, the save happens only if the settings still match it
 * (compare-and-swap, like `olympus_scope_set`'s `scope_revision`): two open
 * panels cannot silently overwrite each other's always-Private rules.
 */
export interface PrivacySetInput {
  private_answer_mode?: typeof PRIVATE_ANSWER_OPTIONS[number]['id'];
  description?: string;
  rules?: PrivacyRuleView[];
  confirmation?: string;
  /** The `revision` the panel was showing; optional for now, checked when given. */
  revision?: string;
}

/* ------------------------------------------------------------------ */
/* olympus_search                                                      */
/* ------------------------------------------------------------------ */

/** One released item: Public or Personal only; `url` only where the release gate let it through. */
export interface SearchEvidence {
  /** Citation id for ChatGPT's answer, `E1`, `E2`, ... */
  id: string;
  /** The product's name for the source (Gmail, Google Drive, Files, ...). */
  source: string;
  title?: string;
  url?: string;
  date?: string;
  /** Saved or last-updated date (YYYY-MM-DD) when it differs from `date`. */
  updated?: string;
  excerpt?: string;
}

/** `olympus_search {question, limit?}` → structuredContent. */
export interface SearchResult {
  status: 'found' | 'none';
  evidence: SearchEvidence[];
  coverage: {
    searchedSources: number;
    unreadableItems: number;
    /** Matches in folders the owner set to Names only (contents not read on purpose). */
    namesOnlyItems: number;
    partiallyReadItems: number;
    /** Items in the searched sources whose privacy tier is still open (held from search until decided). */
    unclassifiedItems: number;
    /** Model-facing: when to bring these counts up (only if asked why something is missing, or the answer depends on it). */
    instruction: string;
  };
  /**
   * Fixed sentences the reply may need: a Private match, items held back,
   * instruction-like excerpts, and the Names-only hint only when Names-only
   * matches are why nothing could be answered. Coverage counts are not
   * recited here; they sit in `coverage`.
   */
  notes: string[];
}
