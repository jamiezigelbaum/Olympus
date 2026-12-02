import { parseSourceItemReadResult, type SourceItemReadResult } from './source-item-read.ts';
import { sourceItemReadSelectedItem, sourceItemReadPage } from './source-index/selected-items.ts';
import { ANSWER_RELEASE_UNVERIFIED, isWithheldSourceAnswer, withheldSourceAnswer, recordReleaseManifest } from './release-manifest.ts';
import { parseFollowUp, type SourceAnswerFollowUp } from './follow-up.ts';
import { workerFetch } from './worker-transport.ts';
import { isSourceIndexReadSurfaceEnabled, type OlympusConfig } from './config.ts';
import { assertNoRawEmailFields } from './email-policy.ts';
import { fetchWithTimeout, isAbortError } from './http-timeout.ts';
import { OperationError, type OperationErrorCode } from './operation-error.ts';
import { operationCallerToWire, type OperationCaller } from './operation-caller.ts';
import { canonicalSourceCorpusId, createPublicSourceCorpusRegistry, createSourceCorpusRegistry, type SourceCorpusConfig } from './source-corpus-registry.ts';
import type { SourceTrustDomain } from './source-index/types.ts';
import {
  sourceWatchAuthenticatedRouteHeaders,
  type SourceWatchAuthenticatedRoute,
  type SourceWatchMode,
} from './source-watch.ts';
import { withWorkerAuthHeader, workerAuthTokenProvider } from './worker-auth.ts';
import { privacyBacklogCoverageNote } from './privacy-backlog-coverage.ts';

export type EmailFetch = (url: string, init: RequestInit) => Promise<Response>;
export interface EmailTransportRequestOptions {
  /**
   * Caller-declared wait budget for this one request. It can only extend the
   * configured lane timeout, never shorten it, so a slow-but-finishing local
   * analyst is not cut off by a lane default the caller already out-waited.
   */
  timeoutMs?: number;
  /**
   * A higher ceiling than MAX_EMAIL_REQUEST_TIMEOUT_MS for this one request.
   * Only for a caller that is not inside the OpenClaw Gateway (its lane timer
   * must stay at or under 600s): the anonymous ask off the Gateway waits for
   * a whole zkAPI session.
   */
  maxTimeoutMs?: number;
}

export interface EmailTransport {
  requestJson(url: string, init: RequestInit, options?: EmailTransportRequestOptions): Promise<unknown>;
}

const MAX_EMAIL_WORKER_ERROR_MESSAGE_LENGTH = 512;
const MAX_EMAIL_WORKER_ERROR_BODY_LENGTH = 8 * 1024;
const PASSTHROUGH_EMAIL_WORKER_ERROR_CODES: ReadonlyMap<string, OperationErrorCode> = new Map([
  ['not_personal', 'not_personal'],
  ['unsupported_filter', 'unsupported_filter'],
  ['invalid_request', 'invalid_request'],
  // olympus_limits refusals (owner-limits.ts) carry no source content.
  ['invalid_params', 'invalid_params'],
  // The engine split's answers when the background cannot take a forwarded action (engine-split/runtime.ts).
  ['worker_restarting', 'worker_restarting'],
  ['engine_background_unavailable', 'email_unreachable'],
  ['engine_background_failed', 'email_error'],
  ['source_index_policy_violation', 'source_index_policy_violation'],
]);

export type SourceIndexAnswerCorpusId = string;
export type SourceIndexStatusCorpusId = string;
export type SourceIndexSearchCorpusId = string;
export type SourceIndexSearchAttachmentType = 'image' | 'video' | 'audio' | 'file' | 'link' | 'other';

export interface ConsultAskClientOptions {
  question: string;
  level?: 'strict' | 'standard';
  cleanup?: 'as_written' | 'light_cleanup' | 'custom';
  remember?: boolean;
  model?: string;
  timeoutMs?: number;
  /** Raises the lane ceiling for this ask; only off the OpenClaw Gateway (see EmailTransportRequestOptions.maxTimeoutMs). */
  maxTimeoutMs?: number;
  /** The calling agent: its hosting provider chooses the model setting (never the provider that holds the conversation). */
  caller?: OperationCaller;
  signal?: AbortSignal;
}

/**
 * What `archive_import` sends the worker (workers/archive-import/agent.ts):
 * the action, and the path or archive id it names. The path is text; nothing
 * on this side opens it either.
 */
export interface ArchiveImportClientOptions {
  action: 'start' | 'status' | 'remove';
  path?: string;
  archiveId?: string;
  signal?: AbortSignal;
}

export type PrivacyItemClientOptions =
  | { action: 'find'; query?: string; recent?: boolean; limit?: number; signal?: AbortSignal }
  | { action: 'raise'; itemId: string; signal?: AbortSignal };

/**
 * A zkAPI session may take many minutes: the owner's writer (up to its
 * timeout, 3 min by default), the route becoming ready (2 min), the consult
 * (6 min by default, configurable up to 30), then settlement. Off the
 * Gateway the ask waits the job deadline (20 min); inside it the lane stays
 * at the Gateway's 10-minute ceiling, which is also the tool watchdog's.
 */
export const CONSULT_ASK_CLIENT_TIMEOUT_MS = 20 * 60_000;

export interface SourceIndexAnswerOptions {
  question: string;
  query?: string;
  account?: string;
  corpusId?: SourceIndexAnswerCorpusId;
  corpusIds?: string[];
  approvedScopeKey?: string;
  chatScope?: string;
  conversationId?: string;
  senderId?: string;
  senderLabel?: string;
  authoredAfter?: string;
  authoredBefore?: string;
  selectedItems?: SourceAnswerSelectedItemOption[];
  /** A follow-up option's opaque scope handle (core/follow-up.ts). */
  narrow?: string;
  retrievalMode?: 'keyword' | 'hybrid';
  analystProvider?: 'default' | 'local' | 'venice' | 'tinfoil' | 'cloud';
  analystModel?: string;
  maxResults?: number;
  includeSecureLocal?: boolean;
  includeSecureLocalContent?: boolean;
  includeInternal?: boolean;
  includeInternalContent?: boolean;
  internalContentMaxBytes?: number;
  timeoutMs?: number;
  /** The calling agent, for the answer's audit entry. Attribution only. */
  caller?: OperationCaller;
  /** Ends the worker request early (a hand-off job's deadline). Never sent. */
  signal?: AbortSignal;
}

export interface SourceAnswerSelectedItemOption {
  corpus_id: string;
  family: string;
  provider: string;
  account_scope: string;
  provider_item_id: string;
  local_item_id: string;
  provider_thread_id?: string;
  provider_conversation_id?: string;
  provider_file_id?: string;
  source_version?: string;
  title?: string;
  conversation_label?: string;
  author_label?: string;
  uri?: string;
  authored_at?: string;
  updated_at?: string;
}

export interface SourceIndexStatusOptions {
  account?: string;
  corpusId?: SourceIndexStatusCorpusId;
  approvedScopeKey?: string;
  chatScope?: string;
  conversationId?: string;
  includeSenderAggregation?: boolean;
  maxSenders?: number;
  includePathPrefixes?: string[];
  excludePathPrefixes?: string[];
  extractorKind?: string;
  extractorVersion?: string;
  mimeTypes?: string[];
  mimeTypePrefixes?: string[];
  fileExtensions?: string[];
  requiredArtifactKind?: string;
  requiredArtifactWarning?: string;
  qaVerdicts?: string[];
  sourceExtractorKinds?: string[];
  sourceJobStatuses?: string[];
  includeReadinessLedger?: boolean;
  includeIngestionLedger?: boolean;
  includeItems?: boolean;
  maxItems?: number;
  query?: string;
}

export interface XBookmarksContentRecoveryOptions {
  execute?: boolean;
  limit?: number;
}

export interface SourceWatchCreateOptions {
  route: SourceWatchAuthenticatedRoute;
  corpusId: string;
  queryText: string;
  mode: SourceWatchMode;
  expiresAt?: string;
  maxDeliveryAttempts?: number;
}

export interface SourceWatchesOptions {
  route: SourceWatchAuthenticatedRoute;
  limit?: number;
  cursor?: string;
}

export interface SourceWatchCancelOptions {
  route: SourceWatchAuthenticatedRoute;
  watchId: string;
  reason?: string;
}

export interface SourceWatchResult {
  kind: 'source_watch';
  watch: Record<string, unknown>;
  policy: {
    raw_source_exposed: false;
    source_text_returned: false;
    message_bodies_returned: false;
    evidence_pointers_only: true;
  };
}

export interface SourceWatchesResult {
  kind: 'source_watches';
  watches: Record<string, unknown>[];
  next_cursor?: string;
  policy: SourceWatchResult['policy'];
}

export interface SourceIndexSearchOptions {
  query: string;
  corpusId: SourceIndexSearchCorpusId;
  retrievalMode?: 'keyword' | 'hybrid';
  account?: string;
  folderId?: string;
  folderName?: string;
  approvedScopeKey?: string;
  chatScope?: string;
  trustDomain?: string;
  conversationId?: string;
  senderId?: string;
  senderLabel?: string;
  authoredAfter?: string;
  authoredBefore?: string;
  participantId?: string;
  after?: string;
  before?: string;
  includeDeleted?: boolean;
  attachmentType?: SourceIndexSearchAttachmentType;
  maxResults?: number;
  includeLocators?: boolean;
  /** Default true: also search the source's other tier corpora (P1b). */
  allTiers?: boolean;
}

export interface SourceIndexAnswerResult {
  answer: string;
  evidence: unknown[];
  secret_locations?: SourceSecretLocation[];
  follow_up?: SourceAnswerFollowUp;
  deep_read?: { id: string; sectionsTotal: number };
  deep_read_notice?: string;
  deep_read_refused?: string;
  audit: {
    searched_corpora: string[];
    skipped_corpora: unknown[];
    lane_audits: unknown[];
    self_heal?: {
      attempted: boolean;
      corpus_id?: string;
      entry_id_hash?: string;
      provider_file_id_hash?: string;
      prior_state?: {
        extraction_status?: string;
        extraction_completeness?: string;
      };
      action?: 'forced_reextract';
      outcome: 'healed' | 'in_progress' | 'failed' | 'skipped';
      retry_after_ms?: number;
      reason?: string;
    };
    answer_synthesis?: {
      analyst_backend?: 'local' | 'venice' | 'tinfoil' | 'cloud';
      requested_analyst_provider?: 'default' | 'local' | 'venice' | 'tinfoil' | 'cloud';
      requested_analyst_model?: string;
      analyst_fallback?: {
        from: 'venice' | 'cloud';
        to: 'local';
        reason: 'timeout' | 'error' | 'escalation' | 'unavailable';
      };
      private_context_used?: boolean;
      secure_local_items_consulted?: number;
      internal_items_consulted?: number;
      raw_source_exposed: false;
    };
    latency_ms: number;
    phase_timings?: SourceIndexAnswerPhaseTimings;
    raw_source_exposed: false;
  };
  policy: {
    raw_source_exposed: false;
    source_packets_exposed: false;
    internal_content_exposed: boolean;
    secure_local_content_exposed: boolean;
    castor_safe_bridge: true;
  };
  internal_context?: unknown;
  opsec?: {
    structured_evidence: unknown[];
    release_decision: unknown;
    raw_source_exposed: false;
  };
}

export interface SourceIndexAnswerPhaseTimings {
  lane_setup_ms: number;
  bulk_gate_ms: number;
  evidence_pack_ms?: number;
  self_heal_ms?: number;
  analyst_ms?: number;
  release_gate_ms?: number;
  total_ms: number;
}

export interface SourceIndexStatusResult {
  kind: 'source_index_status';
  generated_at: string;
  corpora: unknown[];
  ingestion_ledger?: unknown;
  sender_aggregation?: unknown;
  policy: {
    read_only: true;
    raw_source_exposed: false;
    source_packets_exposed: false;
    source_text_returned: false;
    secure_local_item_metadata_exposed: false;
    castor_visible: true;
  };
}

/** Where a Secret lives: location only (design section 2.3). */
export interface SourceSecretLocation {
  source: string;
  /** Opaque reference; the only handle when the item's metadata is Private. */
  ref: string;
  locator?: string;
  title?: string;
  finding_kinds: string[];
}

export interface SourceIndexSearchResult {
  kind: 'source_index_search';
  corpus_id: SourceIndexSearchCorpusId;
  retrieval_source: 'local_index';
  hits: unknown[];
  secret_locations?: SourceSecretLocation[];
  /**
   * Fixed sentences about what this search could not cover yet: today only
   * the privacy-backlog note (core/privacy-backlog-coverage.ts), built here
   * from the worker's count. Never item metadata.
   */
  coverage_notes?: string[];
  audit: {
    /** Present when the search covered the source's other tier corpora too. */
    searched_corpora?: string[];
    request_id: string;
    retrieval_source: 'local_index';
    queries_attempted: number;
    retrieval_mode?: 'keyword' | 'hybrid';
    requested_retrieval_mode?: 'keyword' | 'hybrid';
    keyword_candidates?: number;
    vector_candidates?: number;
    fused_candidates?: number;
    semantic_skipped_reason?: string;
    embedding_model_id?: string;
    embedding_epoch?: string;
    vector_backend?: string;
    metadata_hits: number;
    items_returned: number;
    latency_ms: number;
    raw_source_exposed: false;
    source_text_returned: boolean;
    locators_requested?: boolean;
    /**
     * Hits withheld because their row is Private by its own tier while the
     * search read no Private store. A count only; never what they were.
     */
    private_tier_withheld?: number;
  };
  policy: {
    raw_source_exposed: false;
    source_text_returned: boolean;
    source_packets_exposed: false;
    local_only: boolean;
    trust_domain: SourceTrustDomain;
    locators_exposed?: boolean;
    locator_release?: 'explicit_request';
  };
}

export interface EmailSourcePacketItem {
  item_id?: string;
  thread_id?: string;
  subject?: string;
  from?: string;
  to?: string;
  date?: string;
  sanitized_text?: string;
  provenance: {
    source?: 'gmail';
    provider?: 'gmail';
    account?: string;
    message_id?: string;
    thread_id?: string;
    local_message_id?: string;
    chunk_ids?: string[];
    sync_run_id?: string;
    checkpoint_id?: string;
    source_version?: string;
  };
}

export interface EmailSafeAudit {
  request_id: string;
  queries_attempted: number;
  metadata_hits: number;
  evidence_count: number;
  reasoner_ms: number;
  fallback_used: boolean;
  planner_used?: boolean;
  planner_fallback_used?: boolean;
  planned_search_count?: number;
  planner_failure_reason?: EmailPlannerFailureReason;
  retrieval_searches_attempted?: number;
  retrieval_search_summaries?: EmailRetrievalSearchSummary[];
}

export type EmailPlannerFailureReason = 'timeout' | 'http_error' | 'invalid_json' | 'invalid_plan' | 'empty_plan' | 'error';

export interface EmailRetrievalSearchSummary {
  source: 'baseline' | 'planner';
  index: number;
  hits: number;
  new_candidates_after_dedupe: number;
  capped: boolean;
}

const sourceAnswerTickets = new WeakMap<object, string>();

export class EmailClient {
  private config: OlympusConfig;
  private transport: EmailTransport;

  constructor(
    config: OlympusConfig,
    transport: EmailTransport = createEmailTransport(config),
  ) {
    this.config = config;
    this.transport = transport;
  }

  /**
   * "Ask anonymously": one typed question prepared at the chosen level and
   * sent through zkAPI by the worker (core/consult-ask.ts). The worker's
   * outcome, refusals included, comes back as a result, never as an error.
   */
  async askAnonymously(options: ConsultAskClientOptions): Promise<unknown> {
    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before asking anonymously.',
      );
    }
    return this.transport.requestJson(`${this.config.email.baseUrl}/consult/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(options.signal ? { signal: options.signal } : {}),
      body: JSON.stringify({
        question: options.question,
        ...(options.level ? { level: options.level } : {}),
        ...(options.cleanup ? { cleanup: options.cleanup } : {}),
        ...(options.remember !== undefined ? { remember: options.remember } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.caller ? { caller: operationCallerToWire(options.caller) } : {}),
      }),
    }, {
      timeoutMs: options.timeoutMs ?? CONSULT_ASK_CLIENT_TIMEOUT_MS,
      ...(options.maxTimeoutMs !== undefined ? { maxTimeoutMs: options.maxTimeoutMs } : {}),
    });
  }

  /**
   * olympus_limits: the stops live in the engine's Bun store, so the engine
   * lists and continues them (owner-limits.ts). Refusals arrive as errors.
   */
  async ownerLimits(params: Record<string, unknown>): Promise<unknown> {
    if (!this.config.email.enabled) {
      throw new OperationError('email_not_configured', 'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before continuing stopped work.');
    }
    try {
      return await this.transport.requestJson(`${this.config.email.baseUrl}/limits`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
      });
    } catch (error) {
      // Restarting, unanswered or failed: a continue may already have applied, so never say it did not.
      if (error instanceof OperationError && (error.code === 'worker_restarting' || error.code === 'email_unreachable' || error.code === 'email_error')) {
        throw new OperationError(error.code, error.message, 'It may still go through. Run olympus limits in a moment to see whether the stop is still open.');
      }
      throw error;
    }
  }

  /**
   * Ask the worker to import an archive or remove one, or list them
   * (archive_import). The worker only records the request and reads; the
   * person approves on the computer's dashboard. Its outcome, refusals
   * included, comes back as a result, never as an error.
   */
  async archiveImport(options: ArchiveImportClientOptions): Promise<unknown> {
    if (!isSourceIndexReadSurfaceEnabled(this.config)) {
      throw new OperationError(
        'source_index_not_enabled',
        'Archive import is off because the source index is disabled.',
        'Enable sourceIndex.enabled to turn on the source read surface.',
      );
    }
    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before importing an archive.',
      );
    }
    return this.transport.requestJson(`${this.config.email.baseUrl}/archive-import/${options.action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(options.signal ? { signal: options.signal } : {}),
      body: JSON.stringify({
        ...(options.path !== undefined ? { path: options.path } : {}),
        ...(options.archiveId !== undefined ? { archive_id: options.archiveId } : {}),
      }),
    });
  }

  /**
   * The agent's side of the one-item privacy change (privacy_item_find,
   * privacy_item_set): find items whose names are Personal, or raise one to
   * Private. The worker route has no way to lower an item.
   */
  async privacyItem(options: PrivacyItemClientOptions): Promise<unknown> {
    if (!isSourceIndexReadSurfaceEnabled(this.config)) {
      throw new OperationError(
        'source_index_not_enabled',
        'Privacy labels cannot be changed because the source index is disabled.',
        'Enable sourceIndex.enabled to turn on the source read surface.',
      );
    }
    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up.',
      );
    }
    const body = options.action === 'find'
      ? {
          ...(options.query !== undefined ? { query: options.query } : {}),
          ...(options.recent !== undefined ? { recent: options.recent } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
        }
      : { item_id: options.itemId };
    return this.transport.requestJson(`${this.config.email.baseUrl}/privacy-item/${options.action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(options.signal ? { signal: options.signal } : {}),
      body: JSON.stringify(body),
    });
  }

  async sourceAnswer(options: SourceIndexAnswerOptions): Promise<SourceIndexAnswerResult> {
    if (!isSourceIndexReadSurfaceEnabled(this.config)) {
      throw new OperationError(
        'source_index_not_enabled',
        'Source index answers are disabled.',
        'Enable sourceIndex.enabled to turn on the source read surface.',
      );
    }

    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before using routed source answers.',
      );
    }

    const response = await this.transport.requestJson(`${this.config.email.baseUrl}/source/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(options.signal ? { signal: options.signal } : {}),
      body: JSON.stringify({
        question: options.question,
        ...(options.query ? { query: options.query } : {}),
        ...(options.account ? { account: options.account } : {}),
        ...(options.corpusId ? { corpus_id: options.corpusId } : {}),
        ...(options.corpusIds ? { corpus_ids: options.corpusIds } : {}),
        ...(options.approvedScopeKey ? { approved_scope_key: options.approvedScopeKey } : {}),
        ...(options.chatScope ? { chat_scope: options.chatScope } : {}),
        ...(options.conversationId ? { conversation_id: options.conversationId } : {}),
        ...(options.senderId ? { sender_id: options.senderId } : {}),
        ...(options.senderLabel ? { sender_label: options.senderLabel } : {}),
        ...(options.authoredAfter ? { authored_after: options.authoredAfter } : {}),
        ...(options.authoredBefore ? { authored_before: options.authoredBefore } : {}),
        ...(options.selectedItems ? { selected_items: options.selectedItems } : {}),
        ...(options.narrow ? { narrow: options.narrow } : {}),
        ...(options.retrievalMode ? { retrieval_mode: options.retrievalMode } : {}),
        ...(options.analystProvider ? { analyst_provider: options.analystProvider } : {}),
        ...(options.analystModel ? { analyst_model: options.analystModel } : {}),
        ...(options.maxResults !== undefined ? { max_results: options.maxResults } : {}),
        ...(options.includeSecureLocal !== undefined ? { include_secure_local: options.includeSecureLocal } : {}),
        ...(options.includeSecureLocalContent !== undefined ? { include_secure_local_content: options.includeSecureLocalContent } : {}),
        ...(options.includeInternal !== undefined ? { include_internal: options.includeInternal } : {}),
        ...(options.includeInternalContent !== undefined ? { include_internal_content: options.includeInternalContent } : {}),
        ...(options.internalContentMaxBytes !== undefined ? { internal_content_max_bytes: options.internalContentMaxBytes } : {}),
        ...(options.timeoutMs !== undefined ? { timeout_ms: options.timeoutMs } : {}),
        ...(options.caller ? { caller: operationCallerToWire(options.caller) } : {}),
      }),
    }, options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined);

    const data = asRecord(response);
    assertNoRawEmailFields(data);
    assertNoSourceIndexOperationalLeakFields(data);
    const ticket = data._release_ticket;
    delete data._release_ticket;
    const result = parseSourceIndexAnswerResult(data);
    // Remote calls carry their manifest in-process to their own output boundary.
    if (options.caller?.surface === 'remote') return result;
    if (typeof ticket === 'string' && /^[A-Za-z0-9_-]{43}$/.test(ticket)) sourceAnswerTickets.set(result, ticket);
    const released = await this.revalidateSourceAnswer(result);
    // A withheld answer still names its ticket, so the owner's list of what
    // each AI app received can say it was withheld (noteSourceAnswerReceived).
    if (released !== result && released && typeof released === 'object' && typeof ticket === 'string' && sourceAnswerTickets.has(result)) {
      sourceAnswerTickets.set(released, ticket);
    }
    return released as SourceIndexAnswerResult;
  }

  /**
   * Tells the worker a source answer left for an agent on this computer, at
   * the tool result (core/app-release-agent.ts). The worker records it on the
   * owner's list of what each AI app received from what it kept with the
   * answer's release ticket, once. Never throws.
   */
  async noteSourceAnswerReceived(original: unknown, withheld: boolean): Promise<void> {
    const ticket = original && typeof original === 'object' ? sourceAnswerTickets.get(original) : undefined;
    if (!ticket) return;
    try {
      await this.transport.requestJson(`${this.config.email.baseUrl}/source/answer/received`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket, withheld }),
      });
    } catch {
      // Never changes the answer.
    }
  }

  /** Current-tier check for an answer collected from a local in-memory job. */
  async revalidateSourceAnswer(result: unknown): Promise<unknown> {
    if (!result || typeof result !== 'object' || typeof (result as { answer?: unknown }).answer !== 'string') return result;
    // A prior check already removed all source content. Keep its precise reason on collection.
    if (isWithheldSourceAnswer(result)) return result;
    const ticket = sourceAnswerTickets.get(result);
    if (!ticket) return withheldSourceAnswer('Olympus withheld this answer because the engine did not provide a privacy release ticket. Update Olympus, then ask again.');
    try {
      const verdict = asRecord(await this.transport.requestJson(`${this.config.email.baseUrl}/source/answer/release`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }),
      }));
      if (verdict.allowed === true) return result;
      return withheldSourceAnswer(typeof verdict.withheld === 'string' ? verdict.withheld : ANSWER_RELEASE_UNVERIFIED);
    } catch {
      return withheldSourceAnswer('Olympus withheld this answer because the engine could not verify its privacy release ticket. Check that Olympus is running and up to date, then ask again.');
    }
  }

  async sourceIndexStatus(options: SourceIndexStatusOptions = {}): Promise<SourceIndexStatusResult> {
    if (!isSourceIndexReadSurfaceEnabled(this.config)) {
      throw new OperationError(
        'source_index_not_enabled',
        'Source index status is disabled.',
        'Enable sourceIndex.enabled to turn on the source read surface.',
      );
    }

    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before using source-index status.',
      );
    }

    const response = await this.transport.requestJson(`${this.config.email.baseUrl}/source/index/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(options.account ? { account: options.account } : {}),
        ...(options.corpusId ? { corpus_id: options.corpusId } : {}),
        ...(options.approvedScopeKey ? { approved_scope_key: options.approvedScopeKey } : {}),
        ...(options.chatScope ? { chat_scope: options.chatScope } : {}),
        ...(options.conversationId ? { conversation_id: options.conversationId } : {}),
        ...(options.includeSenderAggregation !== undefined
          ? { include_sender_aggregation: options.includeSenderAggregation }
          : {}),
        ...(options.maxSenders !== undefined ? { max_senders: options.maxSenders } : {}),
        ...(options.includePathPrefixes ? { include_path_prefixes: options.includePathPrefixes } : {}),
        ...(options.excludePathPrefixes ? { exclude_path_prefixes: options.excludePathPrefixes } : {}),
        ...(options.extractorKind ? { extractor_kind: options.extractorKind } : {}),
        ...(options.extractorVersion ? { extractor_version: options.extractorVersion } : {}),
        ...(options.mimeTypes ? { mime_types: options.mimeTypes } : {}),
        ...(options.mimeTypePrefixes ? { mime_type_prefixes: options.mimeTypePrefixes } : {}),
        ...(options.fileExtensions ? { file_extensions: options.fileExtensions } : {}),
        ...(options.requiredArtifactKind ? { required_artifact_kind: options.requiredArtifactKind } : {}),
        ...(options.requiredArtifactWarning ? { required_artifact_warning: options.requiredArtifactWarning } : {}),
        ...(options.qaVerdicts ? { qa_verdicts: options.qaVerdicts } : {}),
        ...(options.sourceExtractorKinds ? { source_extractor_kinds: options.sourceExtractorKinds } : {}),
        ...(options.sourceJobStatuses ? { source_job_statuses: options.sourceJobStatuses } : {}),
        ...(options.includeReadinessLedger !== undefined ? { include_readiness_ledger: options.includeReadinessLedger } : {}),
        ...(options.includeIngestionLedger !== undefined ? { include_ingestion_ledger: options.includeIngestionLedger } : {}),
        ...(options.includeItems !== undefined ? { include_items: options.includeItems } : {}),
        ...(options.maxItems !== undefined ? { max_items: options.maxItems } : {}),
        ...(options.query ? { query: options.query } : {}),
      }),
    });

    const data = asRecord(response);
    assertNoRawEmailFields(data);
    assertNoSourceIndexOperationalLeakFields(data);
    return parseSourceIndexStatusResult(data);
  }

  /** One bounded pass of the owner-triggered PDF backlog drain. */
  async extractPdfs(options: { requeue?: boolean; maxSeconds?: number } = {}): Promise<Record<string, unknown>> {
    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before extracting PDFs.',
      );
    }
    const response = await this.transport.requestJson(
      `${this.config.email.baseUrl}/source/index/files/extract-pdfs`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(options.requeue ? { requeue: true } : {}),
          ...(options.maxSeconds !== undefined ? { max_seconds: options.maxSeconds } : {}),
        }),
      },
      // The worker starts no job after max_seconds, and one job (a text pass
      // plus OCR) can take up to ten minutes to finish.
      { timeoutMs: ((options.maxSeconds ?? 240) + 600) * 1_000 },
    );
    const data = asRecord(response);
    assertNoRawEmailFields(data);
    return data;
  }

  async xBookmarksContentRecovery(
    options: XBookmarksContentRecoveryOptions = {},
  ): Promise<Record<string, unknown>> {
    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before recovering X bookmark content.',
      );
    }

    const response = await this.transport.requestJson(
      `${this.config.email.baseUrl}/source/index/x-bookmarks/content/recover`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(options.execute !== undefined ? { execute: options.execute } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
        }),
      },
    );
    const data = asRecord(response);
    assertNoRawEmailFields(data);
    return data;
  }

  /**
   * Deep read (1.5 item 8): the owner's private model reads a whole document
   * or conversation in the background, saves the answer in Private answers,
   * and returns the bounded, secret-scanned derivative answer on status once
   * done (never raw source text).
   */
  async sourceDeepRead(options: {
    action: 'start' | 'status' | 'cancel'; question?: string; selectedItem?: SourceAnswerSelectedItemOption;
    whole?: 'item' | 'conversation'; after?: string; before?: string; read?: 'all' | 'relevant_days'; id?: string;
    waitSeconds?: number;
  }): Promise<Record<string, unknown>> {
    if (!isSourceIndexReadSurfaceEnabled(this.config)) throw new OperationError('source_index_not_enabled', 'Source-index read is disabled.');
    if (!this.config.email.enabled) throw new OperationError('email_not_configured', 'Private source worker is disabled.');
    const path = options.action === 'start' ? '' : `/${options.action}`;
    const waitSeconds = options.action === 'status' && typeof options.waitSeconds === 'number' && Number.isFinite(options.waitSeconds)
      ? Math.min(120, Math.max(0, Math.floor(options.waitSeconds)))
      : undefined;
    const body = options.action === 'start'
      ? { question: options.question, set: {
        selected_item: sourceItemReadSelectedItem(options.selectedItem), whole: options.whole ?? 'item',
        ...(options.after ? { after: options.after } : {}), ...(options.before ? { before: options.before } : {}),
        ...(options.read ? { read: options.read } : {}),
      } }
      : {
        ...(options.id ? { id: options.id } : {}),
        ...(waitSeconds !== undefined && waitSeconds > 0 ? { wait_seconds: waitSeconds } : {}),
      };
    const requestTimeoutMs = waitSeconds !== undefined && waitSeconds > 0
      ? Math.max(30_000, (waitSeconds + 15) * 1000)
      : undefined;
    const response = asRecord(await this.transport.requestJson(`${this.config.email.baseUrl}/source/deep-read${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, requestTimeoutMs !== undefined ? { timeoutMs: requestTimeoutMs } : undefined));
    assertNoRawEmailFields(response);
    assertNoSourceIndexOperationalLeakFields(response);
    return response;
  }

  async sourceItemRead(options: { selectedItem: SourceAnswerSelectedItemOption; page?: number; pages?: number }): Promise<SourceItemReadResult> {
    if (!isSourceIndexReadSurfaceEnabled(this.config)) throw new OperationError('source_index_not_enabled', 'Source-index read is disabled.');
    if (!this.config.email.enabled) throw new OperationError('email_not_configured', 'Private source worker is disabled.');
    const selected = sourceItemReadSelectedItem(options.selectedItem);
    const response = await this.transport.requestJson(`${this.config.email.baseUrl}/source/item/read`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_item: selected, page: sourceItemReadPage(options.page, 'page'), pages: sourceItemReadPage(options.pages, 'pages', 3) }),
    });
    assertNoRawEmailFields(response);
    assertNoSourceIndexOperationalLeakFields(response);
    const result = parseSourceItemReadResult(response);
    if (result.couldNotRead.includes('not_personal')) throw new OperationError('not_personal', 'Private item: ask with source_answer');
    if (result.pages.length > 0) recordReleaseManifest({
      inputs: [{ corpusId: selected.corpus_id, provider: selected.provider, accountScope: selected.account_scope,
        providerItemId: selected.provider_item_id,
        ...(selected.provider_conversation_id ? { providerConversationId: selected.provider_conversation_id } : {}),
        privateAtAnswer: false }],
      constraints: { secureDerivativeDefault: 'approval', includeSecureLocalContent: false },
    });
    return result;
  }

  private async requestSourceIndexSearch(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!isSourceIndexReadSurfaceEnabled(this.config)) {
      throw new OperationError(
        'source_index_not_enabled',
        'Source-index search is disabled.',
        'Enable sourceIndex.enabled to turn on the source read surface.',
      );
    }

    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before using source-index search.',
      );
    }

    const data = asRecord(await this.transport.requestJson(`${this.config.email.baseUrl}/source/index/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
    assertNoRawEmailFields(data);
    assertNoSourceIndexOperationalLeakFields(data);
    return data;
  }

  async sourceIndexSearch(
    options: SourceIndexSearchOptions,
    audience: 'calling_model' | 'private_answer' = 'calling_model',
  ): Promise<SourceIndexSearchResult> {
    const corpusId = canonicalSourceCorpusId(options.corpusId);
    const searchCorpora = createSourceCorpusRegistry(this.config.sourceIndex.corpusRegistry).list('search')
      .filter(entry => (options.allTiers !== false && options.trustDomain === undefined) || entry.corpusId === corpusId);
    const data = await this.requestSourceIndexSearch({
      query: options.query,
      corpus_id: corpusId,
      tier_corpus_ids: searchCorpora.map(corpus => corpus.corpusId),
      // Tool results go straight to the calling model, including searches of a named Private store.
      ...(audience === 'private_answer' ? { include_private_names: true } : { personal_names_only: true }),
      ...(options.retrievalMode ? { retrieval_mode: options.retrievalMode } : {}),
      ...(options.account ? { account: options.account } : {}),
      ...(options.folderId ? { folder_id: options.folderId } : {}),
      ...(options.folderName ? { folder_name: options.folderName } : {}),
      ...(options.approvedScopeKey ? { approved_scope_key: options.approvedScopeKey } : {}),
      ...(options.chatScope ? { chat_scope: options.chatScope } : {}),
      ...(options.trustDomain ? { trust_domain: options.trustDomain } : {}),
      ...(options.conversationId ? { conversation_id: options.conversationId } : {}),
      ...(options.senderId ? { sender_id: options.senderId } : {}),
      ...(options.senderLabel ? { sender_label: options.senderLabel } : {}),
      ...(options.authoredAfter ? { authored_after: options.authoredAfter } : {}),
      ...(options.authoredBefore ? { authored_before: options.authoredBefore } : {}),
      ...(options.participantId ? { participant_id: options.participantId } : {}),
      ...(options.after ? { after: options.after } : {}),
      ...(options.before ? { before: options.before } : {}),
      ...(options.includeDeleted !== undefined ? { include_deleted: options.includeDeleted } : {}),
      ...(options.attachmentType ? { attachment_type: options.attachmentType } : {}),
      ...(options.maxResults !== undefined ? { max_results: options.maxResults } : {}),
      ...(options.includeLocators ? { include_locators: true } : {}),
      ...(options.allTiers !== undefined ? { all_tiers: options.allTiers } : {}),
    });
    return parseSourceIndexSearchResult(data, {
      searchCorpora,
      requestedCorpusId: corpusId,
      includeLocators: options.includeLocators === true,
    });
  }

  /** The worker holds every source's hits until all reads finish, then releases their current names together. */
  async sourceIndexSearchMany(options: Pick<SourceIndexSearchOptions,
    'query' | 'retrievalMode' | 'maxResults' | 'includeLocators'>) {
    const searchCorpora = createPublicSourceCorpusRegistry(this.config.sourceIndex.corpusRegistry).list('search');
    if (!searchCorpora.length) throw new OperationError('invalid_params', 'No source is configured for search.');
    const response = await this.requestSourceIndexSearch({
      query: options.query,
      corpus_ids: searchCorpora.map(corpus => corpus.corpusId),
      personal_names_only: true,
      retrieval_mode: options.retrievalMode,
      max_results: options.maxResults,
      ...(options.includeLocators ? { include_locators: true } : {}),
    });
    const slots = response.results;
    if (!Array.isArray(slots) || slots.length !== searchCorpora.length) {
      throw new OperationError('email_error', 'The worker did not return a search result for each requested corpus.');
    }
    const skipped = asRecord(response.audit).skipped_corpora;
    const missing = new Set(searchCorpora.filter((_, i) => slots[i] === null).map(corpus => corpus.corpusId));
    if (!Array.isArray(skipped) || !skipped.every((id): id is string => missing.delete(id))) {
      throw new OperationError('email_error', 'The worker reported invalid skipped corpora.');
    }
    const results = slots.flatMap((value, index) => {
      if (value === null) return [];
      const corpus = searchCorpora[index]!;
      return [parseSourceIndexSearchResult(asRecord(value), {
        searchCorpora: [corpus],
        requestedCorpusId: corpus.corpusId,
        includeLocators: options.includeLocators === true,
      })];
    });
    return { results, skipped, failed: missing.size };
  }

  async sourceWatchCreate(options: SourceWatchCreateOptions): Promise<SourceWatchResult> {
    this.requireSourceWatchSurface();
    const response = await this.transport.requestJson(`${this.config.email.baseUrl}/source/watch/create`, {
      method: 'POST',
      headers: withSourceWatchHeaders(options.route),
      body: JSON.stringify({
        corpus_id: options.corpusId,
        query_text: options.queryText,
        mode: options.mode,
        ...(options.expiresAt ? { expires_at: options.expiresAt } : {}),
        ...(options.maxDeliveryAttempts !== undefined
          ? { max_delivery_attempts: options.maxDeliveryAttempts }
          : {}),
      }),
    });
    return parseSourceWatchResult(response, 'source_watch');
  }

  async sourceWatches(options: SourceWatchesOptions): Promise<SourceWatchesResult> {
    this.requireSourceWatchSurface();
    const response = await this.transport.requestJson(`${this.config.email.baseUrl}/source/watches`, {
      method: 'POST',
      headers: withSourceWatchHeaders(options.route),
      body: JSON.stringify({
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.cursor ? { cursor: options.cursor } : {}),
      }),
    });
    return parseSourceWatchResult(response, 'source_watches');
  }

  async sourceWatchCancel(options: SourceWatchCancelOptions): Promise<SourceWatchResult> {
    this.requireSourceWatchSurface();
    const response = await this.transport.requestJson(`${this.config.email.baseUrl}/source/watch/cancel`, {
      method: 'POST',
      headers: withSourceWatchHeaders(options.route),
      body: JSON.stringify({
        watch_id: options.watchId,
        ...(options.reason ? { reason: options.reason } : {}),
      }),
    });
    return parseSourceWatchResult(response, 'source_watch');
  }

  private requireSourceWatchSurface(): void {
    if (!isSourceIndexReadSurfaceEnabled(this.config)) {
      throw new OperationError(
        'source_index_not_enabled',
        'Source watches are disabled.',
        'Enable sourceIndex.enabled before creating or managing durable watches.',
      );
    }
    if (!this.config.email.enabled) {
      throw new OperationError(
        'email_not_configured',
        'Private source worker is disabled.',
        'Run olympus setup, then olympus worker install, to bring the private source worker up before managing durable watches.',
      );
    }
  }
}

export function createEmailTransport(config: OlympusConfig): EmailTransport {
  if (config.worker.authTokenSecretRefUnresolved) {
    return {
      async requestJson() {
        throw new OperationError('config_error', 'The configured worker credential has not been resolved by the host.');
      },
    };
  }
  return new DirectHttpEmailTransport(workerFetch, workerAuthTokenProvider(config), config.email.requestTimeoutSeconds * 1000);
}

// Ceiling for the private-lane fetch timer inside the OpenClaw Gateway. On
// OpenClaw 2026.9.4 (sparta, 2026-09-17) a lane timer of 900s made every
// Olympus tool call fail at the Gateway MCP bridge with "Async work scope is
// closed"; 600s (the tool watchdog budget callers pass) works. Never arm a
// longer lane timer from inside the Gateway.
export const MAX_EMAIL_REQUEST_TIMEOUT_MS = 600_000;

// The configured lane timeout is the floor. A caller that declares a longer
// wait (the OpenClaw tool watchdog budget, e.g. 600s) raises the lane fetch to
// match, up to MAX_EMAIL_REQUEST_TIMEOUT_MS; a shorter caller value never trims
// the configured lane budget. A configured value of 0 means "no lane timeout"
// and stays that way.
export function effectiveEmailRequestTimeoutMs(configuredMs: number, requestedMs: number | undefined, maxMs = MAX_EMAIL_REQUEST_TIMEOUT_MS): number {
  if (!(configuredMs > 0)) return configuredMs;
  if (requestedMs === undefined || !Number.isFinite(requestedMs) || requestedMs <= configuredMs) return configuredMs;
  const ceiling = Number.isFinite(maxMs) && maxMs > MAX_EMAIL_REQUEST_TIMEOUT_MS ? maxMs : MAX_EMAIL_REQUEST_TIMEOUT_MS;
  return Math.min(Math.floor(requestedMs), Math.max(configuredMs, ceiling));
}

export class DirectHttpEmailTransport implements EmailTransport {
  private fetchImpl: EmailFetch;
  private authToken: string | (() => string | undefined) | undefined;
  private timeoutMs: number;

  // A function token is resolved per request, so a worker.env token minted or
  // changed after this transport was built still authenticates.
  constructor(fetchImpl: EmailFetch = fetch, authToken?: string | (() => string | undefined), timeoutMs = 0) {
    this.fetchImpl = fetchImpl;
    this.authToken = authToken;
    this.timeoutMs = timeoutMs;
  }

  async requestJson(url: string, init: RequestInit, options?: EmailTransportRequestOptions): Promise<unknown> {
    const timeoutMs = effectiveEmailRequestTimeoutMs(this.timeoutMs, options?.timeoutMs, options?.maxTimeoutMs);
    let response: Response;
    try {
      const authToken = typeof this.authToken === 'function' ? this.authToken() : this.authToken;
      response = await fetchWithTimeout(this.fetchImpl, url, withWorkerAuthHeader(init, authToken), timeoutMs);
    } catch (error) {
      if (isAbortError(error)) {
        throw new OperationError(
          'email_unreachable',
          `${workerLaneLabel(url)} timed out at ${url} after ${timeoutMs}ms.`,
          'The private source worker did not answer within the configured request budget; check worker health before retrying.',
        );
      }
      throw new OperationError(
        'email_unreachable',
        `${workerLaneLabel(url)} is unreachable at ${url}.`,
        error instanceof Error ? error.message : 'Check that the Gateway-side private email source worker is running.',
      );
    }

    if (!response.ok) {
      const body = await safeText(response);
      const workerError = isAllowlistedEmailWorkerErrorResponse(response.status, url)
        ? parseAllowlistedEmailWorkerError(body)
        : undefined;
      if (workerError) {
        throw new OperationError(workerError.code, workerError.message);
      }
      throw new OperationError(
        'email_error',
        `${workerLaneLabel(url)} returned HTTP ${response.status}.`,
        body || 'Check the Gateway-side private email source worker logs.',
      );
    }

    return response.json();
  }
}

function parseAllowlistedEmailWorkerError(body: string): {
  code: OperationErrorCode;
  message: string;
} | undefined {
  if (body.length > MAX_EMAIL_WORKER_ERROR_BODY_LENGTH) return undefined;
  try {
    if (!hasUniqueJsonObjectMembers(body)) return undefined;
    const parsed = JSON.parse(body) as unknown;
    const envelope = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
    const error = envelope?.error && typeof envelope.error === 'object' && !Array.isArray(envelope.error)
      ? envelope.error as Record<string, unknown>
      : undefined;
    const code = typeof error?.code === 'string'
      ? PASSTHROUGH_EMAIL_WORKER_ERROR_CODES.get(error.code)
      : undefined;
    const message = boundedEmailWorkerErrorMessage(error?.message);
    return code && message ? { code, message } : undefined;
  } catch {
    return undefined;
  }
}

function boundedEmailWorkerErrorMessage(value: unknown): string | undefined {
  if (
    typeof value !== 'string'
    || value.length > MAX_EMAIL_WORKER_ERROR_MESSAGE_LENGTH
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)
    || value.trim().length === 0
  ) return undefined;
  return value;
}

function isOwnerLimitsRoute(url: string): boolean {
  try {
    return new URL(url).pathname.endsWith('/limits');
  } catch {
    return false;
  }
}

function isSourceIndexSearchRoute(url: string): boolean {
  try {
    return new URL(url).pathname.endsWith('/source/index/search');
  } catch {
    return false;
  }
}

/** File-source routes (PDF drain, file extraction) are not the email lane. */
function workerLaneLabel(url: string): string {
  try {
    if (new URL(url).pathname.includes('/source/index/files/')) return 'Private file-source lane';
  } catch {
    // Fall through to the default label.
  }
  return 'Private email lane';
}

function isAllowlistedEmailWorkerErrorResponse(status: number, url: string): boolean {
  // olympus_limits: a refused Raise, a restarting or busy engine are told in their own words, never as a bare status.
  if ((status === 400 || status === 502 || status === 503) && isOwnerLimitsRoute(url)) return true;
  if (status === 400) return isSourceIndexSearchRoute(url);
  if (status !== 403) return false;
  try {
    const path = new URL(url).pathname;
    return path.endsWith('/source/answer') || path.endsWith('/source/item/read');
  } catch {
    return false;
  }
}

function hasUniqueJsonObjectMembers(input: string): boolean {
  let offset = 0;

  function skipWhitespace(): void {
    while (offset < input.length && /[\u0009\u000a\u000d\u0020]/u.test(input[offset]!)) {
      offset += 1;
    }
  }

  function parseString(): string | undefined {
    if (input[offset] !== '"') return undefined;
    const start = offset;
    offset += 1;
    while (offset < input.length) {
      const character = input[offset];
      if (character === '"') {
        offset += 1;
        try {
          return JSON.parse(input.slice(start, offset)) as string;
        } catch {
          return undefined;
        }
      }
      if (character === '\\') {
        offset += 2;
      } else {
        offset += 1;
      }
    }
    return undefined;
  }

  function parseValue(depth: number): boolean {
    if (depth > 64) return false;
    skipWhitespace();
    if (input[offset] === '{') return parseObject(depth + 1);
    if (input[offset] === '[') return parseArray(depth + 1);
    if (input[offset] === '"') return parseString() !== undefined;
    const primitive = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(input.slice(offset));
    if (!primitive) return false;
    offset += primitive[0].length;
    return true;
  }

  function parseObject(depth: number): boolean {
    offset += 1;
    skipWhitespace();
    const members = new Set<string>();
    if (input[offset] === '}') {
      offset += 1;
      return true;
    }
    while (offset < input.length) {
      skipWhitespace();
      const member = parseString();
      if (member === undefined || members.has(member)) return false;
      members.add(member);
      skipWhitespace();
      if (input[offset] !== ':') return false;
      offset += 1;
      if (!parseValue(depth)) return false;
      skipWhitespace();
      if (input[offset] === '}') {
        offset += 1;
        return true;
      }
      if (input[offset] !== ',') return false;
      offset += 1;
    }
    return false;
  }

  function parseArray(depth: number): boolean {
    offset += 1;
    skipWhitespace();
    if (input[offset] === ']') {
      offset += 1;
      return true;
    }
    while (offset < input.length) {
      if (!parseValue(depth)) return false;
      skipWhitespace();
      if (input[offset] === ']') {
        offset += 1;
        return true;
      }
      if (input[offset] !== ',') return false;
      offset += 1;
    }
    return false;
  }

  try {
    if (!parseValue(0)) return false;
    skipWhitespace();
    return offset === input.length;
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OperationError('email_error', 'Private email lane response was not a JSON object.');
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new OperationError('email_error', `${name} must be a non-empty string.`);
  }
  return value;
}

function requiredNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new OperationError('email_error', `${name} must be a finite number.`);
  }
  return value;
}

function requiredNonNegativeNumber(value: unknown, name: string): number {
  const number = requiredNumber(value, name);
  if (number < 0) {
    throw new OperationError('email_error', `${name} must be non-negative.`);
  }
  return number;
}

function parseSourceIndexAnswerResult(value: Record<string, unknown>): SourceIndexAnswerResult {
  const answer = requiredString(value.answer, 'answer');
  if (!Array.isArray(value.evidence)) {
    throw new OperationError('email_error', 'source answer evidence must be an array.');
  }
  const audit = asRecord(value.audit);
  const policy = asRecord(value.policy);
  if (audit.raw_source_exposed !== false) {
    throw new OperationError('email_error', 'source answer audit must be raw-source-safe.');
  }
  if (
    policy.raw_source_exposed !== false
    || policy.source_packets_exposed !== false
    || typeof policy.secure_local_content_exposed !== 'boolean'
    || policy.castor_safe_bridge !== true
  ) {
    throw new OperationError('email_error', 'source answer policy must describe a calling-assistant-safe bridge.');
  }
  if (!Array.isArray(audit.searched_corpora) || !Array.isArray(audit.skipped_corpora) || !Array.isArray(audit.lane_audits)) {
    throw new OperationError('email_error', 'source answer audit must include corpus and lane arrays.');
  }
  const answerSynthesis = audit.answer_synthesis === undefined
    ? undefined
    : parseSourceAnswerSynthesisAudit(audit.answer_synthesis);
  const selfHeal = audit.self_heal === undefined
    ? undefined
    : parseSourceAnswerSelfHealAudit(audit.self_heal);
  return {
    answer,
    evidence: value.evidence,
    ...(typeof value.deep_read_notice === 'string' ? { deep_read_notice: value.deep_read_notice } : {}),
    ...(typeof value.deep_read_refused === 'string' ? { deep_read_refused: value.deep_read_refused } : {}),
    ...(value.deep_read && typeof value.deep_read === 'object' && typeof (value.deep_read as Record<string, unknown>).id === 'string' && Number.isSafeInteger((value.deep_read as Record<string, unknown>).sectionsTotal)
      ? { deep_read: value.deep_read as { id: string; sectionsTotal: number } } : {}),
    audit: {
      searched_corpora: audit.searched_corpora.filter((corpus): corpus is string => typeof corpus === 'string'),
      skipped_corpora: audit.skipped_corpora,
      lane_audits: audit.lane_audits,
      ...(selfHeal ? { self_heal: selfHeal } : {}),
      ...(answerSynthesis ? { answer_synthesis: answerSynthesis } : {}),
      latency_ms: requiredNumber(audit.latency_ms, 'audit.latency_ms'),
      ...(audit.phase_timings !== undefined ? { phase_timings: parseSourceAnswerPhaseTimings(audit.phase_timings) } : {}),
      raw_source_exposed: false,
    },
    policy: {
      raw_source_exposed: false,
      source_packets_exposed: false,
      internal_content_exposed: policy.internal_content_exposed === true,
      secure_local_content_exposed: policy.secure_local_content_exposed,
      castor_safe_bridge: true,
    },
    ...(value.internal_context !== undefined ? { internal_context: value.internal_context } : {}),
    ...(value.opsec !== undefined ? { opsec: parseSourceAnswerOpsec(value.opsec) } : {}),
    ...(parseSecretLocations(value.secret_locations) ? { secret_locations: parseSecretLocations(value.secret_locations)! } : {}),
    ...(parseFollowUp(value.follow_up) ? { follow_up: parseFollowUp(value.follow_up)! } : {}),
  };
}

/**
 * Secret locations ride beside an answer or a search (design section 2.3):
 * where a Secret lives, never what it says. Anything beyond a source, a
 * locator, a title and finding kinds is refused rather than passed on.
 */
function parseSecretLocations(value: unknown): SourceSecretLocation[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new OperationError('email_error', 'secret_locations must be an array.');
  }
  return value.map((entry) => {
    const record = asRecord(entry);
    const allowed = new Set(['source', 'ref', 'locator', 'title', 'finding_kinds']);
    const extra = Object.keys(record).filter((key) => !allowed.has(key));
    if (extra.length > 0 || typeof record.source !== 'string' || typeof record.ref !== 'string'
      || !Array.isArray(record.finding_kinds)
      || (record.locator !== undefined && typeof record.locator !== 'string')
      || (record.title !== undefined && typeof record.title !== 'string')
      || record.finding_kinds.some((kind) => typeof kind !== 'string')) {
      throw new OperationError('email_error', 'secret_locations entries carry location only.');
    }
    return {
      source: record.source,
      ref: record.ref,
      ...(typeof record.locator === 'string' ? { locator: record.locator } : {}),
      ...(typeof record.title === 'string' ? { title: record.title } : {}),
      finding_kinds: record.finding_kinds as string[],
    };
  });
}

function parseSourceAnswerSelfHealAudit(
  value: unknown,
): NonNullable<SourceIndexAnswerResult['audit']['self_heal']> | undefined {
  const audit = asRecord(value);
  const outcome = audit.outcome;
  if (outcome !== 'healed' && outcome !== 'in_progress' && outcome !== 'failed' && outcome !== 'skipped') {
    return undefined;
  }
  const action = audit.action;
  if (action !== undefined && action !== 'forced_reextract') {
    return undefined;
  }
  const parsed: NonNullable<SourceIndexAnswerResult['audit']['self_heal']> = {
    attempted: audit.attempted === true,
    outcome,
  };
  if (typeof audit.corpus_id === 'string') parsed.corpus_id = audit.corpus_id;
  if (typeof audit.entry_id_hash === 'string') parsed.entry_id_hash = audit.entry_id_hash;
  if (typeof audit.provider_file_id_hash === 'string') parsed.provider_file_id_hash = audit.provider_file_id_hash;
  if (action === 'forced_reextract') parsed.action = action;
  if (typeof audit.retry_after_ms === 'number' && Number.isFinite(audit.retry_after_ms)) {
    parsed.retry_after_ms = Math.max(0, Math.floor(audit.retry_after_ms));
  }
  if (typeof audit.reason === 'string') parsed.reason = audit.reason;
  if (audit.prior_state !== undefined) {
    const prior = asRecord(audit.prior_state);
    parsed.prior_state = {
      ...(typeof prior.extraction_status === 'string' ? { extraction_status: prior.extraction_status } : {}),
      ...(typeof prior.extraction_completeness === 'string' ? { extraction_completeness: prior.extraction_completeness } : {}),
    };
  }
  return parsed;
}

function parseSourceAnswerPhaseTimings(value: unknown): SourceIndexAnswerPhaseTimings {
  const timings = asRecord(value);
  const parsed: SourceIndexAnswerPhaseTimings = {
    lane_setup_ms: requiredNonNegativeNumber(timings.lane_setup_ms, 'audit.phase_timings.lane_setup_ms'),
    bulk_gate_ms: requiredNonNegativeNumber(timings.bulk_gate_ms, 'audit.phase_timings.bulk_gate_ms'),
    total_ms: requiredNonNegativeNumber(timings.total_ms, 'audit.phase_timings.total_ms'),
  };
  if (timings.evidence_pack_ms !== undefined) {
    parsed.evidence_pack_ms = requiredNonNegativeNumber(
      timings.evidence_pack_ms,
      'audit.phase_timings.evidence_pack_ms',
    );
  }
  if (timings.self_heal_ms !== undefined) {
    parsed.self_heal_ms = requiredNonNegativeNumber(timings.self_heal_ms, 'audit.phase_timings.self_heal_ms');
  }
  if (timings.analyst_ms !== undefined) {
    parsed.analyst_ms = requiredNonNegativeNumber(timings.analyst_ms, 'audit.phase_timings.analyst_ms');
  }
  if (timings.release_gate_ms !== undefined) {
    parsed.release_gate_ms = requiredNonNegativeNumber(
      timings.release_gate_ms,
      'audit.phase_timings.release_gate_ms',
    );
  }
  return parsed;
}

function parseSourceAnswerSynthesisAudit(value: unknown): NonNullable<SourceIndexAnswerResult['audit']['answer_synthesis']> {
  const audit = asRecord(value);
  if (audit.raw_source_exposed !== false) {
    throw new OperationError('email_error', 'source answer synthesis audit must be raw-source-safe.');
  }
  const analystBackend =
    audit.analyst_backend === 'local' || audit.analyst_backend === 'venice' || audit.analyst_backend === 'tinfoil' || audit.analyst_backend === 'cloud'
      ? audit.analyst_backend
      : undefined;
  const requestedProvider =
    audit.requested_analyst_provider === 'default'
    || audit.requested_analyst_provider === 'local'
    || audit.requested_analyst_provider === 'venice'
    || audit.requested_analyst_provider === 'tinfoil'
    || audit.requested_analyst_provider === 'cloud'
      ? audit.requested_analyst_provider
      : undefined;
  const analystFallback = audit.analyst_fallback === undefined
    ? undefined
    : parseSourceAnswerAnalystFallback(audit.analyst_fallback);
  return {
    ...(analystBackend ? { analyst_backend: analystBackend } : {}),
    ...(requestedProvider ? { requested_analyst_provider: requestedProvider } : {}),
    ...(typeof audit.requested_analyst_model === 'string' ? { requested_analyst_model: audit.requested_analyst_model } : {}),
    ...(analystFallback ? { analyst_fallback: analystFallback } : {}),
    ...(typeof audit.private_context_used === 'boolean' ? { private_context_used: audit.private_context_used } : {}),
    ...(typeof audit.secure_local_items_consulted === 'number' ? { secure_local_items_consulted: audit.secure_local_items_consulted } : {}),
    ...(typeof audit.internal_items_consulted === 'number' ? { internal_items_consulted: audit.internal_items_consulted } : {}),
    raw_source_exposed: false,
  };
}

function parseSourceAnswerAnalystFallback(
  value: unknown,
): NonNullable<NonNullable<SourceIndexAnswerResult['audit']['answer_synthesis']>['analyst_fallback']> {
  const fallback = asRecord(value);
  const from = fallback.from === 'venice' || fallback.from === 'cloud' ? fallback.from : undefined;
  const reason =
    fallback.reason === 'timeout'
    || fallback.reason === 'escalation'
    || fallback.reason === 'unavailable'
    || isSanitizedAnalystFallbackReason(fallback.reason)
      ? fallback.reason
      : undefined;
  if (!from || fallback.to !== 'local' || !reason) {
    throw new OperationError('email_error', 'source answer analyst fallback audit is invalid.');
  }
  return {
    from,
    to: 'local',
    reason,
    ...(fallback.elapsed_ms !== undefined
      ? { elapsed_ms: requiredNonNegativeNumber(fallback.elapsed_ms, 'audit.answer_synthesis.analyst_fallback.elapsed_ms') }
      : {}),
    ...(fallback.timeout_ms !== undefined
      ? { timeout_ms: requiredNonNegativeNumber(fallback.timeout_ms, 'audit.answer_synthesis.analyst_fallback.timeout_ms') }
      : {}),
  };
}

function isSanitizedAnalystFallbackReason(value: unknown): value is NonNullable<NonNullable<SourceIndexAnswerResult['audit']['answer_synthesis']>['analyst_fallback']>['reason'] {
  return typeof value === 'string' && /^(venice|cloud)_[a-z0-9]+(?:_[a-z0-9]+)*$/.test(value);
}

function parseSourceIndexStatusResult(value: Record<string, unknown>): SourceIndexStatusResult {
  if (value.kind !== 'source_index_status') {
    throw new OperationError('email_error', 'source index status result must have kind=source_index_status.');
  }
  const policy = asRecord(value.policy);
  if (
    policy.read_only !== true
    || policy.raw_source_exposed !== false
    || policy.source_packets_exposed !== false
    || policy.source_text_returned !== false
    || policy.secure_local_item_metadata_exposed !== false
    || policy.castor_visible !== true
  ) {
    throw new OperationError('email_error', 'source index status policy must describe a read-only calling-assistant-visible result.');
  }
  if (typeof value.generated_at !== 'string') {
    throw new OperationError('email_error', 'source index status must include generated_at.');
  }
  if (!Array.isArray(value.corpora)) {
    throw new OperationError('email_error', 'source index status corpora must be an array.');
  }
  return {
    kind: 'source_index_status',
    generated_at: value.generated_at,
    corpora: value.corpora,
    ...(value.ingestion_ledger !== undefined ? { ingestion_ledger: value.ingestion_ledger } : {}),
    ...(value.sender_aggregation !== undefined ? { sender_aggregation: value.sender_aggregation } : {}),
    policy: {
      read_only: true,
      raw_source_exposed: false,
      source_packets_exposed: false,
      source_text_returned: false,
      secure_local_item_metadata_exposed: false,
      castor_visible: true,
    },
  };
}

function parseSourceIndexSearchResult(value: Record<string, unknown>, context: {
  searchCorpora: readonly SourceCorpusConfig[];
  requestedCorpusId: string;
  includeLocators: boolean;
}): SourceIndexSearchResult {
  if (value.kind !== 'source_index_search') {
    throw new OperationError('email_error', 'source index search result must have kind=source_index_search.');
  }
  if (typeof value.corpus_id !== 'string') {
    throw new OperationError('email_error', 'source index search returned an unsupported corpus.');
  }
  const corpusId = value.corpus_id;
  const corpus = context.searchCorpora.find((entry) => entry.corpusId === corpusId);
  if (corpusId !== context.requestedCorpusId) {
    throw new OperationError('email_error', 'source index search returned a different corpus than requested.');
  }
  if (!corpus) {
    throw new OperationError('email_error', 'source index search returned an unsupported corpus.');
  }
  // A search across a source's tiers reports every corpus it read; the policy
  // must then describe the most private of them. Each must be a tier of the
  // same source.
  const auditRecord = asRecord(value.audit);
  const tierCorpora = Array.isArray(auditRecord.searched_corpora)
    ? auditRecord.searched_corpora.map((searchedId) => {
      const entry = typeof searchedId === 'string'
        ? context.searchCorpora.find((candidate) => candidate.corpusId === searchedId)
        : undefined;
      if (!entry || entry.sourceId !== corpus.sourceId) {
        throw new OperationError('email_error', 'source index search reported a corpus outside the requested searchable corpora.');
      }
      return entry;
    })
    : [corpus];
  const expectedTrustDomain = tierCorpora.some((entry) => entry.trustDomain === 'secure_local')
    ? 'secure_local'
    : tierCorpora.some((entry) => entry.trustDomain === 'internal') ? 'internal' : (tierCorpora[0]?.trustDomain ?? corpus.trustDomain);
  if (!Array.isArray(value.hits)) {
    throw new OperationError('email_error', 'source index search hits must be an array.');
  }
  for (const hit of value.hits) {
    const { corpus_id: hitCorpusId, selected_item: selected } = asRecord(hit);
    if (!tierCorpora.some(entry => entry.corpusId === hitCorpusId)
      || (selected !== undefined && asRecord(selected).corpus_id !== hitCorpusId)) {
      throw new OperationError('email_error', 'source index search returned a hit outside its searched corpora.');
    }
  }
  const audit = asRecord(value.audit);
  const policy = asRecord(value.policy);
  const sourceTextReturned = audit.source_text_returned === true || policy.source_text_returned === true;
  const sourceTextAllowed =
    sourceTextReturned === false
    || (
      corpusId === 'internal.x.bookmarks'
      && policy.trust_domain === 'internal'
      && audit.raw_source_exposed === false
      && policy.raw_source_exposed === false
    );
  if (
    audit.raw_source_exposed !== false
    || policy.raw_source_exposed !== false
    || (audit.source_text_returned !== false && audit.source_text_returned !== true)
    || (policy.source_text_returned !== false && policy.source_text_returned !== true)
    || !sourceTextAllowed
    || policy.source_packets_exposed !== false
    || typeof policy.local_only !== 'boolean'
    || (expectedTrustDomain === 'secure_local' && policy.local_only !== true)
    || policy.trust_domain !== expectedTrustDomain
  ) {
    throw new OperationError('email_error', 'source index search policy must describe a local safe result.');
  }
  const retrievalMode = optionalRetrievalMode(audit.retrieval_mode);
  const requestedRetrievalMode = optionalRetrievalMode(audit.requested_retrieval_mode);
  const locatorsExposed = policy.locators_exposed === true;
  const locatorPolicyPresent = Object.prototype.hasOwnProperty.call(policy, 'locators_exposed')
    || Object.prototype.hasOwnProperty.call(policy, 'locator_release');
  const containsLocators = containsLocatorPayload(value.hits);
  const locatorReleaseDeclared = corpus.family === 'file' && corpus.provider === 'dropbox';
  if (
    (context.includeLocators || locatorPolicyPresent || containsLocators)
    && !locatorReleaseDeclared
  ) {
    throw new OperationError('email_error', 'source index locator release is not declared for the selected corpus.');
  }
  if (locatorsExposed && policy.locator_release !== 'explicit_request') {
    throw new OperationError('email_error', 'source index locator policy must require explicit request release.');
  }
  if (locatorsExposed && (!context.includeLocators || audit.locators_requested !== true)) {
    throw new OperationError('email_error', 'source index locator release requires include_locators=true.');
  }
  if (containsLocators && !locatorsExposed) {
    throw new OperationError('email_error', 'source index search returned locator fields without locator release policy.');
  }
  if (!locatorsExposed && locatorPolicyPresent) {
    throw new OperationError('email_error', 'source index locator policy must only be present for an actual release.');
  }
  if (audit.locators_requested === true && !context.includeLocators) {
    throw new OperationError('email_error', 'source index locator request audit does not match the original request.');
  }
  if (context.includeLocators && audit.locators_requested !== true) {
    throw new OperationError('email_error', 'source index locator request audit must report include_locators=true intent.');
  }
  if (
    !context.includeLocators
    && Object.prototype.hasOwnProperty.call(audit, 'locators_requested')
  ) {
    throw new OperationError('email_error', 'source index locator request audit must be absent without locator intent.');
  }
  if (locatorsExposed && validateDropboxLocatorPayloads(value.hits) === 0) {
    throw new OperationError('email_error', 'source index locator policy requires at least one released locator.');
  }
  const secretLocations = parseSecretLocations(value.secret_locations);
  // A count only; anything else is ignored rather than passed on.
  const privacyNote = typeof audit.pending_privacy_items === 'number'
    ? privacyBacklogCoverageNote(audit.pending_privacy_items, 'local')
    : undefined;
  const searchedCorpora = Array.isArray(audit.searched_corpora)
    ? audit.searched_corpora.filter((corpus): corpus is string => typeof corpus === 'string')
    : undefined;
  return {
    kind: 'source_index_search',
    corpus_id: corpusId,
    retrieval_source: 'local_index',
    hits: value.hits,
    ...(secretLocations ? { secret_locations: secretLocations } : {}),
    ...(privacyNote ? { coverage_notes: [privacyNote] } : {}),
    audit: {
      ...(searchedCorpora ? { searched_corpora: searchedCorpora } : {}),
      request_id: requiredString(audit.request_id, 'audit.request_id'),
      retrieval_source: 'local_index',
      queries_attempted: requiredNumber(audit.queries_attempted, 'audit.queries_attempted'),
      ...(retrievalMode !== undefined ? { retrieval_mode: retrievalMode } : {}),
      ...(requestedRetrievalMode !== undefined ? { requested_retrieval_mode: requestedRetrievalMode } : {}),
      ...(typeof audit.keyword_candidates === 'number' ? { keyword_candidates: audit.keyword_candidates } : {}),
      ...(typeof audit.vector_candidates === 'number' ? { vector_candidates: audit.vector_candidates } : {}),
      ...(typeof audit.fused_candidates === 'number' ? { fused_candidates: audit.fused_candidates } : {}),
      ...(typeof audit.semantic_skipped_reason === 'string' ? { semantic_skipped_reason: audit.semantic_skipped_reason } : {}),
      ...(typeof audit.embedding_model_id === 'string' ? { embedding_model_id: audit.embedding_model_id } : {}),
      ...(typeof audit.embedding_epoch === 'string' ? { embedding_epoch: audit.embedding_epoch } : {}),
      ...(typeof audit.vector_backend === 'string' ? { vector_backend: audit.vector_backend } : {}),
      metadata_hits: requiredNumber(audit.metadata_hits, 'audit.metadata_hits'),
      items_returned: requiredNumber(audit.items_returned, 'audit.items_returned'),
      latency_ms: requiredNumber(audit.latency_ms, 'audit.latency_ms'),
      raw_source_exposed: false,
      source_text_returned: sourceTextReturned,
      ...(typeof audit.locators_requested === 'boolean' ? { locators_requested: audit.locators_requested } : {}),
      ...(typeof audit.private_tier_withheld === 'number' && Number.isSafeInteger(audit.private_tier_withheld)
        && audit.private_tier_withheld > 0
        ? { private_tier_withheld: audit.private_tier_withheld }
        : {}),
    },
    policy: {
      raw_source_exposed: false,
      source_text_returned: sourceTextReturned,
      source_packets_exposed: false,
      local_only: policy.local_only,
      trust_domain: expectedTrustDomain,
      ...(locatorsExposed ? { locators_exposed: true, locator_release: 'explicit_request' as const } : {}),
    },
  };
}

function withSourceWatchHeaders(route: SourceWatchAuthenticatedRoute): Headers {
  const headers = sourceWatchAuthenticatedRouteHeaders(route);
  headers.set('Content-Type', 'application/json');
  return headers;
}

function parseSourceWatchResult(value: unknown, kind: 'source_watch'): SourceWatchResult;
function parseSourceWatchResult(value: unknown, kind: 'source_watches'): SourceWatchesResult;
function parseSourceWatchResult(
  value: unknown,
  kind: 'source_watch' | 'source_watches',
): SourceWatchResult | SourceWatchesResult {
  const record = asRecord(value);
  assertNoRawEmailFields(record);
  assertNoSourceIndexOperationalLeakFields(record);
  if (record.kind !== kind) {
    throw new OperationError('email_error', `Source watch result must have kind=${kind}.`);
  }
  const policy = asRecord(record.policy);
  if (
    policy.raw_source_exposed !== false
    || policy.source_text_returned !== false
    || policy.message_bodies_returned !== false
    || policy.evidence_pointers_only !== true
  ) {
    throw new OperationError('email_error', 'Source watch result must be content-free and evidence-pointer-only.');
  }
  const safePolicy: SourceWatchResult['policy'] = {
    raw_source_exposed: false,
    source_text_returned: false,
    message_bodies_returned: false,
    evidence_pointers_only: true,
  };
  if (kind === 'source_watch') {
    return {
      kind,
      watch: asRecord(record.watch),
      policy: safePolicy,
    };
  }
  if (!Array.isArray(record.watches)) {
    throw new OperationError('email_error', 'Source watch list must include watches.');
  }
  return {
    kind,
    watches: record.watches.map(asRecord),
    ...(typeof record.next_cursor === 'string' ? { next_cursor: record.next_cursor } : {}),
    policy: safePolicy,
  };
}

function optionalRetrievalMode(value: unknown): 'keyword' | 'hybrid' | undefined {
  return value === 'keyword' || value === 'hybrid' ? value : undefined;
}

function containsLocatorPayload(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsLocatorPayload);
  return Object.entries(value as Record<string, unknown>).some(([key, child]) => (
    SOURCE_INDEX_LOCATOR_KEYS.has(key) || containsLocatorPayload(child)
  ));
}

function validateDropboxLocatorPayloads(hits: readonly unknown[]): number {
  let count = 0;
  for (const hit of hits) {
    if (!hit || typeof hit !== 'object' || Array.isArray(hit)) {
      throw new OperationError('email_error', 'source index locator release requires object-shaped hits.');
    }
    const record = hit as Record<string, unknown>;
    const { locator, ...withoutLocator } = record;
    if (containsLocatorPayload(withoutLocator)) {
      throw new OperationError('email_error', 'source index locator fields must appear only in hit.locator.');
    }
    if (!Object.prototype.hasOwnProperty.call(record, 'locator')) continue;
    const sourceItem = record.sourceItem;
    if (!sourceItem || typeof sourceItem !== 'object' || Array.isArray(sourceItem)) {
      throw new OperationError('email_error', 'source index locator release requires a source item identity.');
    }
    const sourceIdentity = sourceItem as Record<string, unknown>;
    if (sourceIdentity.family !== 'file' || sourceIdentity.provider !== 'dropbox') {
      throw new OperationError('email_error', 'source index locator release is only valid for Dropbox file hits.');
    }
    validateDropboxLocatorShape(locator);
    count += 1;
  }
  return count;
}

function validateDropboxLocatorShape(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OperationError('email_error', 'source index Dropbox locator must be an object.');
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const allowedKeys = new Set<string>([...DROPBOX_LOCATOR_REQUIRED_KEYS, ...DROPBOX_LOCATOR_OPTIONAL_KEYS]);
  if (keys.some((key) => !allowedKeys.has(key))) {
    throw new OperationError('email_error', 'source index Dropbox locator contains an unsupported field.');
  }
  for (const key of DROPBOX_LOCATOR_REQUIRED_KEYS) {
    if (typeof record[key] !== 'string' || record[key].length === 0) {
      throw new OperationError('email_error', `source index Dropbox locator requires string field ${key}.`);
    }
  }
  for (const key of DROPBOX_LOCATOR_OPTIONAL_KEYS) {
    if (
      Object.prototype.hasOwnProperty.call(record, key)
      && (typeof record[key] !== 'string' || record[key].length === 0)
    ) {
      throw new OperationError('email_error', `source index Dropbox locator field ${key} must be a non-empty string.`);
    }
  }
  const displayPath = record.display_path as string;
  const parentDisplayPath = record.parent_display_path as string;
  if (
    displayPath !== displayPath.trim()
    || !displayPath.startsWith('/')
    || displayPath === '/'
    || parentDisplayPath !== parentDisplayPath.trim()
    || !parentDisplayPath.startsWith('/')
  ) {
    throw new OperationError('email_error', 'source index Dropbox locator paths must be rooted normalized strings.');
  }
  if (
    !isDropboxHomeUrl(record.dropbox_web_url as string)
    || !isDropboxHomeUrl(record.parent_dropbox_web_url as string)
  ) {
    throw new OperationError('email_error', 'source index Dropbox locator web URLs must use the Dropbox home HTTPS origin.');
  }
  for (const key of DROPBOX_LOCATOR_OPTIONAL_KEYS) {
    if (typeof record[key] === 'string' && !isFileUrl(record[key])) {
      throw new OperationError('email_error', `source index Dropbox locator field ${key} must use the file URL scheme.`);
    }
  }
}

function isDropboxHomeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && url.hostname === 'www.dropbox.com'
      && url.username === ''
      && url.password === ''
      && url.port === ''
      && url.search === ''
      && url.hash === ''
      && (url.pathname === '/home' || url.pathname.startsWith('/home/'));
  } catch {
    return false;
  }
}

function isFileUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'file:';
  } catch {
    return false;
  }
}

const SOURCE_INDEX_LOCATOR_KEYS = new Set([
  'locator',
  'display_path',
  'parent_display_path',
  'dropbox_web_url',
  'parent_dropbox_web_url',
  'finder_url',
  'parent_finder_url',
  'locator_uri',
]);

const DROPBOX_LOCATOR_REQUIRED_KEYS = [
  'display_path',
  'parent_display_path',
  'dropbox_web_url',
  'parent_dropbox_web_url',
] as const;

const DROPBOX_LOCATOR_OPTIONAL_KEYS = [
  'finder_url',
  'parent_finder_url',
] as const;

const FORBIDDEN_SOURCE_INDEX_OPERATIONAL_KEYS = new Set([
  'access_token',
  'approved_scope_key',
  'authorization',
  'bounded_text',
  'chat_scope',
  'cursor',
  'folder_path',
  'path_display',
  'path_lower',
  'provider_cursor',
  'session_path',
  'token',
]);

export function assertNoSourceIndexOperationalLeakFields(value: unknown): void {
  assertNoSourceIndexOperationalLeakFieldsAtPath(value, []);
}

function assertNoSourceIndexOperationalLeakFieldsAtPath(value: unknown, path: string[]): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSourceIndexOperationalLeakFieldsAtPath(item, [...path, String(index)]));
    return;
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_SOURCE_INDEX_OPERATIONAL_KEYS.has(key)) {
      const location = [...path, key].join('.');
      throw new OperationError(
        'email_policy_violation',
        `Private source worker response included forbidden operational field "${location}".`,
        'Return safe hashes, counts, provenance labels, and local index identifiers instead of raw paths, scopes, cursors, sessions, or credentials.',
      );
    }
    assertNoSourceIndexOperationalLeakFieldsAtPath(child, [...path, key]);
  }
}

function parseSourceAnswerOpsec(value: unknown): NonNullable<SourceIndexAnswerResult['opsec']> {
  const opsec = asRecord(value);
  if (opsec.raw_source_exposed !== false) {
    throw new OperationError('email_error', 'source answer OPSEC audit must be raw-source-safe.');
  }
  if (!Array.isArray(opsec.structured_evidence)) {
    throw new OperationError('email_error', 'source answer OPSEC audit must include structured evidence.');
  }
  const releaseDecision = asRecord(opsec.release_decision);
  if (typeof releaseDecision.decision !== 'string' || !Array.isArray(releaseDecision.reasons)) {
    throw new OperationError('email_error', 'source answer OPSEC audit must include a release decision.');
  }
  return {
    structured_evidence: opsec.structured_evidence,
    release_decision: releaseDecision,
    raw_source_exposed: false,
  };
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
