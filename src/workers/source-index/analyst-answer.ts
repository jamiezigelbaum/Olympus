import { withModelProgress } from '../../core/model-stream.ts';
import { isReadWideMatch, isReadWidePack, READ_WIDE_MIN_PASSAGE_BYTES } from '../../core/read-wide.ts';
import { builtInAnalystMaxTokensForChars } from '../../core/analyst-built-in.ts';
import { DEFAULT_LOCAL_ANALYST_PROMPT_BYTES, fitLocalAnalystRoutes, localAnalystWindow, localAnalystPromptBudget, type LocalAnalystPromptBudget } from './local-analyst-window.ts';
import { maxTokensForChars } from '../../core/analyst-delphi.ts';
import { DEFAULT_ANALYST_MAX_OUTPUT_CHARS } from '../../core/analyst.ts';
import { randomUUID } from 'node:crypto';
import type { RequestOnDemandRead, OnDemandReadLimit } from '../file-extraction/on-demand-read.ts';
import { onDemandReadingCoverageNote, onDemandCappedCoverageNote, onDemandFailedCoverageNote } from '../../core/names-only-coverage.ts';
import { withPriorityQueryEmbedding } from './embeddings.ts';
// Analyst-backed source answer handler (Lane B of the execution plan).
//
// Durable SourceIndexAnswerHandler that routes `source_answer` through the
// frozen pipeline contracts:
//
//   routeSourceIndexSearch -> buildEvidencePack -> Analyst -> evaluateReleaseGate
//
// This file is SOURCE-AGNOSTIC: it never names a corpus, source, or question
// shape. Per-source wiring (which adapters/providers exist) is injected via the
// `lanes` factory; per-question reasoning lives in the Analyst's one generic
// prompt. The pre-contracts template path in answer.ts has been deleted; this
// handler is the durable source_answer path.
//
// Trust posture (frontier-max, owner 2026-06-12):
// - localOnly is derived from the pack (any secure_local candidate).
// - secure_local claims flow to Castor as BOUNDED DERIVATIVES by default
//   (values/summaries through the analyst answer — never raw packets), with
//   the full opsec audit recorded. S5 secrets remain denied at the gate.
//   Strict mode (secureDerivativeDefault: 'approval', env
//   OLYMPUS_SECURE_DERIVATIVE_DEFAULT=approval) restores the old
//   needs_approval/s4_release behavior for unreleased secure facts.
// - An Analyst escalation proposal never releases source content. If the local
//   analyst merely reports insufficient grounded evidence, Castor receives an
//   honest extraction/coverage gap. Configured source lanes may also attempt
//   one local self-heal pass before analysis, then report repaired/in-progress
//   status in audit without weakening release gates.
// - The Castor-visible result carries the gated answer, citation locators, and
//   audits — never raw chunks, packets, or pack internals.

import type { EvidenceReranker } from '../../core/evidence-reranker.ts';
import { namesOnlyCoverageNote } from '../../core/names-only-coverage.ts';
import { runWithLocalInferenceGuard } from '../answer-activity.ts';
import type { Analyst, AnalystCitation, AnalystOptions, AnalystResult, EvidenceCandidate, EvidencePack } from '../../core/contracts.ts';
import { analystEvidenceFormat, analystPromptBytes, currentAnalystAbortSignal, noEvidenceAnalystResult, runWithAnalystAbortSignal, withPromptBudget, type AnalystEvidenceFormat } from '../../core/analyst.ts';
import { CITED_NOT_STATED_PREFIX, isKeywordPreparationGap, isNonFailureCoverageGap, partialSearchCoverageNotes, promptFitCoverageGap, RERANK_FALLBACK_GAP, STARTUP_SEARCH_GAP } from '../../core/source-index/partial-search.ts';
import { OPENCLAW_DEFAULT_MODEL_LABEL, OPENCLAW_INFER_MAX_PROMPT_BYTES } from '../../core/analyst-openclaw-infer.ts';
import {
  buildEvidencePackDetailed,
  clipChunksToUtf8Bytes,
  utf8ByteLength,
  hasTemporalIntent,
  type ClassificationCoverageNote,
  type EvidencePackBuildDetail,
  type LocalContentProvider,
  type LocalContentProviderMap,
  type SecretLocationNote,
  type SelectedEvidenceItem,
} from '../../core/evidence-pack.ts';
import {
  WITHHELD_ANSWERS,
  plainTrustWords,
  answerForReleaseDecision,
  buildOpsecReleaseAudit,
  createStructuredEvidenceFact,
  evaluateReleaseGate,
  secretLabelsInText,
  type OpsecReleaseAudit,
  type ReleaseDecision,
  type StructuredEvidenceFact,
} from '../../core/opsec.ts';
import { parentLabelReleaseInputs, type ParentLabelResolver } from '../../core/parent-label.ts';
import { answerReleaseWithheldReasonOffThread, recordReleaseManifest, checkReleaseChunks, chunkCoverageNote, releaseCandidateHashes, releasedTextDigest, releasePassageHashes, type ChunkReleaseResult, type ReleaseCheck, type ReleaseConstraints, type ReleaseInput } from '../../core/release-manifest.ts';
import { secretLocationCoverageNote } from '../../core/secret-location-note.ts';
import { buildFollowUp, searchCutShort, weakSearch, type FollowUpCandidate, type SourceAnswerFollowUp } from '../../core/follow-up.ts';
import { sourceLabel, remoteDeepReadFields } from '../../core/remote-result.ts';
import { canonicalSourceCorpusId } from '../../core/source-corpus-registry.ts';
import type { SourceIndexCorpusRegistry } from '../../core/source-index/corpus.ts';
import { withCachedKeywordExpansion, type CachedKeywordExpansion } from '../../core/source-index/keyword-context.ts';
import {
  routeSourceIndexSearch,
  applySourceIndexVisibilityGate,
  type SourceIndexCorpusSearchAdapter,
  type SourceIndexRoutedSearchHit,
  type SourceIndexRouterAdapterMap,
  type SourceIndexSkippedCorpus,
  type SourceIndexVisibilityGate,
} from '../../core/source-index/router.ts';
import { mergeRetrievalDegradations, RESERVED_HEAD_SEATS } from '../../core/source-index/retrieval.ts';
import { triggerDeepRead } from './deep-read-trigger.ts';
import type { DeepReadJobs } from '../engine/runtime/deep-read-jobs.ts';
import {
  assertEvidencePackModelEligible,
  assertModelTrustTierAllowed,
} from '../../core/source-model-policy.ts';
import {
  assertSecureAnalystPoolModelIdAllowed,
  type SovereigntyResolvedProfile,
} from '../../core/sovereignty.ts';
import {
  buildSourceSensitivity,
  isSecureSensitivity,
  type RetrievalDegradation,
  type RetrievalLaneAudit,
  type SourceIndexProvenance,
  type SourceItemIdentity,
  type SourceTrustDomain,
} from '../../core/source-index/types.ts';
import { OperationError } from '../../core/operation-error.ts';
import type {
  AnalystBackend,
  SourceAnswerAnalystProvider,
  SourceIndexAnalystFallback,
  SourceIndexAnswerSelfHealAudit,
  SourceIndexAnswerEvidence,
  SourceIndexAnswerHandler,
  SourceIndexAnswerRequest,
  SourceIndexAnswerResult,
  SourceIndexAnswerCitationSpan,
  SourceIndexAnswerRetrievalDegradation,
} from './answer-types.ts';
import {
  currentSourceAnswerTrace,
  observeSourceAnswerAnalystLeg,
  observeSourceAnswerRetrievalAttempt,
  recordSourceAnswerAnalystFit,
  recordSourceAnswerPackSeats,
  recordSourceAnswerRerank,
  recordSourceAnswerPhaseTimings,
  recordSourceAnswerReleaseDecision,
  recordSourceAnswerResidualAnalystOrphan,
  recordSourceAnswerRoute,
  recordSourceAnswerSkippedAnalystLeg,
  sourceAnswerTraceErrorClass,
} from './answer-latency-trace.ts';
import {
  DEFAULT_SECURE_ANALYST_POOL_LAST_LEG_TIMEOUT_MS,
  SecureAnalystPoolState,
  deriveSecureAnalystPoolLegBudgets,
  type SecureAnalystPoolSelection,
  type SecureAnalystPoolStateOptions,
} from './analyst-pool.ts';

export interface AnalystAnswerLanes {
  limitStops?: readonly import('../../core/limit-stops.ts').LimitStop[];
  registry: SourceIndexCorpusRegistry;
  adapters: SourceIndexRouterAdapterMap;
  contentProviders: LocalContentProviderMap;
  /**
   * Four-tier classification (P1b). Every tier of every source is searched;
   * the gate judges all hits against one tier-ledger snapshot, Secrets are
   * matched by location only and pending counts become coverage notes. None of
   * them enters the pack, so the routing to Argus is unchanged in shape.
   */
  visibilityGate?: SourceIndexVisibilityGate;
  secretLocations?: (query: string, searchedCorpora: readonly string[]) => readonly SecretLocationNote[];
  checkSecretLocations?: (locations: readonly import('../../core/evidence-pack.ts').SavedSecretLocation[]) => boolean;
  classificationCoverage?: (searchedCorpora: readonly string[]) => readonly ClassificationCoverageNote[];
  /**
   * A child item's parent, for the label its citation carries. Names only,
   * judged per candidate at pack time; the parent's names become a release
   * dependency of the answer (core/parent-label.ts).
   */
  parentLabels?: ParentLabelResolver;
  /**
   * Registered corpora this request leaves without an adapter on purpose: the
   * owner's read scope is off for them, or the request's own scope excludes
   * them. Any other registered corpus without an adapter is unavailable
   * retrieval, and probePrivateMatch reads it as not checked.
   */
  excludedCorpusIds?: ReadonlySet<string>;
  /**
   * Per-tier stores (P1b): sibling corpora of the same source across tiers
   * (for example `internal.*` <-> `secure_local.*`).
   * Because privacy is judged per item, narrowing `source_answer` to one tier
   * corpus of a source searches its other eligible tiers too instead of
   * dropping every item judged into the sibling tier.
   */
  tierSiblings?: (corpusId: string) => readonly string[];
  /**
   * Registered corpora with no store mounted on this computer: nothing here
   * could search them, and nothing here holds them (an answer on this
   * computer does not name them as left out).
   */
  unmountedCorpusIds?: ReadonlySet<string>;
}

export interface AnalystSourceIndexAnswerHandlerOptions {
  deepRead?: () => DeepReadJobs | undefined;
  requestOnDemandRead?: RequestOnDemandRead;
  // How long a question waits for the reads it started before it answers.
  onDemandReadWaitMs?: number;
  // Live authorization repeated after a shared model-slot wait, for synthesis and audit.
  inferenceGuard?: (pack: EvidencePack, request: SourceIndexAnswerRequest, corpusIds: readonly string[]) => Promise<void>;
  // The local analyst (Argus on Delphi/local models).
  analyst: Analyst;
  // Fresh tier-ledger snapshot at each dispatch, including in-flight promotions.
  releaseCheck?: ReleaseCheck;
  // Optional frontier analyst (createAnalyst-wrapped cloud model).
  cloudAnalyst?: Analyst;
  // Optional per-request Venice factory. Provider eligibility is governed by
  // docs/CONTRACTS.md#venice-s4-policy-normative.
  veniceAnalyst?: (request: SourceIndexAnswerRequest) => Analyst | undefined;
  // Per-request lane construction: adapters/providers can depend on request
  // account / approved_scope_key, exactly like the previous handler's adapters.
  lanes: (request: SourceIndexAnswerRequest) => AnalystAnswerLanes;
  // Optional multi-query retrieval expansion (core/query-planner.ts), passed
  // through to the EvidencePack builder. Absent = single literal query.
  queryPlanner?: (question: string) => Promise<readonly string[]>;
  // Optional local cross-encoder over the fused candidates (core/evidence-reranker.ts),
  // passed through to the EvidencePack builder. Absent = fused order, unchanged.
  // A function is asked per question, so a reranker installed after the
  // engine started is used without a restart.
  reranker?: EvidenceReranker | (() => EvidenceReranker | undefined);
  defaultMaxResults?: number;
  maxCharsPerCandidate?: number;
  // Total passage UTF-8 bytes across the evidence pack; see DEFAULT_EVIDENCE_BYTE_BUDGET.
  evidenceByteBudget?: number;
  // Total prompt bytes a LOCAL analyst leg receives; see DEFAULT_LOCAL_ANALYST_PROMPT_BYTES.
  localAnalystPromptByteBudget?: number;
  // Per-lane retrieval deadline for the fan-out. Its own quantity, like the two
  // analyst bounds below: it governs how long ONE corpus may take to answer,
  // not how long the whole answer may take. Absent, the router uses its
  // env-configured default (see DEFAULT_SOURCE_ANSWER_LANE_TIMEOUT_MS for why
  // that default is the number it is).
  laneTimeoutMs?: number;
  // 'allow' (default): secure facts release as bounded derivatives without
  // per-question approval (frontier-max posture). 'approval': legacy strict
  // gating (needs_approval/s4_release for unreleased secure facts).
  secureDerivativeDefault?: 'allow' | 'approval';
  // No model bytes for this long stops a leg; active streams keep going.
  // These idle limits are independent of the caller's cancellation signal.
  trustedAnalystTimeoutMs?: number;
  localAnalystTimeoutMs?: number;
  cloudAnalystTimeoutMs?: number;
  selfHeal?: (input: {
    request: SourceIndexAnswerRequest;
    detail: EvidencePackBuildDetail;
    maxBudgetMs: number;
  }) => Promise<SourceAnswerSelfHealResult>;
  selfHealEnabled?: boolean;
  selfHealMaxMs?: number;
  sovereigntyAnalystRoute?: (input: {
    pack: EvidencePack;
    localOnly: boolean;
    requestedProvider: SourceAnswerAnalystProvider;
  }) => SovereigntyAnalystRouteStep[] | SovereigntyAnalystRoutePlan;
  // Whether the active sovereignty policy approves a private analyst route
  // (Argus: a local model or Venice Private, per preset) for secure_local
  // evidence under this request's provider constraint. When it does, a
  // request that does not decide include_secure_local searches secure_local
  // too, and that evidence is answered only through the approved route; the
  // caller still receives only the OPSEC-scanned derived answer and citations.
  // Absent, secure_local stays opt-in (the pre-sovereignty wiring).
  secureLocalAnalystRoute?: (input: {
    requestedProvider: SourceAnswerAnalystProvider;
  }) => SecureLocalAnalystRouteStatus;
  secureAnalystPool?: SecureAnalystPoolStateOptions & {
    sloMs?: number;
    reserveMs?: number;
    lastLegTimeoutMs?: number;
  };
  // A pool state shared with background work on the same private pool (the
  // tier sniffer reads its breakers). Absent, the handler owns a fresh one.
  secureAnalystPoolState?: SecureAnalystPoolState;
}

export type SecureLocalAnalystRouteStatus =
  | { approved: true }
  | { approved: false; reason: string };

// Why a request that did not decide include_secure_local still left
// secure_local out. Each becomes the corpus skip reason and a coverage note.
type SecureLocalDefaultExclusion =
  | 'no_private_analyst_route'
  | 'bulk_secure_local_release_requires_approval'
  | 'private_analyst_unavailable';

export interface SourceAnswerSelfHealResult {
  audit: SourceIndexAnswerSelfHealAudit;
  healed: boolean;
}

// Evidence is sized by a byte budget, not a handful of slots. A broad
// question ("what do I have on X?") routinely matches dozens of emails, a
// message, and a folder of documents; three candidates could show one item per
// source at best and hid the rest. Up to 24 items share a 40,000-byte UTF-8
// passage budget: 24 items get ~1,666 bytes each (their best two or three
// passages), 3 items keep the 3,000 ceiling. Bytes, because the tightest lane
// ceiling is bytes: the OpenClaw infer lane refuses prompts over 100,000 bytes
// (it rides argv). Passages are only part of a prompt: titles, locators,
// labels, and provenance ride on top, and 48 CJK candidates with long titles
// measured 97,239 bytes. So every cloud leg is fitted by TOTAL prompt bytes to
// CLOUD_ANALYST_PROMPT_BYTES before dispatch (trimming candidates instead of
// failing), and a local leg to its own, smaller total
// (DEFAULT_LOCAL_ANALYST_PROMPT_BYTES). Venice Private contexts are far
// larger. A caller's max_results still asks for fewer, up to
// MAX_EVIDENCE_CANDIDATES.
export const DEFAULT_MAX_RESULTS = 24;
const MAX_EVIDENCE_CANDIDATES = 48;
// Pre-fit passage budget across the pack: large enough that 24 candidates each
// hydrate ~4,000 bytes (letting fitPackToPromptBytes fill larger local/cloud
// windows and honor HEAD_SEAT_SHARES = 2 instead of pre-clipping every long
// document to 1,666 bytes), while every leg still fits its exact prompt byte
// ceiling before dispatch.
const DEFAULT_EVIDENCE_BYTE_BUDGET = 96_000;
// Fallback when the local model's served context window is unknown.
export { DEFAULT_LOCAL_ANALYST_PROMPT_BYTES } from './local-analyst-window.ts';
// The OpenClaw infer ceiling less a margin for the CLI's own framing.
const CLOUD_ANALYST_PROMPT_BYTES = OPENCLAW_INFER_MAX_PROMPT_BYTES - 10_000;
// Candidate floor for temporal questions - see maxResults derivation below.
const TEMPORAL_INTENT_MIN_RESULTS = 8;
export const DEFAULT_MAX_CHARS_PER_CANDIDATE = 6_000;
const DEFAULT_TRUSTED_ANALYST_TIMEOUT_MS = 60_000;
// Model bytes refresh these idle limits; active generation has no total clock.
const DEFAULT_LOCAL_ANALYST_TIMEOUT_MS = 60_000;
const DEFAULT_CLOUD_ANALYST_TIMEOUT_MS = 60_000;
const DEFAULT_SELF_HEAL_MAX_MS = 20_000;
const DEFAULT_ON_DEMAND_READ_WAIT_MS = 20_000;
const ON_DEMAND_READ_POLL_MS = 1_000;

/**
 * Reads the top Names-only matches for one question and waits up to `waitMs`
 * for them to finish. Asking again for a read already started only reports
 * its state (the store dedupes it), so the wait spends no allowance.
 */
async function readNamesOnlyMatches(
  detail: EvidencePackBuildDetail,
  read: RequestOnDemandRead,
  waitMs: number,
): Promise<{ started: number; pending: number; failed: number; limit?: OnDemandReadLimit }> {
  const questionId = randomUUID();
  const requests = new Map<string, Parameters<RequestOnDemandRead>[0]>();
  // A held match may be a file the owner just asked to read, still waiting
  // for its judge: asking again only reports that read, so it is waited for
  // too. A settled Private item reports settled, and a bulk-read one is
  // refused: neither is waited for.
  for (const index of [...new Set([...(detail.namesOnlyCandidateIndexes ?? []), ...(detail.contentPrivateCandidateIndexes ?? [])])].sort((a, b) => a - b)) {
    if (index >= 3) continue;
    const candidate = detail.pack.candidates[index];
    if (!candidate) continue;
    const identity = candidate.provenance.sourceItem;
    const key = JSON.stringify([identity.provider, identity.accountScope, identity.providerConversationId, identity.providerItemId]);
    if (requests.has(key)) continue;
    requests.set(key, {
      itemRef: { corpusId: detail.candidateCorpusIds[index] ?? '', providerItemId: identity.providerItemId },
      requester: 'analyst', questionId,
    });
  }
  let failed = 0;
  let limit: OnDemandReadLimit | undefined;
  let pending: Array<Parameters<RequestOnDemandRead>[0]> = [];
  for (const request of requests.values()) {
    const outcome = await read(request).catch(() => { failed++; return undefined; });
    if (!outcome) continue;
    if ((outcome.state === 'queued' || outcome.state === 'reading') && outcome.settled !== true) pending.push(request);
    if (outcome.state === 'capped' && typeof outcome.reason === 'object') limit = outcome.reason;
  }
  const started = pending.length;
  const deadline = Date.now() + waitMs;
  while (pending.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(ON_DEMAND_READ_POLL_MS, Math.max(0, deadline - Date.now()))));
    const next: typeof pending = [];
    for (const request of pending) {
      const outcome = await read(request).catch(() => undefined);
      // A read that failed or was refused has settled too: the answer says
      // what it found without it.
      if (outcome && (outcome.state === 'queued' || outcome.state === 'reading') && outcome.settled !== true) next.push(request);
    }
    pending = next;
  }
  return { started, pending: pending.length, failed, ...(limit ? { limit } : {}) };
}

export function createAnalystSourceIndexAnswerHandler(
  options: AnalystSourceIndexAnswerHandlerOptions,
): SourceIndexAnswerHandler {
  const secureAnalystPoolState = options.secureAnalystPoolState
    ?? new SecureAnalystPoolState(options.secureAnalystPool);
  // `readsDone` is the second pass after this question's reads finished: it
  // answers from what was read and starts no reads of its own.
  const answerOnce = async (
    request: SourceIndexAnswerRequest,
    local: Parameters<SourceIndexAnswerHandler['answer']>[1] | undefined,
    readsDone: boolean,
    searchedDuringStartup = false,
  ): Promise<SourceIndexAnswerResult> => {
      const reranker = typeof options.reranker === 'function' ? options.reranker() : options.reranker;
      const startedAt = Date.now();
      const question = request.question?.trim();
      if (!question) {
        throw new Error('source_answer requires a non-empty question.');
      }

      const includeInternal = request.include_internal !== false;
      const releaseSecureContent = request.include_secure_local_content === true
        || (options.secureDerivativeDefault ?? 'allow') === 'allow';
      // The rules this answer is released under, recorded with its inputs for
      // a caller that collects it later (core/release-manifest.ts).
      const releaseConstraints: ReleaseConstraints = {
        secureDerivativeDefault: options.secureDerivativeDefault ?? 'allow',
        includeSecureLocalContent: request.include_secure_local_content === true,
      };

      const laneSetupStartedAt = Date.now();
      // Hybrid is the shared product default: an adapter with approved current
      // embeddings runs semantic + keyword retrieval; an adapter without them
      // serves keyword and records why. Callers can still pin either mode.
      // This replaces the old question-shape retry, which made recall depend on
      // a regex and paid for a second full fan-out only after keyword failed.
      const retrievalRequest = request.retrieval_mode === undefined
        ? { ...request, retrieval_mode: 'hybrid' as const }
        : request;
      const lanes = options.lanes(retrievalRequest);
      const laneSetupMs = Date.now() - laneSetupStartedAt;
      const requestedAnalystProviderForGate =
        request.analyst_provider ?? (request.analyst_model?.trim() ? 'venice' : 'default');
      const secureLocalChoice = secureLocalInclusion(
        request,
        lanes.registry,
        requestedAnalystProviderForGate,
        options.secureLocalAnalystRoute,
      );
      const includeSecureLocal = secureLocalChoice.include;

      const allowedTrustDomains: SourceTrustDomain[] = ['public_safe'];
      if (includeInternal) allowedTrustDomains.push('internal');
      if (includeSecureLocal) allowedTrustDomains.push('secure_local');
      const requestedCorpusIds = sourceAnswerCorpusIds(request);
      const searchCorpusIds = expandSourceAnswerCorpusIds(
        requestedCorpusIds,
        lanes.registry,
        allowedTrustDomains,
        lanes.tierSiblings,
      );
      const bulkGateStartedAt = Date.now();
      const bulkSecureLocalScope = secureLocalApprovalScopeForBulkRequest(
        request,
        includeSecureLocal,
        lanes.registry,
      );
      const bulkGateMs = Date.now() - bulkGateStartedAt;
      if (bulkSecureLocalScope.requiresApproval) {
        const decision: ReleaseDecision = {
          decision: 'needs_approval',
          reasons: ['bulk_secure_local_release_requires_approval'],
          requiredApproval: 's4_release',
        };
        const totalLatencyMs = Date.now() - startedAt;
        const phaseTimings = {
          lane_setup_ms: laneSetupMs,
          bulk_gate_ms: bulkGateMs,
          total_ms: totalLatencyMs,
        };
        recordSourceAnswerPhaseTimings(phaseTimings);
        recordSourceAnswerReleaseDecision(decision.decision);
        // Nothing was read: the answer is the fixed approval sentence.
        recordReleaseManifest({ inputs: [], constraints: releaseConstraints });
        return {
          answer: answerForReleaseDecision(decision),
          evidence: [],
          audit: {
            searched_corpora: bulkSecureLocalScope.corpusIds,
            skipped_corpora: [],
            lane_audits: [],
            answer_synthesis: {
              private_context_used: true,
              secure_local_items_consulted: 0,
              internal_content_used: false,
              internal_items_consulted: 0,
              internal_content_failures: 0,
              analyst_backend: 'local',
              ...(requestedAnalystProviderForGate !== 'default'
                ? { requested_analyst_provider: requestedAnalystProviderForGate }
                : {}),
              ...(request.analyst_model?.trim()
                ? { requested_analyst_model: request.analyst_model.trim() }
                : {}),
              raw_source_exposed: false,
            },
            latency_ms: totalLatencyMs,
            phase_timings: phaseTimings,
            raw_source_exposed: false,
          },
          policy: {
            raw_source_exposed: false,
            source_packets_exposed: false,
            internal_content_exposed: false,
            secure_local_content_exposed: false,
            castor_safe_bridge: true,
          },
          opsec: buildOpsecReleaseAudit([], decision),
        };
      }
      const maxCharsPerCandidate =
        options.maxCharsPerCandidate ?? DEFAULT_MAX_CHARS_PER_CANDIDATE;
      // Temporal questions ("did I just get...", "what arrived today") need a
      // deeper candidate cut than the relevance default: the newest matching
      // item can sit a few ranks down minutes later, and a 3-candidate pack
      // silently drops it (2026-07-05). The pack keeps relevance order; each
      // seat carries its date for the Analyst.
      // Explicit max_results from the caller is always respected.
      const configuredMaxResults = options.defaultMaxResults ?? DEFAULT_MAX_RESULTS;
      const maxResults = Math.min(
        MAX_EVIDENCE_CANDIDATES,
        request.max_results
          ?? (hasTemporalIntent(`${question} ${request.query ?? ''}`)
            ? Math.max(configuredMaxResults, TEMPORAL_INTENT_MIN_RESULTS)
            : configuredMaxResults),
      );
      const evidenceByteBudget = options.evidenceByteBudget ?? DEFAULT_EVIDENCE_BYTE_BUDGET;
      const evidencePackStartedAt = Date.now();
      const buildDetail = (
        activeLanes: AnalystAnswerLanes,
        attempt: 'keyword' | 'hybrid' | 'selected' | 'self_heal_rebuild',
        build: { excludeSecureSensitivity?: true } = {},
      ) => observeSourceAnswerRetrievalAttempt(attempt, async () => {
        const detail = await buildEvidencePackDetailed({
          question,
          ...build,
          ...(request.query?.trim() ? { searchQuery: request.query.trim() } : {}),
          ...(request.selected_items?.length ? { selectedItems: selectedEvidenceItemsFromRequest(request) } : {}),
          ...(activeLanes.excludedCorpusIds ? { excludedCorpusIds: activeLanes.excludedCorpusIds } : {}),
          requireScopedSelection: Boolean(request.approved_scope_key),
          ...(options.queryPlanner ? { queryPlanner: options.queryPlanner } : {}),
          ...(reranker ? { reranker } : {}),
          maxResults,
          ...(searchCorpusIds ? { corpusIds: searchCorpusIds } : {}),
          searchContext: {
            allowedTrustDomains,
            allowCloudQueries: includeInternal,
            ...(searchCorpusIds ? { allowedCorpusIds: searchCorpusIds } : {}),
          },
          limitStops: activeLanes.limitStops ?? [],
          registry: activeLanes.registry,
          adapters: activeLanes.adapters,
          contentProviders: activeLanes.contentProviders,
          maxCharsPerCandidate,
          evidenceByteBudget,
          ...(options.laneTimeoutMs !== undefined ? { laneTimeoutMs: options.laneTimeoutMs } : {}),
          ...(activeLanes.visibilityGate ? { visibilityGate: activeLanes.visibilityGate } : {}),
          ...(activeLanes.classificationCoverage ? { classificationCoverage: activeLanes.classificationCoverage } : {}),
          ...(activeLanes.parentLabels ? { parentLabels: activeLanes.parentLabels } : {}),
        });
        const { pack } = detail;
        if (pack.coverage.extractionGaps.includes(STARTUP_SEARCH_GAP)) searchedDuringStartup = true;
        else if (searchedDuringStartup) return {
          ...detail,
          pack: { ...pack, coverage: { ...pack.coverage, extractionGaps: [...pack.coverage.extractionGaps, STARTUP_SEARCH_GAP] } },
        };
        return detail;
      });
      const initialAttempt = request.selected_items?.length
        ? 'selected'
        : retrievalRequest.retrieval_mode ?? 'hybrid';
      let detail = await buildDetail(lanes, initialAttempt);
      let evidencePackMs = Date.now() - evidencePackStartedAt;
      let selfHealAudit: SourceIndexAnswerSelfHealAudit | undefined;
      let selfHealMs: number | undefined;
      if ((options.selfHealEnabled ?? true) && options.selfHeal) {
        const selfHealStartedAt = Date.now();
        const selfHeal = await options.selfHeal({
          request,
          detail,
          maxBudgetMs: options.selfHealMaxMs ?? DEFAULT_SELF_HEAL_MAX_MS,
        });
        selfHealMs = Date.now() - selfHealStartedAt;
        selfHealAudit = selfHeal.audit;
        if (selfHeal.healed) {
          const rebuildStartedAt = Date.now();
          const preRebuild = detail;
          const rebuilt = await buildDetail(lanes, 'self_heal_rebuild');
          // pack and candidate ids come from the rebuild alone, so the analyst,
          // facts, and citations all describe the same evidence. The audit is
          // cumulative: the retry that selected this lane set, and every lane it
          // lost on the way, are still what the caller has to be told about.
          detail = {
            ...rebuilt,
            skippedCorpora: mergeSkippedCorpora(preRebuild, rebuilt),
            degradations: mergeRetrievalDegradations(preRebuild.degradations, rebuilt.degradations),
            laneAudits: [...preRebuild.laneAudits, ...rebuilt.laneAudits],
            secureLaneAudits: [...preRebuild.secureLaneAudits, ...rebuilt.secureLaneAudits],
          };
          evidencePackMs += Date.now() - rebuildStartedAt;
        }
      }
      if (secureLocalChoice.exclusion) {
        detail = withSecureLocalExclusionReason(detail, secureLocalChoice.exclusion);
      }
      // Matches in Names-only folders are read for this question before it is
      // answered: wait a short while for the reads, then answer once from
      // their content. A read still running when the wait ends leads the reply
      // instead of a "not found" for a file nobody has read yet.
      const onDemandNotes: string[] = [];
      const onDemandLimits: OnDemandReadLimit[] = [];
      let stillReading = 0;
      if (selfHealAudit?.outcome === 'in_progress') {
        const corpus = selfHealAudit.corpus_id;
        onDemandNotes.push(`Evidence repair is still in progress${corpus ? ` for ${corpus}` : ''}; this answer uses only the evidence already available.`);
      }
      if (options.requestOnDemandRead && !readsDone) {
        const reads = await readNamesOnlyMatches(detail, options.requestOnDemandRead,
          options.onDemandReadWaitMs ?? DEFAULT_ON_DEMAND_READ_WAIT_MS);
        if (reads.started > 0 && reads.pending === 0) return answerOnce(request, local, true, searchedDuringStartup);
        stillReading = reads.pending;
        if (stillReading > 0) {
          const corpora = [...new Set([...(detail.namesOnlyCandidateIndexes ?? []), ...(detail.contentPrivateCandidateIndexes ?? [])]
            .filter(index => index < 3).map(index => detail.candidateCorpusIds[index]).filter(Boolean))];
          onDemandNotes.push(`Still reading evidence from ${corpora.join(', ')}; this answer uses only the content already available.`);
        }
        if (reads.failed > 0) onDemandNotes.push(onDemandFailedCoverageNote(reads.failed));
        if (reads.limit) {
          onDemandLimits.push(reads.limit);
          onDemandNotes.push(onDemandCappedCoverageNote());
        }
      }
      if (onDemandNotes.length > 0) {
        detail = { ...detail, pack: { ...detail.pack, coverage: { ...detail.pack.coverage,
          extractionGaps: [...detail.pack.coverage.extractionGaps, ...onDemandNotes],
        } } };
      }
      let pack = detail.pack;
      const analyzedInputs: ReleaseInput[] = [];
      const chunkHoldNotes = new Set<string>();
      const visibilityGateChanged = async (analysisDetail: EvidencePackBuildDetail): Promise<boolean> => {
        if (!lanes.visibilityGate) return false;
        // The hydrated corpus is the serving layer. A move hides that
        // copy even when a higher-tier copy is now current elsewhere.
        const hits: SourceIndexRoutedSearchHit[] = analysisDetail.pack.candidates.map((candidate, index) => ({
          corpusId: analysisDetail.candidateCorpusIds[index] ?? '',
          servingLayer: candidate.chunks.length > 0 || (candidate.tables?.length ?? 0) > 0 || (candidate.facts?.length ?? 0) > 0 ? 'content' : 'metadata',
          sourceItem: candidate.provenance.sourceItem,
          provenance: candidate.provenance,
          trustDomain: candidate.trustDomain,
          trustTier: candidate.trustTier,
          rawExposed: false,
        }));
        const kept = new Set(await applySourceIndexVisibilityGate(lanes.visibilityGate, hits));
        return hits.some((hit) => !kept.has(hit));
      };
      // If a newly arrived item finished moving privacy tiers during initial
      // retrieval, rebuild once against the fresh settled snapshot before
      // analysis instead of aborting the answer unnecessarily.
      if (lanes.visibilityGate && await visibilityGateChanged(detail)) {
        detail = await buildDetail(lanes, initialAttempt);
        pack = detail.pack;
      }
      // Leg fitting is keyed by the candidates of the pack actually analyzed,
      // so a rebuilt pack (the private-outage fallback below) is fitted and its
      // matchCounts restated against its own candidates, never the first build's.
      const assertDispatchAllowed = async (analysisDetail: EvidencePackBuildDetail) => {
        if (options.releaseCheck) {
          const reason = await answerReleaseWithheldReasonOffThread([{ inputs: releaseInputs(analysisDetail), constraints: releaseConstraints }], options.releaseCheck);
          if (reason) throw new OperationError('source_index_policy_violation', reason);
        }
        if (await visibilityGateChanged(analysisDetail)) {
          throw new OperationError('source_index_policy_violation',
            'Olympus withheld this answer because an item changed privacy tier before analysis.');
        }
      };
      const legFitting = (analysisDetail: EvidencePackBuildDetail) => {
        const candidateCorpus = new Map(analysisDetail.pack.candidates.map((candidate, index) => [
          candidate,
          analysisDetail.candidateCorpusIds[index] ?? '',
        ] as const));
        const candidateGaps = new Map(analysisDetail.pack.candidates.map((candidate, index) => [
          candidate.provenance,
          analysisDetail.candidateExtractionGapIndexes?.[index] ?? [],
        ] as const));
        recordSourceAnswerRerank(analysisDetail.rerank);
        recordSourceAnswerPackSeats(
          analysisDetail.pack.candidates.map((_, index) => analysisDetail.candidateCorpusIds[index] ?? ''),
          analysisDetail.recencySeats ?? 0,
          analysisDetail.pack.candidates.map((candidate) => candidate.provenance.sourceItem.localItemId),
        );
        const seatOf = new Map(analysisDetail.pack.candidates.map((candidate, index) => [candidate.provenance, index + 1] as const));
        const guarded = (analyst: Analyst, remote = false): Analyst => ({
          analyze: async (dispatchPack, analyzeOptions) => {
            let remoteChunkNote: string | undefined;
            if (remote) {
              const checked = await checkedRemotePack(dispatchPack, candidate => candidateCorpus.get(candidate)
                ?? analysisDetail.candidateCorpusIds[analysisDetail.pack.candidates.findIndex(original => original.provenance === candidate.provenance)] ?? '', options.releaseCheck);
              dispatchPack = checked.pack;
              remoteChunkNote = chunkCoverageNote(checked.report);
            }
            await assertDispatchAllowed(analysisDetail);
            const result = await analyst.analyze(dispatchPack, analyzeOptions);
            // Only a leg that answered can shape the answer: a failed Private
            // route must not hold back the ordinary fallback that replaced it.
            if (remoteChunkNote) chunkHoldNotes.add(remoteChunkNote);
            analyzedInputs.push(...dispatchPack.candidates.map(candidate => candidateReleaseInput(candidate,
              candidateCorpus.get(candidate) ?? analysisDetail.candidateCorpusIds[analysisDetail.pack.candidates.findIndex(original => original.provenance === candidate.provenance)] ?? '')));
            return result;
          },
        });
        return {
          localLeg: (analyst: Analyst): Analyst => fitLocalAnalystRoutes(analyst, leaf => promptBudgetedAnalyst(
            guarded(leaf), options.localAnalystPromptByteBudget ?? DEFAULT_LOCAL_ANALYST_PROMPT_BYTES,
            candidateCorpus, analysisDetail.recencySeats, 'local', seatOf, analystEvidenceFormat(leaf), candidateGaps,
            outputChars => localAnalystPromptBudget(options.localAnalystPromptByteBudget, localAnalystWindow(leaf),
              localAnalystWindow(leaf)?.source === 'manifest' ? builtInAnalystMaxTokensForChars(outputChars) : maxTokensForChars(outputChars)),
          )),
          cloudLeg: (analyst: Analyst): Analyst => promptBudgetedAnalyst(guarded(analyst, true), CLOUD_ANALYST_PROMPT_BYTES, candidateCorpus, analysisDetail.recencySeats, 'cloud', seatOf, analystEvidenceFormat(analyst), candidateGaps),
          trustedLeg: (analyst: Analyst): Analyst => guarded({ analyze: (dispatchPack, analyzeOptions) => {
            // Page asks use the same content-bearing candidates as the computer path.
            // Keep the full detail for the existing fail-closed release checks.
            const skip = new Set([...(analysisDetail.namesOnlyCandidateIndexes ?? []), ...(analysisDetail.contentPrivateCandidateIndexes ?? [])]);
            const omitted = new Set(analysisDetail.pack.candidates.filter((_, index) => skip.has(index)));
            const sentPack = local ? { ...dispatchPack, candidates: dispatchPack.candidates.filter(candidate => !omitted.has(candidate)) } : dispatchPack;
            local?.beforeVeniceDispatch(sentPack, sentPack.candidates.map(candidate => candidateCorpus.get(candidate) ?? ''));
            return analyst.analyze(sentPack, analyzeOptions);
          } }),
        };
      };
      assertEvidencePackModelEligible(pack);
      const policyDeniedEmptyPack = pack.candidates.length === 0
        && (detail.policyDeniedCandidates ?? 0) > 0;

      let localOnly = pack.candidates.some((candidate) => isSecureSensitivity(candidate));
      const requestedAnalystModel = request.analyst_model?.trim();
      const requestedAnalystProvider = request.analyst_provider ?? (requestedAnalystModel ? 'venice' : 'default');
      if (localOnly && requestedAnalystProvider === 'venice' && requestedAnalystModel) {
        assertSecureAnalystPoolModelIdAllowed('requested-venice', requestedAnalystModel);
      }
      const veniceAnalyst = policyDeniedEmptyPack
        ? undefined
        : createOptionalVeniceAnalyst(options, request).analyst;

      // Route by the owner's explicit provider choice when present. The default
      // remains the runtime-configured posture. The release gate below still
      // controls what Castor can see; provider choice controls only who reasons
      // over the internal EvidencePack. Secure packs may run raw on local or
      // venice (encrypted_cloud) analysts only. An explicitly requested
      // ordinary-cloud route is refused rather than silently changed to local.
      const localAnalystTimeoutMs = options.localAnalystTimeoutMs ?? DEFAULT_LOCAL_ANALYST_TIMEOUT_MS;
      const lastLegTimeoutMs = options.secureAnalystPool?.lastLegTimeoutMs
        ?? DEFAULT_SECURE_ANALYST_POOL_LAST_LEG_TIMEOUT_MS;
      // Private legs keep the operator's configured budgets whether secure_local
      // was included by default or explicitly: slow-but-working private answers
      // are the product posture, so no default-path cap cuts them short.
      const analyze = (analysisDetail: EvidencePackBuildDetail, analysisLocalOnly: boolean) => {
        const { localLeg, cloudLeg, trustedLeg } = legFitting(analysisDetail);
        const guard = async () => {
          try {
            await options.inferenceGuard?.(analysisDetail.pack, request, analysisDetail.candidateCorpusIds);
          } catch {
            currentAnalystAbortSignal()?.throwIfAborted();
            // Authorization failures are terminal, including unreadable policy.
            throw new OperationError('source_index_policy_violation', 'Source evidence is no longer allowed.', 'Ask again under the current source policy.');
          }
          // Also repeated after a shared model-slot wait, including audits.
          await assertDispatchAllowed(analysisDetail);
        };
        // Await live authorization and pooled release/tier reads before dispatch.
        // Repeat at every route leg too: an unqueued fallback may start after
        // a model failure, by which time the earlier pack can be disallowed.
        // A single-item selected_items ask (for example a Private voice-note
        // transcript requested via Argus) needs headroom beyond the default
        // 880-char schema cap so the full item is not compressed into a summary.
        const selectedItemAnswerChars = request.selected_items?.length === 1 ? 6_000 : undefined;
        const live = (analyst: Analyst): Analyst => (options.inferenceGuard || selectedItemAnswerChars !== undefined) ? {
          async analyze(legPack, legOptions) {
            if (options.inferenceGuard) await guard();
            return analyst.analyze(
              legPack,
              selectedItemAnswerChars !== undefined && legOptions.maxAnswerChars === undefined
                ? { ...legOptions, maxAnswerChars: selectedItemAnswerChars }
                : legOptions,
            );
          },
        } : analyst;
        const dispatch = () => routeAnalysis({
          pack: analysisDetail.pack,
          localOnly: analysisLocalOnly,
          requestedProvider: requestedAnalystProvider,
          local: live(localLeg(options.analyst)),
          ...(options.cloudAnalyst ? { cloud: live(cloudLeg(options.cloudAnalyst)) } : {}),
          ...(veniceAnalyst ? { venice: live(trustedLeg(veniceAnalyst)) } : {}),
          // Trusted/encrypted-cloud bound only. request.timeout_ms is the OpenClaw
          // tool watchdog budget (the skill passes ~600s) — a DIFFERENT quantity;
          // it must never inflate this bound, or a ~20s Venice attempt silently
          // becomes a 10-minute one. (2026-07-15 answer-latency WO.)
          trustedAnalystTimeoutMs: options.trustedAnalystTimeoutMs ?? DEFAULT_TRUSTED_ANALYST_TIMEOUT_MS,
          localAnalystTimeoutMs,
          cloudAnalystTimeoutMs: options.cloudAnalystTimeoutMs ?? DEFAULT_CLOUD_ANALYST_TIMEOUT_MS,
          // An owner Venice ask uses the already-approved Private pool even
          // when this particular pack matched only Personal items. Agent routing is unchanged.
          ...(options.sovereigntyAnalystRoute
            ? { sovereigntyAnalystRoute: withLegPromptBudgets(local ? input => options.sovereigntyAnalystRoute!({ ...input, localOnly: true }) : options.sovereigntyAnalystRoute, analyst => live(localLeg(analyst)), analyst => live(cloudLeg(analyst)), analyst => live(trustedLeg(analyst))) }
            : {}),
          secureAnalystPoolState,
          ...(options.secureAnalystPool?.sloMs !== undefined
            ? { secureAnalystPoolSloMs: options.secureAnalystPool.sloMs }
            : {}),
          ...(options.secureAnalystPool?.reserveMs !== undefined
            ? { secureAnalystPoolReserveMs: options.secureAnalystPool.reserveMs }
            : {}),
          secureAnalystPoolLastLegTimeoutMs: lastLegTimeoutMs,
        });
        if (!options.inferenceGuard) return dispatch();
        return runWithLocalInferenceGuard(guard, async () => {
          await guard();
          return dispatch();
        });
      };
      const analystStartedAt = Date.now();
      let routedAnalysis: RoutedAnalysis;
      if (policyDeniedEmptyPack) {
        routedAnalysis = { result: noEvidenceAnalystResult(pack), backend: 'local' as const };
      } else {
        // Private material the caller did not ask for must not cost them the
        // answer. When secure_local was included by default and the private
        // route is genuinely unavailable (every breaker open, or every leg
        // failed under its configured budget), the pack is rebuilt WITHOUT
        // secure_local and answered on the ordinary route. The secure evidence
        // itself never reaches that route. An explicit opt-in keeps the hard
        // failure.
        const privateDefaulted = secureLocalChoice.defaulted === true && localOnly;
        try {
          routedAnalysis = await analyze(detail, localOnly);
        } catch (error) {
          if (!privateDefaulted || !isPrivateRouteUnavailable(error)) throw error;
          const secureIndex = allowedTrustDomains.indexOf('secure_local');
          if (secureIndex >= 0) allowedTrustDomains.splice(secureIndex, 1);
          // Secure by tier too: an S4 item in an ordinary corpus is left out
          // of the rebuilt pack, with its title-bearing gap.
          const rebuilt = await buildDetail(lanes, initialAttempt, { excludeSecureSensitivity: true });
          detail = withSecureLocalExclusionReason({
            ...rebuilt,
            skippedCorpora: mergeSkippedCorpora(detail, rebuilt),
            degradations: mergeRetrievalDegradations(detail.degradations, rebuilt.degradations),
            laneAudits: [...detail.laneAudits, ...rebuilt.laneAudits],
            // The original build's secure lanes stay marked, so the ordinary
            // answer does not return their counts.
            secureLaneAudits: [...detail.secureLaneAudits, ...rebuilt.secureLaneAudits],
          }, 'private_analyst_unavailable');
          pack = detail.pack;
          assertEvidencePackModelEligible(pack);
          localOnly = pack.candidates.some((candidate) => isSecureSensitivity(candidate));
          if (localOnly) throw error;
          routedAnalysis = await analyze(detail, false);
        }
      }
      const secureCandidates = pack.candidates.filter((c) => isSecureSensitivity(c));
      const internalCandidates = pack.candidates.filter((c) => c.trustDomain === 'internal');
      const {
        result: analystResult,
        backend: analystBackend,
        fallback: analystFallback,
        synthesizedGap,
      } = routedAnalysis;
      const analystMs = Date.now() - analystStartedAt;

      const deepRead = await triggerDeepRead(detail, analystResult, options.deepRead?.());
      // Locations never enter the model. Look them up once, after the last await,
      // so a scope revoked during synthesis cannot release an earlier locator.
      if (lanes.secretLocations) detail = { ...detail, secretLocations: lanes.secretLocations(request.query?.trim() || question, pack.coverage.searchedCorpora) };
      const releaseGateStartedAt = Date.now();
      const { decision, facts, opsec, answer: releasedAnswer, unanswered: releasedNotes } = releaseAnalystAnswer({
        detail,
        result: analystResult,
        onDemandNotes,
        releaseSecureContent,
        ...(synthesizedGap ? { synthesizedGap } : {}),
      });
      const heldAnswer = [releasedAnswer, ...[...new Set([...chunkHoldNotes, ...onDemandNotes])].filter(note => !releasedAnswer.includes(note))].join('\n\n');
      // Nothing cited yet while files are still being read: the reply is what
      // is being read and when to ask again, never a "not found" for them.
      // A citation of a file's name alone is no answer: only a cited passage is.
      const itemKey = (item: { provider: string; accountScope: string; providerItemId: string }) => JSON.stringify([item.provider, item.accountScope, item.providerItemId]);
      const readContent = new Set(detail.pack.candidates.filter((candidate) => candidate.chunks.length > 0).map((candidate) => itemKey(candidate.provenance.sourceItem)));
      const readingOnly = stillReading > 0 && !analystResult.citations.some((citation) => readContent.has(itemKey(citation.provenance.sourceItem)));
      const fitNote = promptFitNotes.get(analystResult);
      const readingNotes = [...onDemandNotes, ...releasedNotes.filter((note) => note === fitNote || note === RERANK_FALLBACK_GAP)];
      const answer = stillReading === 0
        ? heldAnswer
        : [onDemandReadingCoverageNote(stillReading), ...(readingOnly ? readingNotes : [heldAnswer])].join('\n\n');
      const releaseGateMs = Date.now() - releaseGateStartedAt;
      recordSourceAnswerReleaseDecision(decision.decision);

      const released = decision.decision === 'allow' || decision.decision === 'redact';
      // A withheld answer withholds the unread item's title too; the private
      // job still runs, and its handle and content-free notice can be returned.
      const deepReadNotice = released ? deepRead.notice : deepRead.notice
        ? remoteDeepReadFields({ deep_read: deepRead.job, deep_read_notice: deepRead.notice, deep_read_refused: deepRead.refused }, '').remoteNotice.trim()
        : undefined;

      const totalLatencyMs = Date.now() - startedAt;
      const phaseTimings = {
        lane_setup_ms: laneSetupMs,
        bulk_gate_ms: bulkGateMs,
        evidence_pack_ms: evidencePackMs,
        ...(selfHealMs !== undefined ? { self_heal_ms: selfHealMs } : {}),
        analyst_ms: analystMs,
        release_gate_ms: releaseGateMs,
        total_ms: totalLatencyMs,
      };
      recordSourceAnswerPhaseTimings(phaseTimings);
      // One follow-up per question: a narrowed ask never asks again.
      const followUp = released && stillReading === 0 && !policyDeniedEmptyPack && !requestNarrowed(request)
        ? weakSearchFollowUp(detail, analystResult.citations.length)
        : undefined;
      // Every item the analysed pack held, cited or not.
      recordReleaseManifest({ inputs: [
        ...analyzedInputs,
        ...unreadableMatchedReleaseInputs(detail, releaseSecureContent),
        ...parentLabelReleaseInputs(detail.parentLabelDependencies ?? []),
        ...(followUp?.names ?? []),
      ], constraints: releaseConstraints });
      return {
        answer: deepReadNotice ? `${answer}\n\n${deepReadNotice}` : answer,
        ...(deepRead.job ? { deep_read: deepRead.job } : {}),
        ...(deepReadNotice ? { deep_read_notice: deepReadNotice } : {}),
        ...(deepRead.refused ? { deep_read_refused: deepRead.refused } : {}),
        evidence: released && !readingOnly
          ? releasedEvidence(analystResult.citations, detail, releaseSecureContent)
          : [],
        ...((detail.secretLocations ?? []).length > 0
          ? {
              // Location only, beside the answer: never content, never a
              // model input (the Analyst saw only the pack).
              secret_locations: (detail.secretLocations ?? []).map((location) => ({
                source: location.source,
                ref: location.ref,
                ...(location.locator ? { locator: location.locator } : {}),
                ...(location.title ? { title: location.title } : {}),
                finding_kinds: [...location.findingKinds],
              })),
            }
          : {}),
        ...(followUp ? { follow_up: followUp.followUp } : {}),
        audit: {
          searched_corpora: [...pack.coverage.searchedCorpora],
          skipped_corpora: detail.skippedCorpora.map((skip) => ({
            corpus_id: skip.corpusId,
            trust_domain: skip.trustDomain,
            reason: skip.reason,
          })),
          // A lane audit's counts from a corpus that contributed anything
          // secure describe secure-inclusive matches: an answer analyzed on an
          // ordinary route (or an exclusion rebuild) leaves those entries out
          // whole; the secure pool keeps every one, and so does a
          // policy-denied empty pack, which no analyst route ever saw (its
          // audits are the content-free policy_filtered rewrite). The detail
          // keeps them all.
          lane_audits: localOnly || policyDeniedEmptyPack
            ? [...detail.laneAudits]
            : withoutSecureLaneAudits(detail.laneAudits, detail.secureLaneAudits),
          ...(detail.degradations.length > 0
            ? { retrieval_degradations: detail.degradations.map(answerRetrievalDegradation) }
            : {}),
          ...((detail.corpusReadabilityGaps ?? []).length > 0
            ? {
                corpus_readability: (detail.corpusReadabilityGaps ?? []).map((gap) => ({
                  corpus_id: gap.corpusId,
                  partial_documents: gap.partialDocuments,
                  unread_documents: gap.unreadDocuments,
                })),
              }
            : {}),
          ...(selfHealAudit ? { self_heal: selfHealAudit } : {}),
          ...((detail.classificationCoverage ?? []).length > 0
            ? {
                classification_coverage: (detail.classificationCoverage ?? []).map((note) => ({
                  corpus_id: note.corpusId,
                  pending_classification_items: note.pendingClassificationItems,
                })),
              }
            : {}),
          answer_synthesis: {
            private_context_used: localOnly,
            secure_local_items_consulted: secureCandidates.length,
            internal_content_used: internalCandidates.some((c) => c.chunks.length > 0),
            internal_items_consulted: internalCandidates.length,
            internal_content_failures: 0,
            analyst_backend: analystBackend,
            ...(analystBackend === 'tinfoil' ? { egress_destination: 'tinfoil_attested' as const } : {}),
            ...(requestedAnalystProvider !== 'default'
              ? { requested_analyst_provider: requestedAnalystProvider }
              : {}),
            ...(requestedAnalystModel ? { requested_analyst_model: requestedAnalystModel } : {}),
            ...(analystFallback ? { analyst_fallback: analystFallback } : {}),
            raw_source_exposed: false,
          },
          latency_ms: totalLatencyMs,
          ...(onDemandLimits.length > 0 ? { on_demand_limits: onDemandLimits } : {}),
          phase_timings: phaseTimings,
          raw_source_exposed: false,
        },
        policy: {
          raw_source_exposed: false,
          source_packets_exposed: false,
          internal_content_exposed:
            released && facts.some((fact) => fact.sensitivity.trustDomain === 'internal'),
          secure_local_content_exposed:
            released
            && facts.some(
              (fact) =>
                isSecureSensitivity(fact.sensitivity)
                && fact.releaseSurface === 'castor_answer',
            ),
          castor_safe_bridge: true,
        },
        opsec,
      };
  };
  return { answer: (request, local) => answerOnce(request, local, false) };
}

// Whether the ask already names a scope: a narrowed ask gets no follow-up.
function requestNarrowed(request: SourceIndexAnswerRequest): boolean {
  return Boolean(request.corpus_id?.trim() || request.corpus_ids?.length || request.conversation_id?.trim()
    || request.sender_id?.trim() || request.sender_label?.trim() || request.authored_after?.trim()
    || request.authored_before?.trim() || request.chat_scope?.trim() || request.approved_scope_key?.trim()
    || request.selected_items?.length);
}

/**
 * The follow-up for a weak search (core/follow-up.ts), from the analysed
 * pack's metadata, and the names it shows as release inputs of the answer.
 * A candidate's names may appear only when they may go wherever its
 * citation goes on every surface: a Public or Personal item that is not
 * secure by tier. A Private item is left out of every option, counts
 * included.
 */
export function weakSearchFollowUp(
  detail: EvidencePackBuildDetail,
  citations: number,
): { followUp: SourceAnswerFollowUp; names: ReleaseInput[] } | undefined {
  const verdict = weakSearch({
    citations,
    ...(detail.strength ? { strength: detail.strength } : {}),
    cutShort: searchCutShort({
      skippedReasons: detail.skippedCorpora.map((skip) => skip.reason),
      degradationReasons: detail.degradations.map((degradation) => degradation.reason),
    }),
  });
  if (!verdict.weak) return undefined;
  const candidates = followUpCandidates(detail);
  const built = buildFollowUp(candidates);
  if (!built) return undefined;
  const names = built.contributors.map((index) => {
    const candidate = detail.pack.candidates[index]!;
    const { chunkHashes: _hashes, ...input } = candidateReleaseInput(candidate, detail.candidateCorpusIds[index] ?? '');
    return { ...input, layer: 'names' as const };
  });
  return { followUp: built.followUp, names };
}

// The pack's candidates as the follow-up may read them: metadata only.
export function followUpCandidates(detail: EvidencePackBuildDetail): FollowUpCandidate[] {
  return detail.pack.candidates.map((candidate, index) => {
    const item = candidate.provenance.sourceItem;
    const cite = candidate.provenance.citation;
    return {
      corpusId: detail.candidateCorpusIds[index] ?? '',
      source: sourceLabel(item.provider, item.family),
      ...(item.providerConversationId ? { conversationId: item.providerConversationId } : {}),
      ...(cite?.conversationLabel ? { conversationLabel: cite.conversationLabel } : {}),
      ...(cite?.authorLabel ? { authorLabel: cite.authorLabel } : {}),
      ...(cite?.authoredAt ? { authoredAt: cite.authoredAt } : {}),
      namesReleasable: !isSecureSensitivity(candidate)
        && (candidate.trustDomain === 'public_safe' || candidate.trustDomain === 'internal')
        && Boolean(detail.candidateCorpusIds[index]),
    };
  });
}

/**
 * The analysed pack's items, each with its account and whether it was Private.
 */
function releaseInputs(detail: EvidencePackBuildDetail): ReleaseInput[] {
  // A candidate that came with its names and no text put only those names in
  // front of the model, so its release is judged by the names tier, whatever
  // the reason it has no text: the owner's Names-only choice, a Private file
  // whose names stay Personal, or a file never read (deleted at the source,
  // extraction failed) whose unread content is held Private to be safe.
  // Judging it by text the answer never read would withhold every answer that
  // merely matched such a file by name. One that came with any text (a
  // Names-only item's reactions), a table or a fact keeps the content layer.
  const items = detail.pack.candidates.map((candidate, index) => candidateReleaseInput(candidate, detail.candidateCorpusIds[index] ?? ''));
  // A parent label put the parent's names in front of the model: they are as
  // much a part of what the answer read as the items themselves. If they stop
  // being authorized, the whole answer goes, not just the label.
  return [...items, ...parentLabelReleaseInputs(detail.parentLabelDependencies ?? [])];
}

function candidateReleaseInput(candidate: EvidenceCandidate, corpusId: string, options: { holdUnmapped: boolean } = { holdUnmapped: true }): ReleaseInput {
  const item = candidate.provenance.sourceItem;
  const namesOnly = candidate.chunks.length === 0 && !candidate.tables?.length && !candidate.facts?.length;
  return {
    corpusId, provider: item.provider, accountScope: item.accountScope ?? '', providerItemId: item.providerItemId,
    ...(item.providerConversationId ? { providerConversationId: item.providerConversationId } : {}),
    privateAtAnswer: isSecureSensitivity(candidate),
    ...(namesOnly ? { layer: 'names' as const } : { chunkHashes: releaseCandidateHashes(candidate, options) }),
  };
}

// The search and cloud leg use the same passage filtering, before any text leaves.
async function checkedRemotePack(pack: EvidencePack, corpusOf: (candidate: EvidenceCandidate) => string, check?: ReleaseCheck): Promise<{ pack: EvidencePack; report: ChunkReleaseResult }> {
  // Text with no stored chunk is dropped below, so it is not held here.
  const inputs = pack.candidates.map(candidate => candidateReleaseInput(candidate, corpusOf(candidate), { holdUnmapped: false }));
  const report = await checkReleaseChunks(check, inputs);
  const candidates = pack.candidates.flatMap((candidate, index) => {
    if (inputs[index]!.layer === 'names') return [candidate];
    const allowed = new Set(report.allowed[index]);
    const chunks = candidate.chunks.filter(text => {
      const hashes = releasePassageHashes(candidate.provenance, text);
      return hashes.length > 0 && hashes.every(hash => allowed.has(hash));
    });
    // A table/fact with no stored chunk provenance cannot authorize a cloud read.
    return chunks.length > 0 ? [{ ...candidate, chunks, tables: [], facts: [] }] : [];
  });
  const note = chunkCoverageNote(report);
  return { pack: { ...pack, candidates, coverage: { ...pack.coverage,
    extractionGaps: [...pack.coverage.extractionGaps, ...(note ? [note] : [])] } }, report };
}

/**
 * The request's requested-corpus list, resolved through the shared registry so
 * a documented input alias names the same corpus every comparison downstream
 * uses. This is the seam rather than the route parser because the route accepts
 * both corpus_id and a corpus_ids[] array, and rather than the router's
 * comparison because all three consumers of this list compare against registry
 * corpus ids: lane selection, the secure_local targeting check, and the bulk
 * secure_local release gate. Resolving here fixes the retrieval false negative
 * and the two release-gate comparisons at once.
 *
 * Canonicalising before the Set is what makes dedupe survive: naming one corpus
 * twice, once by each of its ids, searches it once rather than twice. That
 * ordering has no observable effect through the router, which visits each
 * registry corpus once however many times it was named, so it is exported and
 * asserted directly - otherwise the requirement would have no test that can
 * fail.
 */
export function sourceAnswerCorpusIds(request: SourceIndexAnswerRequest): string[] | undefined {
  const ids = request.corpus_ids?.length ? [...request.corpus_ids] : [];
  if (request.corpus_id) ids.unshift(request.corpus_id);
  const unique = [...new Set(
    ids.map((id) => id.trim()).filter(Boolean).map((id) => canonicalSourceCorpusId(id)),
  )];
  return unique.length > 0 ? unique : undefined;
}

/**
 * Expand requested corpora across the source's other tier corpora whose trust
 * domain is already allowed for this request. Because privacy is judged per
 * item, a single chat, thread, or folder spans Personal (`internal.*`) and
 * Private (`secure_local.*`): narrowing `source_answer` to one corpus id of a
 * source should still search its eligible sibling tiers, matching
 * `source_index_search`, without ever widening `allowedTrustDomains`.
 */
export function expandSourceAnswerCorpusIds(
  requestedCorpusIds: readonly string[] | undefined,
  registry: SourceIndexCorpusRegistry,
  allowedTrustDomains: readonly SourceTrustDomain[],
  tierSiblings?: (corpusId: string) => readonly string[],
): string[] | undefined {
  if (!requestedCorpusIds?.length) return undefined;
  if (!tierSiblings) return [...requestedCorpusIds];
  const allowed = new Set(allowedTrustDomains);
  const expanded = new Set(requestedCorpusIds);
  for (const corpusId of requestedCorpusIds) {
    for (const sibling of tierSiblings(corpusId)) {
      const canonical = canonicalSourceCorpusId(sibling);
      const definition = registry.get(canonical);
      if (definition && allowed.has(definition.trustDomain)) {
        expanded.add(canonical);
      }
    }
  }
  return [...expanded];
}

// The caller decides first: include_secure_local true or false, or a request
// that targets secure_local material (a secure corpus, scope, selected item,
// or the words). Otherwise secure_local is searched by default exactly when
// the sovereignty policy approves a private analyst route for it, because
// private material is supposed to show up in answers, reasoned over by Argus
// and released only as scanned derivatives. Two defaults still leave it out:
// no approved route (for example the no-sensitive preset, or a standard-cloud
// analyst request, which may never see secure evidence), and a bulk-shaped
// request, where searching secure_local would trip the bulk release approval
// gate for an answer the caller never asked to include private material in.
// An explicit include keeps that gate exactly as before.
function secureLocalInclusion(
  request: SourceIndexAnswerRequest,
  registry: SourceIndexCorpusRegistry,
  requestedProvider: SourceAnswerAnalystProvider,
  routeStatus: AnalystSourceIndexAnswerHandlerOptions['secureLocalAnalystRoute'],
): { include: boolean; defaulted?: true; exclusion?: SecureLocalDefaultExclusion } {
  if (request.include_secure_local !== undefined) return { include: request.include_secure_local };
  if (requestExplicitlyTargetsSecureLocal(request, registry)) return { include: true };
  if (!routeStatus) return { include: false };
  const route: SecureLocalAnalystRouteStatus = requestedProvider === 'cloud'
    ? { approved: false, reason: 'standard_cloud_analyst_requested' }
    : requestedModelGatedForSecureLocal(request)
      ? { approved: false, reason: 'requested_model_gated_for_secure_local' }
      : routeStatus({ requestedProvider });
  if (!route.approved) return { include: false, exclusion: 'no_private_analyst_route' };
  if (isBulkSecureLocalReleaseRequest(request)) {
    return { include: false, exclusion: 'bulk_secure_local_release_requires_approval' };
  }
  return { include: true, defaulted: true };
}

// An explicitly named analyst model the secure pool refuses (e2ee-* ids are
// gated pending local key handling) is no private route for a request that
// did not opt in; an explicit opt-in still gets the hard refusal.
function requestedModelGatedForSecureLocal(request: SourceIndexAnswerRequest): boolean {
  const model = request.analyst_model?.trim();
  if (!model) return false;
  try {
    assertSecureAnalystPoolModelIdAllowed('requested-venice', model);
    return false;
  } catch {
    return true;
  }
}

// Route-level unavailability of the private analyst: every member's breaker
// open (the route is empty) or every dispatched leg failed. A policy refusal
// is not unavailability and never falls back.
function isPrivateRouteUnavailable(error: unknown): boolean {
  if (isAnalystPolicyRefusal(error)) return false;
  return error instanceof Error
    && (error.message.startsWith(EMPTY_ROUTE_MESSAGE) || error.message.startsWith(EXHAUSTED_ROUTE_MESSAGE));
}

// The router reports a default-excluded secure corpus as
// trust_domain_not_allowed, which reads like a scoping decision the caller
// made. Name the real reason, in the audit and in the Analyst's coverage line.
function withSecureLocalExclusionReason(
  detail: EvidencePackBuildDetail,
  exclusion: SecureLocalDefaultExclusion,
): EvidencePackBuildDetail {
  const secureCorpora = new Set(detail.skippedCorpora
    .filter((skip) => skip.trustDomain === 'secure_local' && skip.reason === 'trust_domain_not_allowed')
    .map((skip) => skip.corpusId));
  if (secureCorpora.size === 0) return detail;
  return {
    ...detail,
    skippedCorpora: detail.skippedCorpora.map((skip) => (
      secureCorpora.has(skip.corpusId) && skip.reason === 'trust_domain_not_allowed'
        ? { ...skip, reason: exclusion }
        : skip
    )),
    pack: {
      ...detail.pack,
      coverage: {
        ...detail.pack.coverage,
        skippedCorpora: detail.pack.coverage.skippedCorpora.map((skip) => (
          secureCorpora.has(skip.corpusId) && skip.reason === 'trust_domain_not_allowed'
            ? { ...skip, reason: exclusion }
            : skip
        )),
      },
    },
  };
}

function secureLocalExclusionCoverageNotes(detail: EvidencePackBuildDetail): string[] {
  const corpora = (reason: SecureLocalDefaultExclusion) => [...new Set(detail.skippedCorpora
    .filter((skip) => skip.reason === reason)
    .map((skip) => skip.corpusId))].sort();
  const notes: string[] = [];
  const noRoute = corpora('no_private_analyst_route');
  if (noRoute.length > 0) {
    notes.push(
      `Private sources were not searched (${noRoute.join(', ')}): the active sovereignty policy `
      + 'approves no private analyst for them under this request.',
    );
  }
  const unavailable = corpora('private_analyst_unavailable');
  if (unavailable.length > 0) {
    notes.push(
      `Private sources were left out of this answer (${unavailable.join(', ')}): `
      + 'the private analyst is unavailable right now.',
    );
  }
  const bulk = corpora('bulk_secure_local_release_requires_approval');
  if (bulk.length > 0) {
    notes.push(
      `Private sources were not searched for this bulk request (${bulk.join(', ')}); `
      + 'ask again with include_secure_local set to true to request release approval.',
    );
  }
  return notes;
}

// Local and ordinary-cloud legs see the pack fitted to their prompt byte
// budgets; Venice legs see it whole. Fitting keeps each contributing corpus
// represented (round-robin over corpora in pack order), gives the kept
// candidates equal passage shares, and restates matchCounts.inEvidence for
// what the model actually receives.
function withLegPromptBudgets(
  route: NonNullable<AnalystSourceIndexAnswerHandlerOptions['sovereigntyAnalystRoute']>,
  localLeg: (analyst: Analyst) => Analyst,
  cloudLeg: (analyst: Analyst) => Analyst,
  veniceLeg: (analyst: Analyst) => Analyst,
): NonNullable<AnalystSourceIndexAnswerHandlerOptions['sovereigntyAnalystRoute']> {
  return (input) => {
    const resolved = route(input);
    const fit = (steps: SovereigntyAnalystRouteStep[]) => steps.map((step) => (
      step.backend === 'local'
        ? { ...step, analyst: localLeg(step.analyst) }
        : step.backend === 'cloud'
          ? { ...step, analyst: cloudLeg(step.analyst) }
          : { ...step, analyst: veniceLeg(step.analyst) }
    ));
    return Array.isArray(resolved) ? fit(resolved) : { ...resolved, steps: fit(resolved.steps) };
  };
}

// Under OLYMPUS_FIT_PROPORTIONAL=1 a seat too small for all of a file's picked
// passages trims each one in proportion, so the second and third picks stay
// in the prompt instead of being dropped whole behind the first.
const MIN_PROPORTIONAL_PICK_BYTES = 200;
export function clipChunksInProportion(chunks: readonly string[], maxBytes: number, centre = false): string[] {
  const budget = Math.max(0, Math.floor(maxBytes));
  const sizes = chunks.map(utf8ByteLength);
  let count = chunks.length;
  let total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= budget) return [...chunks];
  // Later picks go first when a share would be too small to say anything.
  while (count > 1 && sizes.slice(0, count).some(size => Math.min(size, Math.floor(budget * size / total)) < Math.min(size, MIN_PROPORTIONAL_PICK_BYTES))) {
    count -= 1;
    total -= sizes[count]!;
  }
  if (total <= budget) return chunks.slice(0, count);
  return chunks.slice(0, count).flatMap((chunk, index) => {
    const share = Math.floor(budget * sizes[index]! / total);
    if (!centre) return clipChunksToUtf8Bytes([chunk], share);
    const kept = clipTextAroundCentre(chunk, share);
    return kept ? [kept] : [];
  });
}
// Under OLYMPUS_FIT_CENTRE=1 a passage that must be cut keeps its middle, not
// its start: the store centres a picked passage on the words that matched.
export function clipTextAroundCentre(text: string, maxBytes: number): string {
  const budget = Math.max(0, Math.floor(maxBytes));
  const points = [...text];
  const sizes = points.map(utf8ByteLength);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  let start = 0;
  let end = points.length;
  // Drop from whichever side is further from the middle, one character at a time.
  while (total > budget && start < end) {
    if (end - points.length / 2 >= points.length / 2 - start) { end -= 1; total -= sizes[end]!; }
    else { total -= sizes[start]!; start += 1; }
  }
  return points.slice(start, end).join('');
}
function fitChunks(chunks: readonly string[], maxBytes: number): string[] {
  const centre = process.env.OLYMPUS_FIT_CENTRE === '1';
  const fitted = process.env.OLYMPUS_FIT_PROPORTIONAL === '1' ? clipChunksInProportion(chunks, maxBytes, centre) : clipChunksToUtf8Bytes(chunks, maxBytes);
  if (!centre || process.env.OLYMPUS_FIT_PROPORTIONAL === '1' || fitted.length === 0) return fitted;
  // Today's order, but the one passage that was cut keeps its middle.
  const last = fitted.length - 1;
  if (fitted[last] === chunks[last]) return fitted;
  return [...fitted.slice(0, last), clipTextAroundCentre(chunks[last]!, utf8ByteLength(fitted[last]!))];
}

function promptBudgetedAnalyst(
  analyst: Analyst,
  promptBytes: number,
  candidateCorpus: ReadonlyMap<EvidenceCandidate, string>,
  recencySeats: number | undefined,
  lane: 'local' | 'cloud',
  seatOf: ReadonlyMap<EvidenceCandidate['provenance'], number>,
  evidenceFormat: AnalystEvidenceFormat,
  candidateGaps: ReadonlyMap<EvidenceCandidate['provenance'], readonly number[]>,
  budgetForOutputChars?: (outputChars: number) => LocalAnalystPromptBudget,
): Analyst {
  return {
    analyze: (pack, analyzeOptions) => {
      const budget = budgetForOutputChars?.(analyzeOptions.maxAnswerChars ?? DEFAULT_ANALYST_MAX_OUTPUT_CHARS);
      const effectiveBytes = budget?.bytes ?? promptBytes;
      const fitted = fitPackToPromptBytes(pack, effectiveBytes, candidateCorpus, analyzeOptions, recencySeats, evidenceFormat, candidateGaps);
      if (currentSourceAnswerTrace()?.evidenceSeats) {
        const overhead = { ...fitted, candidates: fitted.candidates.map(candidate => ({ ...candidate, chunks: [] })) };
        recordSourceAnswerAnalystFit(lane, fitted.candidates.flatMap((candidate) => {
          const seat = seatOf.get(candidate.provenance);
          return seat === undefined ? [] : [seat];
        }), {
          promptBytes: analystPromptBytes(fitted, analyzeOptions, evidenceFormat),
          packCandidates: pack.candidates.length,
          keptCandidates: fitted.candidates.length,
          packGapEntries: pack.coverage.extractionGaps.length,
          packGapBytes: utf8ByteLength(pack.coverage.extractionGaps.join('; ')),
          sentGapBytes: utf8ByteLength(fitted.coverage.extractionGaps.join('; ')),
          overheadBytes: analystPromptBytes(overhead, analyzeOptions, evidenceFormat),
          evidenceFormat,
        }, budget);
      }
      return analyst.analyze(withPromptBudget(fitted, effectiveBytes), analyzeOptions)
        .then((result) => withUnfittedCoverage(result, pack, fitted, lane));
    },
  };
}

// Floor for one candidate's passage share when fitting a pack to a lane.
const MIN_FITTED_BYTES_PER_CANDIDATE = 600;
// Each of the pack's first three seats that brings more than one passage
// reads this many shares. A long document's passages arrive most likely to
// answer first, so the second share is its second passage; at the local
// 13,500 B prompt one share is about one passage (2026-11-12 grown passage
// set: a top seat's answer in its second most similar passage was cut at
// equal shares). A one-passage seat gains nothing from a second share, so
// it keeps one and the pack keeps its seats.
const HEAD_SEAT_SHARES = 2;
// During fitting, keep item-owned notes below half of an ordinary passage share.
// Count both their UTF-8 text and the separators between notes for that item.
const MAX_FITTED_ITEM_GAP_BYTES = 256;
type GapOwners = ReadonlyMap<number, EvidenceCandidate['provenance']>;

/**
 * Fit a pack so the analyst's whole prompt (system rules, every candidate's
 * labels and provenance, passages, coverage) is at most maxPromptBytes of
 * UTF-8. Keeps as many candidates as can each carry a usable passage share,
 * the pack's first three seats and any recency seats first, as seated, and
 * the rest round-robin across corpora, then clips passages (a first-three
 * seat with several passages to HEAD_SEAT_SHARES shares, the rest to one);
 * the measurement is
 * the real prompt, so labels and escaping are counted, not estimated.
 * Compact retains the full fit's seats and spends the saved header bytes on
 * their original passages; changing rendering must not widen the selection.
 */
export function fitPackToPromptBytes(
  pack: EvidencePack,
  maxPromptBytes: number,
  candidateCorpus: ReadonlyMap<EvidenceCandidate, string>,
  analyzeOptions: AnalystOptions,
  recencySeats = 0,
  evidenceFormat: AnalystEvidenceFormat = 'full',
  candidateGaps?: ReadonlyMap<EvidenceCandidate['provenance'], readonly number[]>,
): EvidencePack {
  let gapOwners: Map<number, EvidenceCandidate['provenance']> | undefined;
  if (candidateGaps) {
    gapOwners = new Map();
    for (const [provenance, indexes] of candidateGaps) {
      for (const index of indexes) {
        if (pack.coverage.extractionGaps[index] !== undefined) gapOwners.set(index, provenance);
      }
    }
  }
  return fitPackPassagesToPromptBytes(pack, maxPromptBytes, candidateCorpus, analyzeOptions, recencySeats, evidenceFormat, gapOwners);
}

function fitPackPassagesToPromptBytes(
  pack: EvidencePack,
  maxPromptBytes: number,
  candidateCorpus: ReadonlyMap<EvidenceCandidate, string>,
  analyzeOptions: AnalystOptions,
  recencySeats = 0,
  evidenceFormat: AnalystEvidenceFormat = 'full',
  gapOwners?: GapOwners,
): EvidencePack {
  const wide = isReadWidePack(pack);
  const fullFit = evidenceFormat === 'compact' && !wide
    ? fitPackPassagesToPromptBytes(pack, maxPromptBytes, candidateCorpus, analyzeOptions, recencySeats, 'full', gapOwners)
    : undefined;
  const fullSeats = fullFit && new Set(fullFit.candidates.map(candidate => candidate.provenance));
  const available = fullSeats ? pack.candidates.filter(candidate => fullSeats.has(candidate.provenance)) : pack.candidates;
  const whole = fullFit
    ? restatePack(pack, [...available], candidateCorpus, gapOwners ? fullFit.coverage.extractionGaps : undefined)
    : pack;
  if (analystPromptBytes(whole, analyzeOptions, evidenceFormat) <= maxPromptBytes) return whole;
  // Callers without gap ownership retain the original compact fit behavior.
  if (!gapOwners) pack = whole;
  // The first three seats go first: the router reserves seats 2 and 3 for
  // the strongest keyword and names-only leaders across stores (#1350), and
  // store turn alone would trim them whenever they share seat 1's store.
  // Recency seats (seat 4 on, a recency question's newest chat messages) are
  // read as seated, ahead of store turn: the question asked for what is new,
  // so it outranks another store's first result.
  const headSeats = RESERVED_HEAD_SEATS + recencySeats;
  const order = [
    ...available.slice(0, headSeats),
    ...roundRobinCandidates(available.slice(headSeats), candidateCorpus),
  ];
  let legacyFallback: EvidencePack | undefined;
  const headSet = new Set(pack.candidates.slice(0, RESERVED_HEAD_SEATS).map((candidate) => candidate.provenance));
  const headShares = (candidate: EvidenceCandidate) =>
    (headSet.has(candidate.provenance) && candidate.chunks.length > 1 ? HEAD_SEAT_SHARES : 1);
  // The extra shares never cost a seat: where they would leave a share under
  // the floor, the same seats are tried at equal shares before one is dropped.
  const modes = wide ? [() => 1] : [headShares, () => 1];
  const floor = wide ? READ_WIDE_MIN_PASSAGE_BYTES : MIN_FITTED_BYTES_PER_CANDIDATE;
  for (let keep = order.length; keep >= 1; keep -= 1) {
    const kept = new Set(order.slice(0, keep));
    const base = available.filter((candidate) => kept.has(candidate));
    const extractionGaps = gapOwners ? keptSeatGaps(pack, base, gapOwners) : pack.coverage.extractionGaps;
    const restate = (candidates: EvidenceCandidate[]) => restatePack(pack, candidates, candidateCorpus, extractionGaps);
    if (!fullFit && keep === pack.candidates.length && extractionGaps !== pack.coverage.extractionGaps) {
      const capped = restate([...base]);
      if (analystPromptBytes(capped, analyzeOptions, evidenceFormat) <= maxPromptBytes) return capped;
    }
    const overheadPack = restate(base.map((candidate) => ({ ...candidate, chunks: [] })));
    const overhead = analystPromptBytes(overheadPack, analyzeOptions, evidenceFormat);
    if (overhead > maxPromptBytes || (!gapOwners && overhead === maxPromptBytes)) continue;
    const minimumShare = keep > 1 ? floor : 0;
    for (const [mode, shares] of modes.entries()) {
      if (mode > 0 && base.every((candidate) => headShares(candidate) === 1)) break;
      const totalShares = base.reduce((sum, candidate) => sum + shares(candidate), 0);
      let share = Math.floor((maxPromptBytes - overhead) / totalShares);
      for (let attempt = 0; attempt < 6 && share >= minimumShare; attempt += 1) {
        const fitted = restate(base.map((candidate) => ({ ...candidate, chunks: fitChunks(candidate.chunks, Math.max(0, share * shares(candidate))) })));
        const bytes = analystPromptBytes(fitted, analyzeOptions, evidenceFormat);
        if (bytes <= maxPromptBytes) return fitted;
        if (!gapOwners) legacyFallback = fitted;
        // Escaping made the passages cost more than their raw bytes; shrink by
        // the observed ratio and measure again.
        if (share === minimumShare) break;
        const corrected = Math.floor(share * (maxPromptBytes - overhead) / Math.max(1, bytes - overhead)) - 1;
        share = Math.max(gapOwners ? minimumShare : 0, corrected);
      }
    }
    // Compact spends the difference on passages for the same seats. If
    // escaping defeated the share estimate, try the full fit's passages.
    if (gapOwners && fullFit && keep === order.length &&
        analystPromptBytes(fullFit, analyzeOptions, evidenceFormat) <= maxPromptBytes) return fullFit;
    if (gapOwners && keep === 1) return overheadPack;
  }
  // Unowned-gap callers also use the fitter to compare rendering below the
  // fixed prompt size. Preserve their historical best-effort result.
  if (!gapOwners) return legacyFallback ?? restatePack(pack, order.slice(0, 1).map(candidate => ({ ...candidate, chunks: [] })), candidateCorpus);
  // Nothing fits even one candidate's labels: send the smallest pack rather
  // than none, and let the transport's own ceiling report it.
  const first = order.slice(0, 1).map(candidate => ({ ...candidate, chunks: [] }));
  return restatePack(pack, first, candidateCorpus, keptSeatGaps(pack, first, gapOwners));
}

// The pack's gaps for the seats sent, plus every corpus-level gap. The
// dropped seats' own gaps become one count line, so the model still learns
// how much it was not shown. The user's answer is not limited this way:
// withUnfittedCoverage restores every gap of the unfitted pack.
function keptSeatGaps(
  pack: EvidencePack,
  kept: readonly EvidenceCandidate[],
  gapOwners: GapOwners,
): readonly string[] {
  if (gapOwners.size === 0) return pack.coverage.extractionGaps;
  const sent = new Map(kept.map((candidate, index) => [candidate.provenance, index + 1]));
  const parts = new Map<EvidenceCandidate['provenance'], { count: number; bytes: number }>();
  const unread = new Set<EvidenceCandidate['provenance']>();
  for (const [index, owner] of gapOwners) {
    const gap = pack.coverage.extractionGaps[index]!;
    if (isNonFailureCoverageGap(gap)) continue;
    if (!sent.has(owner)) { unread.add(owner); continue; }
    const part = parts.get(owner) ?? { count: 0, bytes: 0 };
    part.bytes += utf8ByteLength(gap) + (part.count > 0 ? 2 : 0);
    part.count += 1;
    parts.set(owner, part);
  }
  const summarized = new Set<EvidenceCandidate['provenance']>();
  const gaps = pack.coverage.extractionGaps.flatMap((gap, index) => {
    if (isNonFailureCoverageGap(gap)) return [];
    const owner = gapOwners.get(index);
    if (owner === undefined) return [gap];
    const seat = sent.get(owner);
    if (seat === undefined || summarized.has(owner)) return [];
    const part = parts.get(owner)!;
    if (part.bytes <= MAX_FITTED_ITEM_GAP_BYTES) return [gap];
    summarized.add(owner);
    return [`Item [${seat}]: ${part.count} part${part.count === 1 ? '' : 's'} of this item could not be read.`];
  });
  if (unread.size > 0) {
    const dropped = pack.candidates.length - kept.length;
    gaps.push(`${dropped} more matching item${dropped === 1 ? ' was' : 's were'} not sent; ${unread.size} of them could not be read in full.`);
  }
  return unread.size === 0 && summarized.size === 0 && gaps.length === pack.coverage.extractionGaps.length
    ? pack.coverage.extractionGaps
    : gaps;
}

const promptFitNotes = new WeakMap<AnalystResult, string>();

/**
 * The result of a fitted call, reporting the unfitted pack's coverage: every
 * gap of the pack as built, without the fit's prompt-only count line, so a
 * fit never shortens what the user is told was left unread.
 */
export function withUnfittedCoverage(result: AnalystResult, pack: EvidencePack, fitted: EvidencePack, lane: 'local' | 'cloud' = 'local'): AnalystResult {
  let restored = result;
  if (fitted.coverage.extractionGaps !== pack.coverage.extractionGaps) {
    restored = restoreExtractionGaps(result, pack, fitted);
  }
  if (fitted.candidates.length >= pack.candidates.length) return restored;
  // Keep this operational note out of the model's unanswered claims and the
  // release gate. The release step adds it to the displayed coverage notes.
  if (restored === result) restored = { ...result };
  promptFitNotes.set(restored, promptFitCoverageGap(lane, fitted.candidates.length, pack.candidates.length));
  return restored;
}

function restoreExtractionGaps(result: AnalystResult, pack: EvidencePack, fitted: EvidencePack): AnalystResult {
  const built = new Set(pack.coverage.extractionGaps.map((gap) => gap.trim()));
  const promptOnly = new Set(fitted.coverage.extractionGaps.map((gap) => gap.trim()).filter((gap) => !built.has(gap)));
  const unanswered = result.unanswered.filter((line) => !promptOnly.has(line.trim()));
  const present = new Set(unanswered.map((line) => line.trim()));
  for (const gap of pack.coverage.extractionGaps) {
    const trimmed = gap.trim();
    if (trimmed && !isNonFailureCoverageGap(trimmed) && !present.has(trimmed)) {
      present.add(trimmed);
      unanswered.push(trimmed);
    }
  }
  return { ...result, unanswered };
}

function roundRobinCandidates(
  candidates: readonly EvidenceCandidate[],
  candidateCorpus: ReadonlyMap<EvidenceCandidate, string>,
): EvidenceCandidate[] {
  const byCorpus = new Map<string, EvidenceCandidate[]>();
  for (const candidate of candidates) {
    const corpusId = candidateCorpus.get(candidate) ?? '';
    const bucket = byCorpus.get(corpusId);
    if (bucket) bucket.push(candidate);
    else byCorpus.set(corpusId, [candidate]);
  }
  const order: EvidenceCandidate[] = [];
  for (let round = 0; order.length < candidates.length; round += 1) {
    for (const bucket of byCorpus.values()) {
      const candidate = bucket[round];
      if (candidate) order.push(candidate);
    }
  }
  return order;
}

// Candidates keep pack order; a fitted candidate is a copy, so its corpus is
// looked up through the original it was copied from, by position.
function restatePack(
  pack: EvidencePack,
  candidates: EvidenceCandidate[],
  candidateCorpus: ReadonlyMap<EvidenceCandidate, string>,
  extractionGaps = pack.coverage.extractionGaps,
): EvidencePack {
  const originals = pack.candidates.filter((original) => candidates.some((candidate) => (
    candidate.provenance === original.provenance
  )));
  const inEvidence = new Map<string, number>();
  for (const original of originals) {
    if (isReadWidePack(pack) && !isReadWideMatch(candidates.find(candidate => candidate.provenance === original.provenance)!)) continue;
    const corpusId = candidateCorpus.get(original) ?? '';
    inEvidence.set(corpusId, (inEvidence.get(corpusId) ?? 0) + 1);
  }
  return {
    ...pack,
    candidates,
    coverage: {
      ...pack.coverage,
      extractionGaps,
      ...(pack.coverage.matchCounts
        ? {
            matchCounts: pack.coverage.matchCounts.map((count) => ({
              ...count,
              inEvidence: inEvidence.get(count.corpusId) ?? 0,
            })),
          }
        : {}),
    },
  };
}

function requestExplicitlyTargetsSecureLocal(
  request: SourceIndexAnswerRequest,
  registry: SourceIndexCorpusRegistry,
): boolean {
  if (request.include_secure_local_content === true) return true;
  if (request.approved_scope_key?.trim()) return true;
  if (/\bsecure[-_\s]?local\b|\bs4\b/i.test(`${request.question} ${request.query ?? ''}`)) return true;
  const requestedCorpusIds = sourceAnswerCorpusIds(request) ?? [];
  if (requestedCorpusIds.some((corpusId) => corpusIsSecureLocal(corpusId, registry))) return true;
  return (request.selected_items ?? []).some((item) => corpusIsSecureLocal(item.corpus_id, registry));
}

function corpusIsSecureLocal(corpusId: string, registry: SourceIndexCorpusRegistry): boolean {
  const trimmed = corpusId.trim();
  const corpus = registry.get(trimmed);
  return corpus?.trustDomain === 'secure_local' || trimmed.startsWith('secure_local.');
}

function secureLocalApprovalScopeForBulkRequest(
  request: SourceIndexAnswerRequest,
  includeSecureLocal: boolean,
  registry: SourceIndexCorpusRegistry,
): { requiresApproval: boolean; corpusIds: string[] } {
  if (!includeSecureLocal || !isBulkSecureLocalReleaseRequest(request)) {
    return { requiresApproval: false, corpusIds: [] };
  }
  const selectedCorpusIds = new Set((request.selected_items ?? []).map((item) => item.corpus_id));
  const secureCorpusIds = registry.select({ trustDomains: ['secure_local'] }).map((corpus) => corpus.corpusId);
  const requestedCorpusIds = sourceAnswerCorpusIds(request);
  if (requestedCorpusIds) {
    const requestedSecure = requestedCorpusIds.filter((corpusId) => {
      return corpusIsSecureLocal(corpusId, registry);
    });
    return { requiresApproval: requestedSecure.length > 0, corpusIds: requestedSecure };
  }
  if (selectedCorpusIds.size > 0) {
    const selectedSecure = [...selectedCorpusIds].filter((corpusId) => {
      return corpusIsSecureLocal(corpusId, registry);
    });
    return { requiresApproval: selectedSecure.length > 0, corpusIds: selectedSecure };
  }
  if (request.approved_scope_key) {
    return { requiresApproval: true, corpusIds: secureCorpusIds };
  }
  return { requiresApproval: secureCorpusIds.length > 0, corpusIds: secureCorpusIds };
}

function isBulkSecureLocalReleaseRequest(request: SourceIndexAnswerRequest): boolean {
  const text = stripBulkAndRawDisclosureProhibitions(
    [request.question, request.query ?? ''].filter(Boolean).join('\n'),
  ).toLowerCase();
  if (/\b(export|dump|download|bulk|archive)\b/.test(text)) return true;
  if (/\braw\s+(?:text|content|data|sources?|records?|files?|messages?|emails?|transcripts?)\b/.test(text)) return true;
  if (/\b(copy|show|give|list|print|return)\b.{0,50}\b(all|everything|raw)\b/.test(text)) return true;
  if (/\b(all|everything|raw)\b.{0,50}\b(content|text)\b/.test(text)) return true;
  if (
    (
      /\b(entire|full|verbatim)\b.{0,50}\b(records|documents|files|messages|emails|notes|transcripts|entries|items|data|sources)\b/.test(text)
      || /\b(records|documents|files|messages|emails|notes|transcripts|entries|items|data|sources)\b.{0,50}\b(entire|full|verbatim)\b/.test(text)
      || /\b(entire|full|verbatim)\s+(?:[a-z0-9_-]+\s+){0,2}(chats?|threads?|conversations?|corpus|corpora|databases?|folders?|mailboxes?|inboxes?|history|histories|vaults?)\b/.test(text)
      || /\b(all|everything|every)\b.{0,50}\b(entire|full|verbatim)\b/.test(text)
      || /\b(entire|full|verbatim)\b.{0,50}\b(all|everything|every)\b/.test(text)
    )
    && !isBoundedDerivativeQuestion(text)
  ) {
    return true;
  }
  if (
    /\b(all|everything|raw)\b.{0,50}\b(records?|documents?|files|data|source|sources)\b/.test(text)
    && !isBoundedDerivativeQuestion(text)
  ) {
    return true;
  }
  return false;
}

function stripBulkAndRawDisclosureProhibitions(text: string): string {
  return text.replace(
    /\b(?:do not|don't|never|without|must not|should not)\b[^.!?\n]{0,240}\b(?:raw|verbatim|source text|source content|source packets?|raw db|raw databases?|dump|export|download|bulk|archive)\b[^.!?\n]*/gi,
    ' ',
  );
}

function isBoundedDerivativeQuestion(text: string): boolean {
  const asksForSynthesis = /\b(what|which|why|how|answer|summari[sz]e|analy[sz]e|compare|trend|interpret|explain)\b/.test(text)
    || /\bsays?\s+about\b/.test(text);
  const hasTopicConstraint = /\b(?:about|regarding|related to|with respect to|for)\b\s+[^.!?\n]{2,160}/.test(text);
  return asksForSynthesis && hasTopicConstraint;
}

function createOptionalVeniceAnalyst(
  options: AnalystSourceIndexAnswerHandlerOptions,
  request: SourceIndexAnswerRequest,
): { analyst?: Analyst; error?: unknown } {
  try {
    const analyst = options.veniceAnalyst?.(request);
    return analyst ? { analyst } : {};
  } catch (error) {
    return { error };
  }
}

export function selectedEvidenceItemsFromRequest(request: SourceIndexAnswerRequest): SelectedEvidenceItem[] {
  return (request.selected_items ?? []).map((item) => {
    const selected: SelectedEvidenceItem = {
      // selected_items carries its own request-supplied corpus id, and the
      // evidence pack looks it up with registry.get. An unresolved alias there
      // drops the item as 'no_adapter' - the same silent false negative as an
      // unresolved corpus_ids entry, so it resolves through the same registry.
      corpusId: canonicalSourceCorpusId(item.corpus_id),
      sourceItem: {
        family: item.family as SelectedEvidenceItem['sourceItem']['family'],
        provider: item.provider,
        accountScope: item.account_scope,
        providerItemId: item.provider_item_id,
        localItemId: item.local_item_id,
        ...(item.provider_thread_id ? { providerThreadId: item.provider_thread_id } : {}),
        ...(item.provider_conversation_id ? { providerConversationId: item.provider_conversation_id } : {}),
        ...(item.provider_file_id ? { providerFileId: item.provider_file_id } : {}),
        ...(item.source_version ? { sourceVersion: item.source_version } : {}),
      },
      ...(
        item.conversation_label
        || item.author_label
        || item.authored_at
          ? {
              citation: {
                ...(item.conversation_label ? { conversationLabel: item.conversation_label } : {}),
                ...(item.author_label ? { authorLabel: item.author_label } : {}),
                ...(item.authored_at ? { authoredAt: item.authored_at } : {}),
              },
            }
          : {}
      ),
    };
    return selected;
  });
}

function answerRetrievalDegradation(
  degradation: RetrievalDegradation,
): SourceIndexAnswerRetrievalDegradation {
  return {
    lane_name: degradation.laneName,
    lane_type: degradation.laneType,
    reason: degradation.reason,
    ...(degradation.detail ? { detail: degradation.detail } : {}),
    occurrences: degradation.occurrences,
  };
}

function mergeSkippedCorpora(
  ...details: readonly EvidencePackBuildDetail[]
): readonly SourceIndexSkippedCorpus[] {
  const merged = new Map<string, SourceIndexSkippedCorpus>();
  for (const detail of details) {
    for (const skip of detail.skippedCorpora) {
      merged.set(`${skip.corpusId}:${skip.reason}`, skip);
    }
  }
  return [...merged.values()];
}

// Analyst routing with the HARD MEMBRANE and availability fallback.
//
// The membrane (the single most important invariant): the cloud analyst must
// NEVER receive a secure_local candidate's content. Defense in depth:
//   1. canUseCloud requires !localOnly. localOnly is true for ANY secure_local
//      candidate, so this alone keeps secure packs local.
//   2. A redundant runtime assertion re-derives the absence of secure_local
//      from the pack itself. If localOnly were ever miscomputed upstream, this
//      catches it and forces the local lane. This is a real check, not a
//      comment — every cloud route is gated on it.
// Fallback: ordinary provider availability errors may route to local so an
// answer is not lost just because a remote lane is down. Typed policy refusals
// are never fallback events and must propagate unchanged.
interface RouteAnalysisInput {
  pack: EvidencePack;
  localOnly: boolean;
  requestedProvider: SourceAnswerAnalystProvider;
  local: Analyst;
  cloud?: Analyst;
  venice?: Analyst;
  trustedAnalystTimeoutMs: number;
  localAnalystTimeoutMs: number;
  cloudAnalystTimeoutMs: number;
  sovereigntyAnalystRoute?: (input: {
    pack: EvidencePack;
    localOnly: boolean;
    requestedProvider: SourceAnswerAnalystProvider;
  }) => SovereigntyAnalystRouteStep[] | SovereigntyAnalystRoutePlan;
  secureAnalystPoolState: SecureAnalystPoolState;
  secureAnalystPoolSloMs?: number;
  secureAnalystPoolReserveMs?: number;
  secureAnalystPoolLastLegTimeoutMs: number;
}

interface RoutedAnalysis {
  result: AnalystResult;
  backend: AnalystBackend;
  fallback?: SourceIndexAnalystFallback;
  /**
   * Set only when the worker synthesized this result instead of an analyst
   * producing it. The release gate cannot tell the two apart from the text —
   * both read as "I could not answer" — so the discriminator travels with the
   * result and names the real cause in the opsec reason.
   */
  synthesizedGap?: 'secure_local_metadata_only_gap';
}

export interface SovereigntyAnalystRouteStep {
  profile: SovereigntyResolvedProfile;
  backend: AnalystBackend;
  analyst: Analyst;
}

export interface SovereigntyAnalystRoutePlan {
  poolId: string;
  trustDomain: SourceTrustDomain;
  selection: SecureAnalystPoolSelection;
  steps: SovereigntyAnalystRouteStep[];
}

function analystRouteTraceStep(step: SovereigntyAnalystRouteStep): {
  profile_id: string;
  backend: AnalystBackend;
  model_id: string;
} {
  return {
    profile_id: step.profile.id,
    backend: step.backend,
    model_id: step.profile.profile.model ?? OPENCLAW_DEFAULT_MODEL_LABEL,
  };
}

function implicitTraceStep(backend: AnalystBackend): {
  profile_id: string;
  backend: AnalystBackend;
  model_id: string;
} {
  return {
    profile_id: `implicit_${backend}`,
    backend,
    model_id: 'unreported',
  };
}

function implicitAnalystRoute(input: {
  requestedProvider: SourceAnswerAnalystProvider;
  canUseCloud: boolean;
  noSecureLocal: boolean;
  hasVenice: boolean;
}): Array<{ profile_id: string; backend: AnalystBackend; model_id: string }> {
  if (input.requestedProvider === 'local') {
    return [implicitTraceStep('local')];
  }
  if (input.requestedProvider === 'venice') {
    return [implicitTraceStep('venice'), implicitTraceStep('local')];
  }
  if (
    (input.requestedProvider === 'cloud' || input.requestedProvider === 'default')
    && input.canUseCloud
    && input.noSecureLocal
  ) {
    return [implicitTraceStep('cloud'), implicitTraceStep('local')];
  }
  return [implicitTraceStep('local')];
}

function observeImplicitAnalystLeg<T>(
  backend: AnalystBackend,
  budgetMs: number,
  run: () => Promise<T>,
): Promise<T> {
  return observeSourceAnswerAnalystLeg({
    ...implicitTraceStep(backend),
    budgetMs,
  }, run);
}

async function routeAnalysis(input: RouteAnalysisInput): Promise<RoutedAnalysis> {
  const {
    pack,
    localOnly,
    requestedProvider,
    local,
    cloud,
    venice,
    trustedAnalystTimeoutMs,
    localAnalystTimeoutMs,
    cloudAnalystTimeoutMs,
    sovereigntyAnalystRoute,
    secureAnalystPoolState,
    secureAnalystPoolSloMs,
    secureAnalystPoolReserveMs,
    secureAnalystPoolLastLegTimeoutMs,
  } = input;
  assertEvidencePackModelEligible(pack);
  if (requestedProvider === 'tinfoil' && !sovereigntyAnalystRoute) throw new OperationError('source_index_policy_violation', 'No owner-chosen Tinfoil route is configured.');
  const canUseCloud = !localOnly && cloud !== undefined;

  // MEMBRANE GUARD (defense in depth): even though localOnly already implies
  // it, re-prove from the pack that no candidate is secure_local before any
  // cloud call. An explicit ordinary-cloud request is a constraint: if the
  // pack makes that provider ineligible, refuse instead of silently changing
  // providers. Default routing keeps its configured availability fallbacks.
  const noSecureLocal = pack.candidates.every((candidate) => !isSecureSensitivity(candidate));
  if (requestedProvider === 'cloud' && (localOnly || !noSecureLocal)) {
    recordSourceAnswerRoute(0, [implicitTraceStep('cloud')]);
    recordSourceAnswerSkippedAnalystLeg({
      ...implicitTraceStep('cloud'),
      budgetMs: 0,
      errorClass: 'SecureEvidencePolicySkip',
      outcome: 'policy_skipped',
    });
    throw new OperationError(
      'source_index_policy_violation',
      'The explicitly requested standard-cloud analyst is not eligible for secure-local evidence.',
      'Use the default secure route, local, or an approved Venice analyst for secure-local evidence.',
    );
  }

  if (sovereigntyAnalystRoute) {
    let routePlan: SovereigntyAnalystRoutePlan;
    const routeStartedAt = Date.now();
    try {
      const resolvedRoute = sovereigntyAnalystRoute({
        pack,
        localOnly,
        requestedProvider,
      });
      routePlan = Array.isArray(resolvedRoute)
        ? {
            poolId: localOnly ? 'secure_local:legacy' : 'ordinary:legacy',
            trustDomain: localOnly
              ? 'secure_local'
              : pack.candidates.some((candidate) => candidate.trustDomain === 'internal')
                ? 'internal'
                : 'public_safe',
            selection: 'explicit_order',
            steps: resolvedRoute,
          }
        : resolvedRoute;
    } catch (error) {
      recordSourceAnswerRoute(Date.now() - routeStartedAt, []);
      const metadataOnlyGap = secureMetadataOnlyGapResult(error, pack);
      if (metadataOnlyGap) {
        return {
          result: metadataOnlyGap,
          backend: 'local',
          synthesizedGap: 'secure_local_metadata_only_gap',
        };
      }
      throw error;
    }
    const plannedRoute = routePlan.trustDomain === 'secure_local'
      ? secureAnalystPoolState.plan(
          routePlan.poolId,
          routePlan.steps.map((step) => ({
            ...step,
            id: step.profile.id,
          })),
          routePlan.selection,
        )
      : {
          dispatch: routePlan.steps.map((step) => ({ ...step, id: step.profile.id })),
          breakerSkipped: [],
        };
    for (const step of plannedRoute.breakerSkipped) {
      recordSourceAnswerSkippedAnalystLeg({
        ...analystRouteTraceStep(step),
        budgetMs: 0,
        errorClass: 'AnalystCircuitOpen',
        outcome: 'breaker_skipped',
      });
    }
    recordSourceAnswerRoute(
      Date.now() - routeStartedAt,
      [...plannedRoute.dispatch, ...plannedRoute.breakerSkipped]
        .map((step) => analystRouteTraceStep(step)),
    );
    const routed = await routeAnalysisThroughSovereignty({
      pack,
      localOnly,
      requestedProvider,
      local,
      route: plannedRoute.dispatch,
      poolId: routePlan.poolId,
      trustDomain: routePlan.trustDomain,
      secureAnalystPoolState,
      trustedAnalystTimeoutMs,
      localAnalystTimeoutMs,
      cloudAnalystTimeoutMs,
      noSecureLocal,
      ...(secureAnalystPoolSloMs !== undefined ? { secureAnalystPoolSloMs } : {}),
      ...(secureAnalystPoolReserveMs !== undefined ? { secureAnalystPoolReserveMs } : {}),
      secureAnalystPoolLastLegTimeoutMs,
    });
    return routed;
  }

  recordSourceAnswerRoute(0, implicitAnalystRoute({
    requestedProvider,
    canUseCloud,
    noSecureLocal,
    hasVenice: venice !== undefined,
  }));

  if (requestedProvider === 'local') {
    const result = await observeImplicitAnalystLeg('local', localAnalystTimeoutMs, () =>
      analyzeWithOptionalTimeout(local, pack, { localOnly }, localAnalystTimeoutMs));
    return { result, backend: 'local' };
  }

  if (requestedProvider === 'venice' && venice) {
    const attemptStartedAt = Date.now();
    try {
      const attempt = await observeImplicitAnalystLeg('venice', trustedAnalystTimeoutMs, () =>
        analyzeWithTimeout(venice, pack, { localOnly }, trustedAnalystTimeoutMs));
      if (localOnly && attempt.result.escalation) {
        const fallback = await observeImplicitAnalystLeg('local', localAnalystTimeoutMs, () =>
          analyzeWithOptionalTimeout(local, pack, { localOnly }, localAnalystTimeoutMs));
        return {
          result: fallback,
          backend: 'local',
          fallback: analystFallback('venice', 'escalation', {
            elapsedMs: attempt.elapsedMs,
            timeoutMs: attempt.timeoutMs,
          }),
        };
      }
      return { result: attempt.result, backend: 'venice' };
    } catch (error) {
      if (isAnalystPolicyRefusal(error)) throw error;
      // The caller went away: nobody is left to answer, and it is not
      // Venice's failure, so no fallback leg and no fallback trace.
      if (isCallerCancellation(error)) throw error;
      // Explicit Venice failed; fall back to local so the request still has a
      // privacy-preserving answer path, and report the actual backend used.
      const fallback = await observeImplicitAnalystLeg('local', localAnalystTimeoutMs, () =>
        analyzeWithOptionalTimeout(local, pack, { localOnly }, localAnalystTimeoutMs));
      return {
        result: fallback,
        backend: 'local',
        fallback: analystFallback('venice', fallbackReason('venice', error), {
          elapsedMs: trustedAnalystElapsedMs(error, attemptStartedAt),
          timeoutMs: trustedAnalystTimeoutMs,
        }),
      };
    }
  }
  if (requestedProvider === 'venice' && !venice) {
    recordSourceAnswerSkippedAnalystLeg({
      ...implicitTraceStep('venice'),
      budgetMs: trustedAnalystTimeoutMs,
      errorClass: 'AnalystUnavailable',
      outcome: 'unavailable',
    });
    const fallback = await observeImplicitAnalystLeg('local', localAnalystTimeoutMs, () =>
      analyzeWithOptionalTimeout(local, pack, { localOnly }, localAnalystTimeoutMs));
    return {
      result: fallback,
      backend: 'local',
      fallback: {
        from: 'venice',
        to: 'local',
        reason: 'unavailable',
      },
    };
  }

  if (requestedProvider === 'cloud' && canUseCloud && noSecureLocal && cloud) {
    const attemptStartedAt = Date.now();
    try {
      const result = await observeImplicitAnalystLeg('cloud', cloudAnalystTimeoutMs, () =>
        analyzeWithOptionalTimeout(cloud, pack, { localOnly }, cloudAnalystTimeoutMs));
      return { result, backend: 'cloud' };
    } catch (error) {
      if (isAnalystPolicyRefusal(error)) throw error;
      if (isCallerCancellation(error)) throw error;
      const fallback = await observeImplicitAnalystLeg('local', localAnalystTimeoutMs, () =>
        analyzeWithOptionalTimeout(local, pack, { localOnly }, localAnalystTimeoutMs));
      return {
        result: fallback,
        backend: 'local',
        fallback: analystFallback('cloud', fallbackReason('cloud', error), {
          elapsedMs: Math.max(0, Date.now() - attemptStartedAt),
        }),
      };
    }
  }
  if (requestedProvider === 'cloud') {
    recordSourceAnswerSkippedAnalystLeg({
      ...implicitTraceStep('cloud'),
      budgetMs: 0,
      errorClass: localOnly || !noSecureLocal
        ? 'SecureEvidencePolicySkip'
        : 'AnalystUnavailable',
      outcome: localOnly || !noSecureLocal ? 'policy_skipped' : 'unavailable',
    });
    const fallback = await observeImplicitAnalystLeg('local', localAnalystTimeoutMs, () =>
      analyzeWithOptionalTimeout(local, pack, { localOnly }, localAnalystTimeoutMs));
    return {
      result: fallback,
      backend: 'local',
      fallback: {
        from: 'cloud',
        to: 'local',
        reason: 'unavailable',
      },
    };
  }

  if (requestedProvider === 'default' && canUseCloud && noSecureLocal && cloud) {
    const attemptStartedAt = Date.now();
    try {
      const result = await observeImplicitAnalystLeg('cloud', cloudAnalystTimeoutMs, () =>
        analyzeWithOptionalTimeout(cloud, pack, { localOnly }, cloudAnalystTimeoutMs));
      return { result, backend: 'cloud' };
    } catch (error) {
      if (isAnalystPolicyRefusal(error) || isCallerCancellation(error)) throw error;
      // FALLBACK: any cloud failure (transport, HTTP, parse) drops to local.
      // The answer must never fail just because the cloud lane is down.
      const fallback = await observeImplicitAnalystLeg('local', localAnalystTimeoutMs, () =>
        analyzeWithOptionalTimeout(local, pack, { localOnly }, localAnalystTimeoutMs));
      return {
        result: fallback,
        backend: 'local',
        fallback: analystFallback('cloud', fallbackReason('cloud', error), {
          elapsedMs: Math.max(0, Date.now() - attemptStartedAt),
        }),
      };
    }
  }

  const result = await observeImplicitAnalystLeg('local', localAnalystTimeoutMs, () =>
    analyzeWithOptionalTimeout(local, pack, { localOnly }, localAnalystTimeoutMs));
  return { result, backend: 'local' };
}

function secureMetadataOnlyGapResult(error: unknown, pack: EvidencePack): AnalystResult | undefined {
  if (!(error instanceof OperationError)) return undefined;
  if (error.code !== 'config_error' || !/route for secure_local is disabled/i.test(error.message)) return undefined;
  if (!pack.candidates.some((candidate) => isSecureSensitivity(candidate))) return undefined;
  if (pack.candidates.some((candidate) => isSecureSensitivity(candidate) && candidate.chunks.length > 0)) {
    return undefined;
  }
  const extractionGaps = pack.coverage.extractionGaps.filter(Boolean);
  return {
    answer: 'secure_local_metadata_only_gap: I found secure-local source metadata, but I could not answer from source content because this install is configured to keep secure-classified content metadata-only until a local or encrypted-cloud secure lane is configured.',
    citations: [],
    unanswered: [
      error.suggestion ?? error.message,
      ...extractionGaps,
    ],
  };
}

function isCallerCancellation(error: unknown): boolean {
  return error instanceof Error
    && error.name === 'AbortError'
    && !(error instanceof TrustedAnalystTimeoutError);
}

const EMPTY_ROUTE_MESSAGE = 'Sovereignty analyst route is empty';
const EXHAUSTED_ROUTE_MESSAGE = 'Sovereignty analyst fallback chain exhausted';

async function routeAnalysisThroughSovereignty(input: {
  pack: EvidencePack;
  localOnly: boolean;
  requestedProvider: SourceAnswerAnalystProvider;
  local: Analyst;
  route: Array<SovereigntyAnalystRouteStep & { id?: string }>;
  poolId: string;
  trustDomain: SourceTrustDomain;
  secureAnalystPoolState: SecureAnalystPoolState;
  trustedAnalystTimeoutMs: number;
  localAnalystTimeoutMs: number;
  cloudAnalystTimeoutMs: number;
  noSecureLocal: boolean;
  secureAnalystPoolSloMs?: number;
  secureAnalystPoolReserveMs?: number;
  secureAnalystPoolLastLegTimeoutMs: number;
}): Promise<RoutedAnalysis> {
  if (input.route.length === 0) {
    throw new Error(`${EMPTY_ROUTE_MESSAGE}; refusing to fall through to another trust class.`);
  }
  let lastFallback: SourceIndexAnalystFallback | undefined;
  const legOutcomes: string[] = [];
  const legReasons: string[] = [];
  const secureLegBudgets = input.trustDomain === 'secure_local' && input.secureAnalystPoolSloMs !== undefined
    ? deriveSecureAnalystPoolLegBudgets(
        input.route.map((step) => ({ id: step.profile.id, backend: step.backend })),
        {
          trustedAnalystTimeoutMs: input.trustedAnalystTimeoutMs,
          localAnalystTimeoutMs: input.localAnalystTimeoutMs,
          ...(input.secureAnalystPoolSloMs !== undefined
            ? { sloMs: input.secureAnalystPoolSloMs }
            : {}),
          ...(input.secureAnalystPoolReserveMs !== undefined
            ? { reserveMs: input.secureAnalystPoolReserveMs }
            : {}),
        },
      )
    : undefined;
  for (const [routeIndex, step] of input.route.entries()) {
    const traceStep = analystRouteTraceStep(step);
    const isLastAvailableSecureLeg =
      input.trustDomain === 'secure_local'
      && routeIndex === input.route.length - 1;
    // Every leg defaults to a 60-second idle limit. An explicit pool SLO may
    // shorten earlier idle limits; bytes still refresh every leg's clock.
    // Breaker-open members were removed before this route.
    const budgetMs = isLastAvailableSecureLeg
      ? input.secureAnalystPoolLastLegTimeoutMs
      : secureLegBudgets?.get(step.profile.id)
        ?? ((step.backend === 'venice' || step.profile.profile.trust === 'encrypted_cloud')
          ? input.trustedAnalystTimeoutMs
          : step.backend === 'local'
            ? input.localAnalystTimeoutMs
            : input.cloudAnalystTimeoutMs);
    // Secure packs may only run on sovereignty-approved non-standard-cloud
    // steps: local, or encrypted_cloud (Venice) when the config routes it.
    // Profile spoof defenses live in sovereignty validation (local trust
    // requires loopback baseUrl + local provider).
    if (
      (input.localOnly || !input.noSecureLocal)
      && (step.backend === 'cloud' || step.profile.profile.trust === 'standard_cloud')
    ) {
      if (step.backend !== 'local') {
        lastFallback = { from: step.backend, to: 'local', reason: `${step.backend}_local_only` };
      }
      recordSourceAnswerSkippedAnalystLeg({
        ...traceStep,
        budgetMs,
        errorClass: 'SecureEvidencePolicySkip',
      });
      legOutcomes.push(`${step.backend}: skipped by policy (secure evidence in pack; standard cloud not eligible)`);
      continue;
    }
    // Spoof guard: a step claiming local trust with a non-local provider is
    // never dispatched for a pack with secure candidates. Config validation
    // rejects such profiles at load; this covers hand-built routes.
    if (
      (input.localOnly || !input.noSecureLocal)
      && step.profile.profile.trust === 'local'
      && step.profile.profile.provider !== 'local-openai-compatible'
    ) {
      recordSourceAnswerSkippedAnalystLeg({
        ...traceStep,
        budgetMs,
        errorClass: 'LocalTrustProviderMismatch',
      });
      legOutcomes.push(`${step.backend}: skipped (local trust claimed by non-local provider)`);
      continue;
    }
    const attemptStartedAt = Date.now();
    try {
      if ((step.backend === 'venice' || step.profile.profile.trust === 'encrypted_cloud')) {
        const attempt = await observeSourceAnswerAnalystLeg({
          ...traceStep,
          budgetMs,
        }, () => analyzeWithTimeout(
            step.analyst,
            input.pack,
            { localOnly: input.localOnly },
            budgetMs,
          ));
        if (input.trustDomain === 'secure_local') {
          input.secureAnalystPoolState.recordSuccess(
            input.poolId,
            step.profile.id,
            attempt.elapsedMs,
          );
        }
        return { result: attempt.result, backend: step.backend, ...(lastFallback ? { fallback: lastFallback } : {}) };
      }
      // Every other backend observes the same model-progress idle helper.
      const result = await observeSourceAnswerAnalystLeg({
        ...traceStep,
        budgetMs,
      }, () => analyzeWithOptionalTimeout(
          step.analyst,
          input.pack,
          { localOnly: input.localOnly },
          budgetMs,
        ));
      if (input.trustDomain === 'secure_local') {
        input.secureAnalystPoolState.recordSuccess(
          input.poolId,
          step.profile.id,
          Math.max(0, Date.now() - attemptStartedAt),
        );
      }
      return { result, backend: step.backend, ...(lastFallback ? { fallback: lastFallback } : {}) };
    } catch (error) {
      if (isAnalystPolicyRefusal(error)) throw error;
      // A cancellation from the caller's side is not the member's failure:
      // it must never open the shared breaker, and there is no one left to
      // answer, so it ends the route. The handler's own budget expiry arrives
      // as TrustedAnalystTimeoutError and still counts.
      if (isCallerCancellation(error)) throw error;
      if (input.trustDomain === 'secure_local') {
        input.secureAnalystPoolState.recordFailure(input.poolId, step.profile.id);
      }
      legOutcomes.push(`${step.backend}:failed:${sourceAnswerTraceErrorClass(error)}`);
      const safeReason = analystSafeFailureReason(error);
      if (safeReason) legReasons.push(`${step.backend}: ${safeReason}`);
      console.error(
        `[analyst-route] leg failed backend=${step.backend} error_class=${sourceAnswerTraceErrorClass(error)}`
          + (safeReason ? ` reason=${JSON.stringify(safeReason)}` : ''),
      );
      lastFallback = step.backend === 'local'
        ? undefined
        : analystFallback(step.backend, fallbackReason(step.backend, error), {
            elapsedMs: (step.backend === 'venice' || step.profile.profile.trust === 'encrypted_cloud')
              ? trustedAnalystElapsedMs(error, attemptStartedAt)
              : Math.max(0, Date.now() - attemptStartedAt),
            ...((step.backend === 'venice' || step.profile.profile.trust === 'encrypted_cloud') ? { timeoutMs: budgetMs } : {}),
          });
    }
  }
  const exhausted = `${EXHAUSTED_ROUTE_MESSAGE}; route outcomes=${legOutcomes.join(',') || 'none'}.`;
  if (legReasons.length === 0) throw new Error(exhausted);
  // Only adapter-supplied safe reasons reach the caller: bounded, redacted,
  // and free of prompt, evidence, and credentials by construction.
  throw new OperationError(
    'source_index_error',
    `${exhausted} ${legReasons.join(' ')}`,
    'Fix the failing analyst lane named above; no source answer was produced.',
  );
}

// An adapter marks a failure as safe to surface by attaching a bounded,
// secret-free `safeReason` string (see OpenClawInferError). Anything else is
// reported by error class only.
const MAX_SAFE_REASON_CHARS = 300;

function analystSafeFailureReason(error: unknown): string | undefined {
  if (!(error instanceof OperationError)) return undefined;
  const reason = (error as { safeReason?: unknown }).safeReason;
  if (typeof reason !== 'string') return undefined;
  const bounded = Array.from(reason, (char) => (char < ' ' || char === '\u007f' ? ' ' : char)).join('').trim();
  if (!bounded) return undefined;
  return bounded.length > MAX_SAFE_REASON_CHARS ? `${bounded.slice(0, MAX_SAFE_REASON_CHARS)}…` : bounded;
}

function isAnalystPolicyRefusal(error: unknown): error is OperationError {
  return error instanceof OperationError && error.code === 'source_index_policy_violation';
}

class TrustedAnalystTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly elapsedMs: number;

  constructor(timeoutMs: number, elapsedMs: number, model = 'analyst') {
    // Name the model whose bytes stopped, across every analyst backend.
    super(`Model ${model} made no progress for ${timeoutMs}ms (analyst timed out).`);
    this.name = 'TrustedAnalystTimeoutError';
    this.timeoutMs = timeoutMs;
    this.elapsedMs = elapsedMs;
  }
}

async function analyzeWithTimeout(
  analyst: Analyst,
  pack: EvidencePack,
  options: AnalystOptions,
  timeoutMs: number,
): Promise<{ result: AnalystResult; elapsedMs: number; timeoutMs: number }> {
  const startedAt = Date.now();
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let settled = false;
  const cancellationSettleMs = timeoutMs >= 2
    ? Math.min(10, Math.max(1, Math.floor(timeoutMs / 10)))
    : 0;
  const executionTimeoutMs = Math.max(1, timeoutMs);
  // The leg's own budget signal also follows the caller's cancellation, so a
  // caller that goes away stops the model call instead of only the leg timer.
  const callerSignal = currentAnalystAbortSignal();
  const followCaller = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) followCaller();
  else callerSignal?.addEventListener('abort', followCaller, { once: true });
  let activeModel = 'analyst';
  const analysis = withModelProgress(model => {
    activeModel = model;
    timeout?.refresh();
  }, () => runWithAnalystAbortSignal(
    controller.signal,
    () => analyst.analyze(pack, options),
  )).finally(() => {
    settled = true;
  });
  // A non-cooperative adapter can still outlive the bounded cancellation
  // settle window. Its rejection is always observed, while the content-free
  // trace counter makes any residual orphan measurable.
  analysis.catch(() => {});
  try {
    const result = await Promise.race([
      analysis,
      new Promise<AnalystResult>((_, reject) => {
        timeout = setTimeout(() => {
          timedOut = true;
          const timeoutError = new TrustedAnalystTimeoutError(
            timeoutMs,
            Date.now() - startedAt,
            activeModel,
          );
          reject(timeoutError);
          const abortError = new Error(`Model ${activeModel} made no progress for ${timeoutMs}ms.`);
          abortError.name = 'AbortError';
          controller.abort(abortError);
        }, executionTimeoutMs);
      }),
    ]);
    return { result, elapsedMs: Date.now() - startedAt, timeoutMs };
  } catch (error) {
    if (!timedOut) throw error;
    if (!settled) {
      if (cancellationSettleMs > 0) {
        await Promise.race([
          analysis.then(() => undefined, () => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, cancellationSettleMs)),
        ]);
      } else {
        await Promise.resolve();
      }
    }
    if (!settled) recordSourceAnswerResidualAnalystOrphan();
    if (error instanceof TrustedAnalystTimeoutError) throw error;
    throw new TrustedAnalystTimeoutError(timeoutMs, Date.now() - startedAt);
  } finally {
    if (timeout) clearTimeout(timeout);
    callerSignal?.removeEventListener('abort', followCaller);
  }
}

// Bound an analyst call with the budget its lane was given. On expiry this
// throws the shared timeout error naming the budget + elapsed, so a wedged
// model fails honestly instead of silently riding the tool watchdog to its
// full length. A non-positive / non-finite budget disables the bound.
async function analyzeWithOptionalTimeout(
  analyst: Analyst,
  pack: EvidencePack,
  options: AnalystOptions,
  timeoutMs: number,
): Promise<AnalystResult> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return analyst.analyze(pack, options);
  }
  return (await analyzeWithTimeout(analyst, pack, options, timeoutMs)).result;
}

function fallbackReason(
  from: Exclude<AnalystBackend, 'local'>,
  error: unknown,
): SourceIndexAnalystFallback['reason'] {
  if (error instanceof TrustedAnalystTimeoutError) return 'timeout';
  return providerErrorReason(from, error);
}

function analystFallback(
  from: Exclude<AnalystBackend, 'local'>,
  reason: SourceIndexAnalystFallback['reason'],
  diagnostics: { elapsedMs?: number; timeoutMs?: number } = {},
): SourceIndexAnalystFallback {
  return {
    from,
    to: 'local',
    reason,
    ...(diagnostics.elapsedMs !== undefined ? { elapsed_ms: diagnostics.elapsedMs } : {}),
    ...(diagnostics.timeoutMs !== undefined ? { timeout_ms: diagnostics.timeoutMs } : {}),
  };
}

function trustedAnalystElapsedMs(error: unknown, startedAt: number): number {
  return error instanceof TrustedAnalystTimeoutError
    ? error.elapsedMs
    : Math.max(0, Date.now() - startedAt);
}

function providerErrorReason(
  from: Exclude<AnalystBackend, 'local'>,
  error: unknown,
): SourceIndexAnalystFallback['reason'] {
  if (error instanceof OperationError) {
    const httpStatus = /\bHTTP\s+(\d{3})\b/i.exec(error.message)?.[1];
    if (httpStatus) return `${from}_http_${httpStatus}`;
    if (
      /did not include message content/i.test(error.message)
      || /completion budget exhausted during reasoning/i.test(error.message)
    ) {
      return `${from}_empty_content`;
    }
    if (/non-JSON response/i.test(error.message)) return `${from}_non_json`;
    if (/unreachable/i.test(error.message)) return `${from}_unreachable`;
    if (/requires an apiKey/i.test(error.message)) return `${from}_config`;
  }
  return `${from}_error`;
}

// Shared release step: analyst result -> gate facts -> decision -> audit. Used
// by the handler above and by the real held-out eval runner (eval/run-real.ts)
// so privacy grading exercises the same gate the live path uses. Analyst
// escalations never release source content; local insufficiency becomes a
// coverage gap, while real approval/secret escalations stay gated.
export interface AnalystReleaseInput {
  onDemandNotes?: readonly string[];
  detail: EvidencePackBuildDetail;
  result: AnalystResult;
  releaseSecureContent: boolean;
  // Names the worker-synthesized cause when the result is not a model answer.
  // A `//` comment, not a one-line `/** … */`: the architecture guard's regex
  // detector reads `/** … */` on one line as a regex literal, and every other
  // file it enrolls comments the same way.
  synthesizedGap?: string;
}

export interface AnalystReleaseOutcome {
  decision: ReleaseDecision;
  facts: StructuredEvidenceFact[];
  opsec: OpsecReleaseAudit;
  answer: string;
  /**
   * The coverage notes the released answer carries, one entry per note,
   * exactly as composed into `answer`: structured, so a reader never parses
   * them back out of the text. Empty when nothing was released, or when the
   * released text is not one of the composed drafts.
   */
  unanswered: string[];
}

export function releaseAnalystAnswer(input: AnalystReleaseInput): AnalystReleaseOutcome {
  const facts = factsFromCitations(input.result.citations, input.detail, input.releaseSecureContent);
  const nonPublicPack = input.detail.pack.candidates.some(
    (candidate) => candidate.trustDomain !== 'public_safe',
  );
  const unreadableMatchedGaps = safeUnreadableMatchedCoverageGaps(input.detail);
  const releasedEvidenceCount = releasedEvidence(
    input.result.citations,
    input.detail,
    input.releaseSecureContent,
  ).length;
  const originalDraftAnswer = composeReleasedAnswer(input.result.answer, input.result.unanswered);
  const uncitedNonPublicAnswer =
    !input.result.escalation
    && nonPublicPack
    && facts.length === 0
    && originalDraftAnswer.trim().length > 0;
  const startupNotes = input.detail.pack.coverage.extractionGaps.includes(STARTUP_SEARCH_GAP) ? [STARTUP_SEARCH_GAP] : [];
  const releasedUnanswered = appendUniqueCoverageNotes(
    sanitizeReleasedCoverageNotes(input.result.unanswered, input.detail, nonPublicPack, releasedEvidenceCount),
    [
      ...startupNotes,
      ...(input.onDemandNotes ?? []),
      ...unreadableMatchedGaps,
      ...(input.result.unanswered.length === 0 && releasedEvidenceCount === 0
        ? zeroEvidenceCoverageNotes(input.detail.pack)
        : []),
      // Gated on the released evidence count ALONE — deliberately not also on
      // the model having reported no gaps of its own, the way the note above
      // is. "I could not find that" beside a document with pages nobody could
      // read is the exact pairing this note exists to break up, so the model
      // listing its own unanswered items must never be what suppresses it.
      ...(releasedEvidenceCount === 0
        ? corpusReadabilityCoverageNotes(input.detail)
        : []),
      ...secureLocalExclusionCoverageNotes(input.detail),
      // Search steps that did not finish are safe to name even when gaps
      // involving source content are folded into a count (#1305). Routine
      // keyword-prep and pending-classification caveats stay in audit when the
      // question was answered with cited evidence, and surface in the answer
      // when evidence came up empty.
      ...partialSearchCoverageNotes(input.detail.pack.coverage, { includeKeywordPrep: releasedEvidenceCount === 0 }),
      ...(releasedEvidenceCount === 0
        ? classificationCoverageNotes(input.detail)
        : []),
      ...secretLocationCoverageNotes(input.detail),
    ],
  );
  const safeUnsupportedAnswer = WITHHELD_ANSWERS.noAnswerInText;
  const unsupportedNoContent = uncitedNonPublicAnswer && isUnsupportedNoContentAnswer(input.result);
  const safeUnsupportedGaps = [
    ...safeUnsupportedCoverageGaps(input.detail.pack, nonPublicPack),
    ...startupNotes,
    ...(input.onDemandNotes ?? []),
    ...(input.detail.pack.coverage.extractionGaps.includes(RERANK_FALLBACK_GAP) ? [RERANK_FALLBACK_GAP] : []),
  ];
  const safeUnsupportedDraft = composeReleasedAnswer(safeUnsupportedAnswer, safeUnsupportedGaps);
  const finalDraftAnswer = composeReleasedAnswer(
    unsupportedNoContent ? safeUnsupportedDraft : plainTrustWords(input.result.answer),
    unsupportedNoContent ? [] : releasedUnanswered,
  );
  const originalScanDecision = finalDraftAnswer === originalDraftAnswer
    ? undefined
    : evaluateReleaseGate({
        facts,
        draftAnswer: originalDraftAnswer,
        destination: 'calling_agent',
        action: 'answer',
        caller: 'worker',
      });
  const finalScanDecision = () =>
    releaseDecisionWithReason(
      evaluateReleaseGate({
        facts,
        draftAnswer: finalDraftAnswer,
        destination: 'calling_agent',
        action: 'answer',
        caller: 'worker',
      }),
      finalDraftAnswer === originalDraftAnswer ? 'release_gate_passed' : 'non_public_coverage_notes_sanitized',
    );
  const decision: ReleaseDecision = input.result.escalation
    ? isUnsupportedNoContentAnswer(input.result)
      ? scannedUnsupportedNoContentDecision({
          facts,
          originalDraftAnswer,
          safeUnsupportedDraft,
          reason: 'analyst_insufficient_no_source_content',
        })
      : {
          decision: 'needs_approval',
          reasons: ['analyst_escalation_proposed', 'local_answer_insufficient'],
          requiredApproval: 's4_release',
        }
    : uncitedNonPublicAnswer && isUnsupportedNoContentAnswer(input.result)
      ? scannedUnsupportedNoContentDecision({
          facts,
          originalDraftAnswer,
          safeUnsupportedDraft,
          reason: input.synthesizedGap ?? 'unsupported_answer_released_without_source_content',
        })
    : uncitedNonPublicAnswer
      ? {
          decision: 'needs_approval',
          reasons: ['uncited_non_public_answer'],
          requiredApproval: packHasSecureLocal(input.detail.pack) ? 's4_release' : 'user_review',
        }
    : withSecureLocalContextGate(
        originalScanDecision && originalScanDecision.decision !== 'allow'
          ? originalScanDecision
          : finalScanDecision(),
        facts,
        input.detail,
        input.releaseSecureContent,
      );
  let answer = answerForReleaseDecision(decision);
  // Each draft the gate may release, with the notes composed into it.
  const draftNotes: ReadonlyArray<readonly [string, readonly string[]]> = [
    [finalDraftAnswer, unsupportedNoContent ? safeUnsupportedGaps : releasedUnanswered],
    [safeUnsupportedDraft, safeUnsupportedGaps],
    [originalDraftAnswer, input.result.unanswered],
  ];
  const released = decision.decision === 'allow' || decision.decision === 'redact';
  const unanswered = released
    ? (draftNotes.find(([draft]) => draft === answer)?.[1] ?? []).map((note) => note.trim()).filter(Boolean)
    : [];
  const fitNote = promptFitNotes.get(input.result);
  if (released && fitNote && !unanswered.includes(fitNote)) {
    answer = unanswered.length > 0 ? `${answer}\n- ${fitNote}` : composeReleasedAnswer(answer, [fitNote]);
    unanswered.push(fitNote);
  }
  return {
    decision,
    facts,
    opsec: buildOpsecReleaseAudit(facts, decision),
    answer,
    unanswered,
  };
}

function scannedUnsupportedNoContentDecision(input: {
  facts: StructuredEvidenceFact[];
  originalDraftAnswer: string;
  safeUnsupportedDraft: string;
  reason: string;
}): ReleaseDecision {
  const scanned = evaluateReleaseGate({
    facts: input.facts,
    draftAnswer: input.originalDraftAnswer,
    destination: 'calling_agent',
    action: 'answer',
    caller: 'worker',
  });
  if (scanned.decision !== 'allow') {
    return releaseDecisionWithReason(scanned, input.reason);
  }
  const safeScanned = evaluateReleaseGate({
    facts: input.facts,
    draftAnswer: input.safeUnsupportedDraft,
    destination: 'calling_agent',
    action: 'answer',
    caller: 'worker',
  });
  return releaseDecisionWithReason(
    safeScanned.decision === 'allow'
      ? { ...safeScanned, allowedText: input.safeUnsupportedDraft }
      : safeScanned,
    input.reason,
  );
}

// Gate facts come from citations, but a model reads more than it cites: an
// answer can state a secure detail (a passage, a Private title in a coverage
// gap, a Private match count) while citing only a non-secure candidate. The
// rule is fail-closed and judged on the BUILD, not on what a leg was shown:
// `detail` is the build whose pack was analyzed (the handler passes the
// rebuilt detail, with its own flag, when the private route fell back without
// secure_local), and its context is secure when that build encountered secure
// material anywhere, or its pack holds a secure candidate or fact. Strict
// posture sends a releasable answer from a secure context to the same
// s4_release approval a secure-cited answer gets. Deliberately, that holds an
// answer even when the secure material never reached the prompt: prompt
// fitting dropped it, or the prompt format (compact, no audit) did not render
// coverage. Over-withholding in strict posture is accepted; under-withholding
// is not. The default posture releases and records the uncited secure context
// in the content-free decision reasons.
function withSecureLocalContextGate(
  decision: ReleaseDecision,
  facts: readonly StructuredEvidenceFact[],
  detail: EvidencePackBuildDetail,
  releaseSecureContent: boolean,
): ReleaseDecision {
  if (decision.decision !== 'allow' && decision.decision !== 'redact') return decision;
  const secureContext = detail.encounteredSecureLocal
    || detail.pack.candidates.some((candidate) => isSecureSensitivity(candidate));
  if (!secureContext) return decision;
  if (!releaseSecureContent) {
    return {
      decision: 'needs_approval',
      reasons: [
        'secure_local_context_uncited_requires_approval',
        ...decision.reasons.filter((reason) => reason !== 'release_gate_passed'),
      ],
      requiredApproval: 's4_release',
    };
  }
  if (facts.some((fact) => isSecureSensitivity(fact.sensitivity))) return decision;
  return releaseDecisionWithReason(decision, 'secure_local_context_uncited_derivative_allowed');
}

function releaseDecisionWithReason(decision: ReleaseDecision, reason: string): ReleaseDecision {
  return {
    ...decision,
    reasons: decision.reasons.includes(reason)
      ? [...decision.reasons]
      : [reason, ...decision.reasons],
  };
}

/**
 * Counts and corpus ids only, like every other released coverage note: items
 * whose tier is not final are stored and searched by keyword, but are not
 * embedded yet, so a semantic miss over them is not evidence of absence.
 */
function classificationCoverageNotes(detail: EvidencePackBuildDetail): string[] {
  const notes = (detail.classificationCoverage ?? []).filter((note) => note.pendingClassificationItems > 0);
  if (notes.length === 0) return [];
  const total = notes.reduce((sum, note) => sum + note.pendingClassificationItems, 0);
  const corpora = [...new Set(notes.map((note) => note.corpusId))].sort();
  return [
    `${total} item(s) pending classification in ${corpora.join(', ')} were searched by keyword only.`,
  ];
}

/**
 * Secrets are matched by location only (design section 2.3). The note says
 * how many; the locations themselves ride the result's `secret_locations`
 * field, never the answer text and never the Analyst prompt.
 */
function secretLocationCoverageNotes(detail: EvidencePackBuildDetail): string[] {
  const count = detail.secretLocations?.length ?? 0;
  if (count === 0) return [];
  return [secretLocationCoverageNote(count)];
}

function composeReleasedAnswer(answer: string, unanswered: readonly string[]): string {
  if (unanswered.length === 0) return answer;
  return `${answer}\n\nCoverage notes:\n${unanswered.map((gap) => `- ${gap}`).join('\n')}`;
}

function zeroEvidenceCoverageNotes(pack: EvidencePack): string[] {
  const corpusIds = [...new Set(
    pack.coverage.searchedCorpora
      .map((corpusId) => corpusId.trim())
      .filter(Boolean),
  )].sort();
  if (corpusIds.length === 0) return [];
  return [
    `No supporting evidence was found in the searched corpora for this question: ${corpusIds.join(', ')}.`,
  ];
}

/**
 * Counts-only, corpus-ids-only — the same convention zeroEvidenceCoverageNotes
 * follows, and for the same reason: this rides out on a released answer that
 * may be reaching an ordinary cloud caller, so it may say how much of the
 * corpus could not be read and never which documents or where they live.
 *
 * One note for all corpora rather than one per corpus, so a deployment with
 * several partly-read sources still gets a sentence rather than a list.
 */
function corpusReadabilityCoverageNotes(detail: EvidencePackBuildDetail): string[] {
  const gaps = (detail.corpusReadabilityGaps ?? [])
    .filter((gap) => gap.partialDocuments > 0 || gap.unreadDocuments > 0);
  if (gaps.length === 0) return [];
  const described = [...gaps]
    .sort((a, b) => a.corpusId.localeCompare(b.corpusId))
    .map((gap) => {
      const parts: string[] = [];
      if (gap.partialDocuments > 0) {
        parts.push(`${gap.partialDocuments} with unread pages`);
      }
      if (gap.unreadDocuments > 0) {
        parts.push(`${gap.unreadDocuments} with no extracted text`);
      }
      return `${gap.corpusId} (${parts.join(', ')})`;
    });
  return [
    `Not everything in the searched corpora could be read: ${described.join('; ')}. `
    + 'Content inside those documents is not searchable, so finding nothing here '
    + 'is not evidence that the material is absent.',
  ];
}

function sanitizeReleasedCoverageNotes(
  unanswered: readonly string[],
  detail: EvidencePackBuildDetail,
  nonPublicPack: boolean,
  releasedEvidenceCount = 0,
): string[] {
  if (unanswered.length === 0) return [];
  if (!nonPublicPack) return [...unanswered];
  const contentGaps = unanswered.filter((gap) => {
    const trimmed = gap.trim();
    if (!trimmed || trimmed === RERANK_FALLBACK_GAP) return false;
    if (isNonFailureCoverageGap(trimmed)) return false;
    if (releasedEvidenceCount > 0 && isKeywordPreparationGap(trimmed)) return false;
    if (releasedEvidenceCount > 0 && trimmed.startsWith(CITED_NOT_STATED_PREFIX)) return false;
    if (trimmed.startsWith('Skipped ') && trimmed.endsWith(': not_requested')) return false;
    return true;
  });
  if (contentGaps.length === 0) return [];
  const categories = new Set<string>(['coverage']);
  if (detail.pack.coverage.extractionGaps.some(isSourceExtractionGap)) {
    categories.add('extraction/readability');
  }
  if ((detail.corpusReadabilityGaps ?? []).some(
    (gap) => gap.partialDocuments > 0 || gap.unreadDocuments > 0,
  )) {
    categories.add('readability');
  }
  const categoryText = [...categories].sort().join(' and ');
  return [
    `${contentGaps.length} non-public ${categoryText} gap${contentGaps.length === 1 ? '' : 's'} ` +
    'affected this answer; ' +
    'raw filenames, paths, and source content were withheld.',
  ];
}

function isSourceExtractionGap(gap: string): boolean {
  return gap !== STARTUP_SEARCH_GAP
    && gap !== RERANK_FALLBACK_GAP
    && !isKeywordPreparationGap(gap)
    && !isNonFailureCoverageGap(gap)
    && gap.trim().length > 0;
}

function safeUnsupportedCoverageGaps(pack: EvidencePack, nonPublicPack: boolean): string[] {
  const gaps = pack.coverage.extractionGaps.filter(isSourceExtractionGap);
  if (gaps.length === 0) {
    // The safe-unsupported release factually released zero citable evidence.
    // Carry a mechanical, corpus-ids-only coverage note so the honest
    // non-answer is machine-recognizable as a genuine gap (same convention
    // and derivation as zeroEvidenceCoverageNotes; no question or source
    // content).
    const corpusIds = [...new Set(
      pack.coverage.searchedCorpora
        .map((corpusId) => corpusId.trim())
        .filter(Boolean),
    )].sort();
    if (corpusIds.length === 0) return [];
    return [
      `No citable supporting evidence could be released from the searched corpora for this question: ${corpusIds.join(', ')}.`,
    ];
  }
  if (!nonPublicPack) return gaps;
  return [`${gaps.length} source item${gaps.length === 1 ? '' : 's'} could not be read or extracted in this pass.`];
}

function safeUnreadableMatchedCoverageGaps(detail: EvidencePackBuildDetail): string[] {
  const namesOnly = new Set(detail.namesOnlyCandidateIndexes ?? []);
  const matched = unreadableMatchedCandidateIndexes(detail);
  const namesOnlyCount = matched.filter((index) => namesOnly.has(index)).length;
  const count = matched.length - namesOnlyCount;
  const notes: string[] = [];
  if (count > 0) {
    notes.push(
      `${count} matched file${count === 1 ? '' : 's'} found, but ` +
      `${count === 1 ? 'it could' : 'they could'} not be read or extracted in this pass.`,
    );
  }
  if (namesOnlyCount > 0) notes.push(namesOnlyCoverageNote(namesOnlyCount));
  return notes;
}

function appendUniqueCoverageNotes(
  notes: readonly string[],
  additions: readonly string[],
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const note of [...notes, ...additions]) {
    const normalized = note.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function isUnsupportedNoContentAnswer(result: AnalystResult): boolean {
  if (result.citations.length > 0) return false;
  const text = [result.answer, ...result.unanswered].join(' ').toLowerCase();
  return (
    /\bno\b.{0,80}\b(evidence|source|sources|support|supports|supported|matching|match|answer)\b/.test(text) ||
    /\bnothing\b.{0,80}\b(evidence|source|sources|support|supports|supported|found|matches)\b/.test(text) ||
    /\b(evidence|source|sources)\b.{0,80}\b(does not|do not|doesn't|don't|cannot|can't|could not|doesn’t|don’t)\b.{0,80}\b(contain|support|answer)\b/.test(text) ||
    /\b(cannot|can't|could not|unable to)\b.{0,80}\b(answer|determine|confirm)\b/.test(text)
    || /\b(insufficient|uncertain|not enough)\b.{0,80}\b(evidence|source|sources|text|content|context|answer|securely)\b/.test(text)
  );
}

function packHasSecureLocal(pack: EvidencePack): boolean {
  return pack.candidates.some((candidate) => isSecureSensitivity(candidate));
}

function withoutSecureLaneAudits(
  laneAudits: readonly RetrievalLaneAudit[],
  secureLaneAudits: readonly RetrievalLaneAudit[],
): RetrievalLaneAudit[] {
  const secure = new Set(secureLaneAudits);
  return laneAudits.filter((audit) => !secure.has(audit));
}

// Each analyst citation becomes a structured evidence fact for the release
// gate: the claim is the model's bounded derivative, the sensitivity comes from
// the cited candidate's trust tags, and secure_local claims are only marked
// releasable when the request explicitly asked for secure content.
function factsFromCitations(
  citations: readonly AnalystCitation[],
  detail: EvidencePackBuildDetail,
  releaseSecureContent: boolean,
): StructuredEvidenceFact[] {
  return citations.flatMap((citation, index) => {
    const candidateIndex = candidateIndexForCitation(citation, detail);
    if (candidateIndex === -1) return [];
    const candidate = detail.pack.candidates[candidateIndex]!;
    const secure = isSecureSensitivity(candidate);
    return [
      createStructuredEvidenceFact({
        factId: `citation-${index + 1}`,
        claim: citation.claim,
        sourceProvenance: [citation.provenance],
        sensitivity: buildSourceSensitivity({
          trustTier: candidate.trustTier,
          trustDomain: candidate.trustDomain,
        }),
        confidence: 'medium',
        extractionKind: 'paraphrase',
        ...(secure && !releaseSecureContent ? { releaseSurface: 'local_only' as const } : {}),
      }),
    ];
  });
}

function evidenceFromCitations(
  citations: readonly AnalystCitation[],
  detail: EvidencePackBuildDetail,
): SourceIndexAnswerEvidence[] {
  const seen = new Set<string>();
  const evidence: SourceIndexAnswerEvidence[] = [];
  for (const citation of citations) {
    const candidateIndex = candidateIndexForCitation(citation, detail);
    if (candidateIndex === -1) continue;
    const candidate = detail.pack.candidates[candidateIndex]!;
    const corpusId = detail.candidateCorpusIds[candidateIndex] ?? 'unknown';
    const item = citation.provenance.sourceItem;
    const key = `${corpusId}:${item.providerItemId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cite = citation.provenance.citation;
    evidence.push({
      corpus_id: corpusId,
      trust_domain: candidate.trustDomain,
      family: item.family,
      provider: item.provider,
      ...(item.accountScope ? { account_scope: item.accountScope } : {}),
      provider_item_id: item.providerItemId,
      local_item_id: item.localItemId,
      ...(item.providerThreadId ? { provider_thread_id: item.providerThreadId } : {}),
      ...(item.providerConversationId ? { provider_conversation_id: item.providerConversationId } : {}),
      ...(item.providerFileId ? { provider_file_id: item.providerFileId } : {}),
      ...(cite?.title ? { title: cite.title } : {}),
      ...(cite?.sourceLabel ? { source_label: cite.sourceLabel } : {}),
      ...(cite?.conversationLabel ? { conversation_label: cite.conversationLabel } : {}),
      ...(cite?.authorLabel ? { author_label: cite.authorLabel } : {}),
      ...(cite?.parentLabel ? { parent_label: cite.parentLabel } : {}),
      ...(cite?.uri ? { uri: cite.uri } : {}),
      ...(cite?.authoredAt ? { authored_at: cite.authoredAt } : {}),
      ...(cite?.updatedAt ? { updated_at: cite.updatedAt } : {}),
      ...citationSpanFields(citation.provenance),
    });
  }
  return evidence;
}

/**
 * The offset-level locator, taken from the provenance the retrieval lane
 * already built. Nothing is derived or guessed here: a lane that could not
 * locate a span leaves `chunk.span` absent and the released evidence stays at
 * item granularity, exactly as before.
 */
function citationSpanFields(
  provenance: SourceIndexProvenance,
): { citation_span?: SourceIndexAnswerCitationSpan } {
  const chunk = provenance.chunk;
  const span = chunk?.span;
  if (!chunk || !span) return {};
  return {
    citation_span: {
      chunk_index: chunk.chunkIndex,
      chunk_id: chunk.chunkId,
      char_start: span.charStart,
      char_end: span.charEnd,
      item_char_start: span.itemCharStart,
      item_char_end: span.itemCharEnd,
      chunk_chars: span.chunkChars,
      lane: span.lane,
    },
  };
}

function releasedEvidence(
  citations: readonly AnalystCitation[],
  detail: EvidencePackBuildDetail,
  releaseSecureContent: boolean,
): SourceIndexAnswerEvidence[] {
  const cited = evidenceFromCitations(citations, detail);
  return appendUnreadableMatchedEvidence(cited, detail, releaseSecureContent)
    .map(withoutSecretLikeLabels);
}

// Citation labels (title, source, conversation, author) and the locator are
// released beside the answer, so they get the same secret scan the release
// gate runs over the answer text. A label that looks like a secret is
// withheld from the released evidence; the item's identifiers remain.
const RELEASED_EVIDENCE_LABEL_FIELDS = [
  'title',
  'source_label',
  'conversation_label',
  'author_label',
  'parent_label',
  'uri',
] as const;

function withoutSecretLikeLabels(evidence: SourceIndexAnswerEvidence): SourceIndexAnswerEvidence {
  const flagged = RELEASED_EVIDENCE_LABEL_FIELDS.filter((field) => {
    const value = evidence[field];
    return typeof value === 'string' && secretLabelsInText(value).length > 0;
  });
  if (flagged.length === 0) return evidence;
  const redacted: SourceIndexAnswerEvidence = { ...evidence };
  for (const field of flagged) delete redacted[field];
  return redacted;
}

/**
 * These entries never become facts, so the release gate never scans them: an
 * unreadable secure_local match would otherwise hand its real filename and
 * locator to the caller under the strict posture, where a cited one from the
 * same file is withheld. The count-only coverage gap still reports it.
 */
function appendUnreadableMatchedEvidence(
  evidence: SourceIndexAnswerEvidence[],
  detail: EvidencePackBuildDetail,
  releaseSecureContent: boolean,
): SourceIndexAnswerEvidence[] {
  const seen = new Set(evidence.map(evidenceKey));
  const namesOnly = new Set(detail.namesOnlyCandidateIndexes ?? []);
  for (const index of unreadableMatchedCandidateIndexes(detail)) {
    if (namesOnly.has(index)) continue;
    const candidate = detail.pack.candidates[index]!;
    if (isSecureSensitivity(candidate) && !releaseSecureContent) continue;
    const item = candidate.provenance.sourceItem;
    const corpusId = detail.candidateCorpusIds[index] ?? 'unknown';
    const entry: SourceIndexAnswerEvidence = {
      corpus_id: corpusId,
      trust_domain: candidate.trustDomain,
      family: item.family,
      provider: item.provider,
      ...(item.accountScope ? { account_scope: item.accountScope } : {}),
      provider_item_id: item.providerItemId,
      local_item_id: item.localItemId,
      ...(item.providerThreadId ? { provider_thread_id: item.providerThreadId } : {}),
      ...(item.providerConversationId ? { provider_conversation_id: item.providerConversationId } : {}),
      ...(item.providerFileId ? { provider_file_id: item.providerFileId } : {}),
      ...(candidate.provenance.citation?.title ? { title: candidate.provenance.citation.title } : {}),
      ...(candidate.provenance.citation?.sourceLabel ? { source_label: candidate.provenance.citation.sourceLabel } : {}),
      ...(candidate.provenance.citation?.conversationLabel
        ? { conversation_label: candidate.provenance.citation.conversationLabel }
        : {}),
      ...(candidate.provenance.citation?.authorLabel
        ? { author_label: candidate.provenance.citation.authorLabel }
        : {}),
      ...(candidate.provenance.citation?.parentLabel
        ? { parent_label: candidate.provenance.citation.parentLabel }
        : {}),
      ...(candidate.provenance.citation?.uri ? { uri: candidate.provenance.citation.uri } : {}),
      ...(candidate.provenance.citation?.authoredAt ? { authored_at: candidate.provenance.citation.authoredAt } : {}),
      ...(candidate.provenance.citation?.updatedAt ? { updated_at: candidate.provenance.citation.updatedAt } : {}),
      ...citationSpanFields(candidate.provenance),
    };
    const key = evidenceKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    evidence.push(entry);
  }
  return evidence;
}

/**
 * The unreadable matches appendUnreadableMatchedEvidence cites by name. A leg
 * may never have read them (prompt fitting left them out), but their names
 * are released beside the answer, so the manifest judges them on that layer.
 */
function unreadableMatchedReleaseInputs(detail: EvidencePackBuildDetail, releaseSecureContent: boolean): ReleaseInput[] {
  return unreadableMatchedCandidateIndexes(detail).flatMap((index) => {
    const candidate = detail.pack.candidates[index]!;
    if (isSecureSensitivity(candidate) && !releaseSecureContent) return [];
    const { chunkHashes: _hashes, ...input } = candidateReleaseInput(candidate, detail.candidateCorpusIds[index] ?? '');
    return [{ ...input, layer: 'names' as const }];
  });
}

function unreadableMatchedCandidateIndexes(detail: EvidencePackBuildDetail): number[] {
  if (!detail.pack.coverage.extractionGaps.some(isSourceExtractionGap)) return [];
  // Contents tiered Private are not unreadable: they are answered from their
  // Private copy, and a name-only copy adds nothing as evidence.
  const contentPrivate = new Set(detail.contentPrivateCandidateIndexes ?? []);
  return detail.pack.candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ index }) => !contentPrivate.has(index))
    .filter(({ candidate }) => candidate.provenance.sourceItem.family === 'file')
    .filter(({ candidate }) => {
      return candidate.chunks.length === 0
        && (candidate.tables?.length ?? 0) === 0
        && (candidate.facts?.length ?? 0) === 0;
    })
    .map(({ index }) => index);
}

function evidenceKey(evidence: SourceIndexAnswerEvidence): string {
  return [
    evidence.corpus_id,
    evidence.provider_item_id,
    evidence.provider_thread_id ?? '',
    evidence.provider_file_id ?? '',
  ].join(':');
}

function candidateIndexForCitation(citation: AnalystCitation, detail: EvidencePackBuildDetail): number {
  const byIdentity = detail.pack.candidates.findIndex(
    (candidate) => candidate.provenance === citation.provenance,
  );
  if (byIdentity !== -1) return byIdentity;
  const citationCorpusId = provenanceCorpusId(citation.provenance);
  const matches = detail.pack.candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) =>
      sourceItemsEqual(candidate.provenance.sourceItem, citation.provenance.sourceItem),
    );
  if (citationCorpusId) {
    const byCorpus = matches.filter(({ candidate, index }) =>
      (detail.candidateCorpusIds[index] ?? provenanceCorpusId(candidate.provenance)) === citationCorpusId,
    );
    return byCorpus.length === 1 ? byCorpus[0]!.index : -1;
  }
  return matches.length === 1 ? matches[0]!.index : -1;
}

function provenanceCorpusId(provenance: SourceIndexProvenance): string | undefined {
  return provenance.localIds?.corpus_id
    ?? provenance.localIds?.corpusId
    ?? provenance.providerIds?.corpus_id
    ?? provenance.providerIds?.corpusId;
}

function sourceItemsEqual(left: SourceItemIdentity, right: SourceItemIdentity): boolean {
  return left.family === right.family
    && left.provider === right.provider
    && left.accountScope === right.accountScope
    && left.providerItemId === right.providerItemId
    && left.providerThreadId === right.providerThreadId
    && left.providerConversationId === right.providerConversationId
    && left.providerFileId === right.providerFileId
    && left.providerEventId === right.providerEventId
    && left.localItemId === right.localItemId
    && left.sourceVersion === right.sourceVersion;
}

// --- Released evidence for an external analyst ------------------------------
// The retrieval-only path (ChatGPT on the owner's Mac, no local model): the
// same shared EvidencePack build the Analyst path runs, restricted to Public
// and Personal tiers, with every item passed through the same release gate
// the Analyst's answer passes, item by item. The calling assistant's own model
// then does the Analyst's job under the one generic instruction (answer from
// this evidence only, cite each claim, say what you could not find). No
// Analyst call, no per-question logic, no change to the EvidencePack contract:
// this is a new consumer of it (docs/CONTRACTS.md change log, 2026-10-01).

export interface ReleasedEvidenceItem extends SourceIndexAnswerEvidence {
  // The candidate's own chunks, bounded; absent for a matched item no reader
  // could open (it still counts as matched).
  excerpt?: string;
  // The release gate saw instruction-like text in this excerpt; it is data.
  source_instructions_flagged?: true;
}

export interface ReleasedEvidenceCoverage {
  searched_corpora: number;
  skipped_corpora: number;
  // Matched items Olympus tried and failed to read (no provider, no text).
  unreadable_items: number;
  // Matched items in folders the owner set to Names only: their names are
  // searchable and their contents are deliberately not read. Never folded
  // into unreadable_items.
  names_only_items: number;
  // Matched items whose name is Personal or Public but whose contents are
  // tiered Private: answered only by the Private lane. Never folded into
  // unreadable_items or names_only_items.
  content_private_items: number;
  partially_read_items: number;
  unclassified_items: number;
  // One note per source a search cut short (a lane out of time or its store
  // busy), naming it by corpus id: an unread lane is never a silently thinner
  // list. The answer path already names them (#1305); the search tool reads
  // this.
  cut_short?: string[];
  searched_during_startup?: true;
  // Breadth per family beyond the bounded selection (counts only).
  matches: Array<{ family: string; matched_items: number; in_evidence: number; at_least: boolean }>;
}

export interface ReleasedEvidenceResult {
  evidence: ReleasedEvidenceItem[];
  // Items the release gate held back (count only).
  withheld: number;
  coverage: ReleasedEvidenceCoverage;
}

const RELEASED_EXCERPT_MAX_CHARS = 1_500;

/**
 * Keeps only the items still Public or Personal now: one read of the current
 * tiers for every listed item. Private, Secrets, gone and unprovable items are
 * withheld (counted). A check that throws, or answers for the wrong number of
 * items, fails closed.
 */
async function recheckReleasedEvidence(
  evidence: readonly ReleasedEvidenceItem[],
  identities: readonly ReleaseInput[],
  check: ReleaseCheck,
): Promise<{ evidence: ReleasedEvidenceItem[]; withheld: number }> {
  if (evidence.length === 0) return { evidence: [], withheld: 0 };
  const verdicts = await evidenceTierVerdicts(identities, check);
  const kept: ReleasedEvidenceItem[] = [];
  evidence.forEach((item, index) => {
    const verdict = verdicts[index]!;
    if (!verdict.gone && (verdict.tier === 'public_or_personal' || verdict.tier === 'legacy')) kept.push(item);
  });
  return { evidence: kept, withheld: evidence.length - kept.length };
}

async function evidenceTierVerdicts(identities: readonly ReleaseInput[], check: ReleaseCheck): Promise<ReturnType<ReleaseCheck['inputs']>> {
  let verdicts: ReturnType<ReleaseCheck['inputs']>;
  try {
    verdicts = await (check.inputsOffThread?.(identities) ?? check.inputs(identities));
  } catch (error) {
    console.error(`[olympus:search] release_check_failed error_message=${JSON.stringify((error instanceof Error ? error.message : String(error)).slice(0, 200))}`);
    throw new OperationError('source_index_policy_violation', 'The current tiers could not be read.');
  }
  if (verdicts.length !== identities.length) {
    throw new OperationError('source_index_policy_violation', 'The tier check answered for the wrong number of items.');
  }
  return verdicts;
}

export async function searchReleasedEvidence(input: {
  lanes: (request: SourceIndexAnswerRequest) => AnalystAnswerLanes;
  question: string;
  maxResults?: number;
  maxCharsPerCandidate?: number;
  evidenceByteBudget?: number;
  laneTimeoutMs?: number;
  // Remote collection also checks each ancestor against the current owner scope.
  collectionCheck?: ReleaseCheck;
  /**
   * The current tiers, read once more after every item is read and right
   * before the result is returned: an item moved to Private or Secrets (or
   * gone) while the search ran is withheld, and so is one whose tier cannot
   * be proven. A check that cannot be read fails the whole search. Required:
   * without it no passage is proved read.
   */
  releaseCheck: ReleaseCheck;
}): Promise<ReleasedEvidenceResult> {
  const question = input.question.trim();
  if (!question) throw new OperationError('invalid_params', 'A question is required.');
  const maxResults = Math.max(1, Math.min(MAX_EVIDENCE_CANDIDATES, input.maxResults ?? DEFAULT_MAX_RESULTS));
  const request: SourceIndexAnswerRequest = {
    question,
    retrieval_mode: 'hybrid',
    include_internal: true,
    include_secure_local: false,
    include_secure_local_content: false,
    max_results: maxResults,
  };
  const lanes = input.lanes(request);
  const detail = await buildEvidencePackDetailed({
    question,
    maxResults,
    // Public and Personal only: Private never enters this pack.
    searchContext: { allowedTrustDomains: ['public_safe', 'internal'], allowCloudQueries: true },
    limitStops: lanes.limitStops ?? [],
    registry: lanes.registry,
    adapters: lanes.adapters,
    contentProviders: lanes.contentProviders,
    maxCharsPerCandidate: input.maxCharsPerCandidate ?? DEFAULT_MAX_CHARS_PER_CANDIDATE,
    evidenceByteBudget: input.evidenceByteBudget ?? DEFAULT_EVIDENCE_BYTE_BUDGET,
    ...(input.laneTimeoutMs !== undefined ? { laneTimeoutMs: input.laneTimeoutMs } : {}),
    ...(lanes.visibilityGate ? { visibilityGate: lanes.visibilityGate } : {}),
    ...(lanes.classificationCoverage ? { classificationCoverage: lanes.classificationCoverage } : {}),
  });
  assertEvidencePackModelEligible(detail.pack);
  if (input.releaseCheck) await evidenceTierVerdicts(releaseInputs(detail), input.releaseCheck);
  const remotePack = await checkedRemotePack(detail.pack, candidate => detail.candidateCorpusIds[detail.pack.candidates.indexOf(candidate)] ?? '', input.releaseCheck);
  const permittedCandidates = new Map(remotePack.pack.candidates.map(candidate => [candidate.provenance, candidate]));
  const evidence: ReleasedEvidenceItem[] = [];
  // Each listed item's identity, account included, for the final tier check.
  const identities: ReleaseInput[] = [];
  let withheld = remotePack.report.withheldPassages;
  const seen = new Set<string>();
  // A match whose name is Personal but whose contents are tiered Private is
  // answered from its Private copy (the private answer panel); here it would
  // be a name with nothing behind it. Its name is not hidden by this (names
  // may stay Personal): it is just not listed as evidence. It is still
  // counted in coverage.content_private_items.
  const contentPrivate = new Set(detail.contentPrivateCandidateIndexes ?? []);
  detail.pack.candidates.forEach((candidate, index) => {
    if (contentPrivate.has(index)) return;
    const permitted = permittedCandidates.get(candidate.provenance);
    if (!permitted) return;
    candidate = permitted;
    // Secure by domain or by tier (an S4 item in a Personal corpus) is
    // withheld like any Private item: counted, never listed.
    if (isSecureSensitivity(candidate)
      || (candidate.trustDomain !== 'public_safe' && candidate.trustDomain !== 'internal')) {
      withheld += 1;
      return;
    }
    const corpusId = detail.candidateCorpusIds[index] ?? 'unknown';
    const item = candidate.provenance.sourceItem;
    const key = `${corpusId}:${item.providerItemId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const excerpt = candidate.chunks.join('\n…\n').trim().slice(0, RELEASED_EXCERPT_MAX_CHARS);
    const cite = candidate.provenance.citation;
    const fact = createStructuredEvidenceFact({
      factId: `evidence-${index + 1}`,
      claim: excerpt || cite?.title || item.providerItemId,
      sourceProvenance: [candidate.provenance],
      sensitivity: buildSourceSensitivity({ trustTier: candidate.trustTier, trustDomain: candidate.trustDomain }),
      confidence: 'medium',
      extractionKind: excerpt ? 'quoted_fact' : 'metadata',
    });
    const decision = evaluateReleaseGate({
      facts: [fact],
      draftAnswer: excerpt,
      destination: 'calling_agent',
      action: 'answer',
      caller: 'worker',
    });
    if (decision.decision !== 'allow') {
      withheld += 1;
      return;
    }
    identities.push({ ...candidateReleaseInput(candidate, corpusId), ...(excerpt ? { releasedTextDigest: releasedTextDigest(excerpt) } : {}) });
    evidence.push(withoutSecretLikeLabels({
      corpus_id: corpusId,
      trust_domain: candidate.trustDomain,
      family: item.family,
      provider: item.provider,
      ...(item.accountScope ? { account_scope: item.accountScope } : {}),
      provider_item_id: item.providerItemId,
      local_item_id: item.localItemId,
      // The same identity the release manifest names (a chat message's
      // conversation included), so the owner's list of what each AI app
      // received can point at exactly this item (core/app-release-capture.ts).
      ...(item.providerConversationId ? { provider_conversation_id: item.providerConversationId } : {}),
      ...(cite?.title ? { title: cite.title } : {}),
      ...(cite?.sourceLabel ? { source_label: cite.sourceLabel } : {}),
      ...(item.family === 'chat' && cite?.conversationLabel ? { conversation_label: cite.conversationLabel } : {}),
      ...(item.family === 'chat' && cite?.authorLabel ? { author_label: cite.authorLabel } : {}),
      ...(cite?.uri ? { uri: cite.uri } : {}),
      ...(cite?.authoredAt ? { authored_at: cite.authoredAt } : {}),
      ...(cite?.updatedAt ? { updated_at: cite.updatedAt } : {}),
      ...(excerpt ? { excerpt } : {}),
      ...(fact.sourceInstructionFlags.length > 0 ? { source_instructions_flagged: true as const } : {}),
    }));
  });
  const collectionCheck = input.collectionCheck ?? input.releaseCheck;
  const released = collectionCheck ? await recheckReleasedEvidence(evidence, identities, collectionCheck) : { evidence, withheld: 0 };
  recordReleaseManifest({
    inputs: identities.filter((_, index) => released.evidence.includes(evidence[index]!)),
    constraints: { secureDerivativeDefault: 'approval', includeSecureLocalContent: false },
  });
  withheld += released.withheld;
  const coverage = detail.pack.coverage;
  const cutShort = partialSearchCoverageNotes(coverage, { includeKeywordPrep: released.evidence.length === 0 });
  const heldPassages = chunkCoverageNote(remotePack.report);
  if (heldPassages) cutShort.push(heldPassages);
  return {
    evidence: released.evidence,
    withheld,
    coverage: {
      searched_corpora: coverage.searchedCorpora.length,
      skipped_corpora: detail.skippedCorpora.filter((skip) => skip.trustDomain !== 'secure_local').length,
      unreadable_items: (detail.unreadCandidates ?? 0)
        + (detail.policyDeniedCandidates ?? 0)
        + (detail.corpusReadabilityGaps ?? []).reduce((sum, gap) => sum + gap.unreadDocuments, 0),
      names_only_items: detail.namesOnlyCandidateIndexes?.length ?? 0,
      content_private_items: detail.contentPrivateCandidateIndexes?.length ?? 0,
      partially_read_items: (detail.corpusReadabilityGaps ?? []).reduce((sum, gap) => sum + gap.partialDocuments, 0),
      unclassified_items: (detail.classificationCoverage ?? []).reduce((sum, note) => sum + note.pendingClassificationItems, 0),
      ...(cutShort.length > 0 ? { cut_short: cutShort } : {}),
      ...(coverage.extractionGaps.includes(STARTUP_SEARCH_GAP) ? { searched_during_startup: true } : {}),
      matches: (coverage.matchCounts ?? []).map((count) => ({
        family: count.family,
        matched_items: count.matchedItems,
        in_evidence: count.inEvidence,
        at_least: count.atLeast,
      })),
    },
  };
}

// --- Private evidence for the private answer panel -------------------------
// The ChatGPT private answer panel (workers/chatgpt/private-answer-jobs.ts):
// the same shared EvidencePack build, restricted to Private (secure_local)
// items, so each matched item arrives with its own bounded, query-relevant
// passages read from the local store. Nothing here is released: the
// candidates go only to the built-in private model on this computer, and only
// their count leaves the engine. No Analyst call, no per-question logic.

export interface PrivateEvidenceResult {
  // Location-only Secret match; no metadata leaves this function.
  secretMatch?: true;
  searchedDuringStartup?: true;
  // Private items the bounded search matched, readable or not.
  matched: number;
  // Every matched Private candidate, with whatever passages its store could
  // read (an empty `chunks` means unreadable; the consumer must not answer
  // from its title alone), then, when anything matched, the nearest Private
  // items in meaning the search did not return (privateNeighbours: not
  // matches, not counted). Each names the Private corpus it came from, so
  // readPrivateEvidenceItem can read it again in depth.
  candidates: PrivateEvidenceCandidate[];
}

export type PrivateEvidenceCandidate = EvidenceCandidate & {
  corpusId: string;
  // A nearest neighbour the search did not return (privateNeighbours), not a match.
  neighbour?: true;
};

const PRIVATE_EVIDENCE_MAX_RESULTS = 12;
const PRIVATE_DEPTH_MAX_PASSAGES = 24;
const PRIVATE_EVIDENCE_BYTE_BUDGET = 20_000;
// At most as many neighbours as the panel reads items (PANEL_ANSWER_LIMITS
// maxItems). On the owner's blind sets (2026-10-10) four found every answer
// that twelve did, and read fewer items for questions nothing answers.
const PRIVATE_NEIGHBOURS_MAX = 4;

export async function searchPrivateEvidence(input: {
  lanes: (request: SourceIndexAnswerRequest, mode?: 'private_search') => AnalystAnswerLanes;
  question: string;
  // Claim refresh only: the job's original Private match identities.
  originalMatches?: readonly Readonly<Record<string, unknown>>[];
  maxResults?: number;
  maxCharsPerCandidate?: number;
  evidenceByteBudget?: number;
  laneTimeoutMs?: number;
}): Promise<PrivateEvidenceResult> {
  return withPriorityQueryEmbedding(async () => {
  const question = input.question.trim();
  if (!question) throw new OperationError('invalid_params', 'A question is required.');
  const maxResults = Math.max(1, Math.min(MAX_EVIDENCE_CANDIDATES, input.maxResults ?? PRIVATE_EVIDENCE_MAX_RESULTS));
  const request: SourceIndexAnswerRequest = {
    question,
    retrieval_mode: 'hybrid',
    include_internal: Boolean(input.originalMatches?.length),
    include_secure_local: true,
    include_secure_local_content: true,
    max_results: maxResults,
  };
  const lanes = input.lanes(request, 'private_search');
  let secretMatch = false;
  let searchedDuringStartup = false;
  const build = async (adapters: SourceIndexRouterAdapterMap): Promise<PrivateEvidenceCandidate[]> => {
    const detail = await buildEvidencePackDetailed({
      question,
      maxResults,
      // Private only, and no query leaves this computer. Recency lanes run only
      // when a Private store actually matched lexically or semantically, so
      // recency-capable stores never fabricate a Private match on their own.
      searchContext: { allowedTrustDomains: ['secure_local'], allowCloudQueries: false, requireRelevanceForRecency: true },
      limitStops: lanes.limitStops ?? [],
      registry: lanes.registry,
      adapters,
      contentProviders: lanes.contentProviders,
      ...(lanes.secretLocations ? { secretLocations: lanes.secretLocations } : {}),
      maxCharsPerCandidate: input.maxCharsPerCandidate ?? DEFAULT_MAX_CHARS_PER_CANDIDATE,
      evidenceByteBudget: input.evidenceByteBudget ?? PRIVATE_EVIDENCE_BYTE_BUDGET,
      ...(input.laneTimeoutMs !== undefined ? { laneTimeoutMs: input.laneTimeoutMs } : {}),
      ...(lanes.visibilityGate ? { visibilityGate: lanes.visibilityGate } : {}),
    });
    secretMatch ||= (detail.secretLocations?.length ?? 0) > 0;
    searchedDuringStartup ||= detail.pack.coverage.extractionGaps.includes(STARTUP_SEARCH_GAP);
    assertEvidencePackModelEligible(detail.pack);
    return detail.pack.candidates
      .map((candidate, index) => ({ ...candidate, corpusId: detail.candidateCorpusIds[index] ?? '' }))
      .filter((candidate) => candidate.trustDomain === 'secure_local' && candidate.corpusId !== '');
  };
  // As probePrivateMatch does, no search waits on the local model's keyword translation (keyword-expansion.ts:
  // up to 20 s on a busy or CPU-only computer, past the ChatGPT probe's deadline, so its panel never showed)
  // unless nothing matched and the translation could still find something.
  const translation: CachedKeywordExpansion = { missing: false };
  let matches = await withCachedKeywordExpansion(translation, () => build(lanes.adapters));
  // Rehydrate only original matches in their current lower-tier stores. This
  // is identity lookup, never a Personal/Public search or cloud query. It runs
  // before the translation retry, so a lowered match never waits behind one.
  const lowered: PrivateEvidenceCandidate[] = [];
  const selectedItems: SelectedEvidenceItem[] = [];
  for (const item of input.originalMatches ?? []) {
    const provenance = item.provenance as SourceIndexProvenance | undefined;
    if (item.trustDomain !== 'secure_local' || item.neighbour === true || !provenance?.sourceItem?.localItemId) continue;
    for (const corpus of lanes.registry.list()) {
      if (corpus.trustDomain !== 'internal' && corpus.trustDomain !== 'public_safe') continue;
      if (lanes.adapters[corpus.corpusId]?.selectedItemServable?.(provenance.sourceItem) !== true) continue;
      selectedItems.push({ corpusId: corpus.corpusId, sourceItem: provenance.sourceItem,
        ...(provenance.citation ? { citation: provenance.citation } : {}),
      });
    }
  }
  if (selectedItems.length > 0) {
    // Same cached-only scope: an identity lookup never waits on a new translation.
    const detail = await withCachedKeywordExpansion(translation, () => buildEvidencePackDetailed({
      question, maxResults, selectedItems,
      searchContext: { allowedTrustDomains: ['internal', 'public_safe'], allowCloudQueries: false },
      limitStops: lanes.limitStops ?? [],
      registry: lanes.registry, adapters: lanes.adapters, contentProviders: lanes.contentProviders,
      maxCharsPerCandidate: input.maxCharsPerCandidate ?? DEFAULT_MAX_CHARS_PER_CANDIDATE,
      evidenceByteBudget: input.evidenceByteBudget ?? PRIVATE_EVIDENCE_BYTE_BUDGET,
    }));
    assertEvidencePackModelEligible(detail.pack);
    lowered.push(...detail.pack.candidates
      .map((candidate, index) => ({ ...candidate, corpusId: detail.candidateCorpusIds[index] ?? '' }))
      .filter(candidate => (candidate.trustDomain === 'internal' || candidate.trustDomain === 'public_safe')
        && candidate.corpusId !== '' && candidate.chunks.length > 0));
  }
  if (matches.length === 0 && lowered.length === 0 && !secretMatch && translation.missing) matches = await build(lanes.adapters);
  matches.push(...lowered);
  // Only a question that matched gets neighbours: the count (what leaves this
  // computer) and whether there is a panel at all stay the matches' alone.
  if (matches.length === 0) return { matched: secretMatch ? 1 : 0, candidates: [], ...(secretMatch ? { secretMatch: true } : {}), ...(searchedDuringStartup ? { searchedDuringStartup: true } : {}) };
  // Neighbour hydration selects passages too. Keep it in the same cached-only
  // scope, so a match never queues a translation behind a running analysis.
  const neighbours = matches.some(candidate => candidate.trustDomain === 'secure_local')
    ? await withCachedKeywordExpansion(translation, () => privateNeighbours(lanes.adapters, build, matches))
    : [];
  return { matched: matches.length, candidates: [...matches, ...neighbours], ...(secretMatch ? { secretMatch: true } : {}), ...(searchedDuringStartup ? { searchedDuringStartup: true } : {}) };
  });
}

/**
 * The nearest Private items in meaning that the search did not return, after
 * the matches: candidates for the panel's own ranking (it reads only the few
 * most relevant, private-answer-model.ts), never matches. The vector lane's
 * relevance bar decides whether a question matches; against an item written
 * in another language, a short question can sit just under it, so the item
 * that answers it was found by neither lane (2026-10-10: ChatGPT's "Letter of
 * Intent notary" never reached a Spanish letter of intent, whose nearest
 * versions all scored 0.70-0.725 under a 0.73 bar). The panel reads a
 * neighbour only when it outranks every match by its own relevance
 * (private-answer-model.ts panelSelection), so a neighbour that is merely
 * nearby never crowds the answer. Best effort: a failure keeps the matches
 * alone.
 */
async function privateNeighbours(
  adapters: SourceIndexRouterAdapterMap,
  build: (adapters: SourceIndexRouterAdapterMap) => Promise<PrivateEvidenceCandidate[]>,
  matches: readonly PrivateEvidenceCandidate[],
): Promise<PrivateEvidenceCandidate[]> {
  const neighbourAdapters: Record<string, SourceIndexCorpusSearchAdapter> = {};
  for (const [corpusId, adapter] of Object.entries(adapters)) {
    const neighbours = adapter?.semanticNeighbours;
    if (neighbours) neighbourAdapters[corpusId] = (request) => neighbours(request);
  }
  if (Object.keys(neighbourAdapters).length === 0) return [];
  const key = (candidate: PrivateEvidenceCandidate) =>
    `${candidate.corpusId}\u0000${candidate.provenance.sourceItem?.localItemId ?? ''}`;
  const seen = new Set(matches.map(key));
  try {
    return (await build(neighbourAdapters)).filter((candidate) => {
      if (!candidate.provenance.sourceItem?.localItemId || seen.has(key(candidate))) return false;
      seen.add(key(candidate));
      return true;
    }).slice(0, PRIVATE_NEIGHBOURS_MAX).map((candidate) => ({ ...candidate, neighbour: true as const }));
  } catch {
    return [];
  }
}

/**
 * Whether anything Private matches a request, for a remote agent's answer
 * that left Private out (the owner's policy, an approval it needs, or an
 * unavailable private route): see core/remote-private-part.ts. Metadata only,
 * under the request's own selectors (corpora, query, and the account and
 * filters its scoped lanes apply), restricted to Private (secure_local)
 * corpora:
 * - a search runs through each adapter's metadataMatches (router.ts), which
 *   reads no item text, then the tier visibility gate;
 * - selected items are resolved through each adapter's selectedItemServable
 *   (the item is that corpus's live item, in scope, with its content served
 *   at its current tier), then the same gate; a caller-supplied identity
 *   alone never matches.
 * The retrieval mode is the request's effective one, as the answer handler
 * resolves it: hybrid unless the request pinned keyword.
 * No content provider is used, nothing reaches a model and no query leaves
 * this computer. `unknown` when a Private corpus in scope was not checked
 * (no adapter that the lanes did not exclude on purpose, an adapter that
 * cannot match without reading text, a lane timeout, or a semantic lane that
 * should have run and did not) and nothing matched elsewhere, and on a
 * timeout or any failure. A caller must never treat
 * `unknown` as a match. The verdict goes only to the local waiting record.
 */
export async function probePrivateMatch(input: {
  lanes: (request: SourceIndexAnswerRequest, mode?: 'private_search') => AnalystAnswerLanes;
  request: SourceIndexAnswerRequest;
  timeoutMs: number;
  distinguishSecret?: boolean;
}): Promise<'match' | 'secret_match' | 'no_match' | 'unknown'> {
  const question = typeof input.request.question === 'string' ? input.request.question.trim() : '';
  if (!question) return 'no_match';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async (): Promise<'match' | 'secret_match' | 'no_match' | 'unknown'> => {
    const request: SourceIndexAnswerRequest = {
      ...input.request,
      question,
      // The answer's own effective mode: hybrid unless the request pinned one.
      retrieval_mode: input.request.retrieval_mode ?? 'hybrid',
      include_internal: false,
      include_secure_local: true,
      include_secure_local_content: false,
    };
    const lanes = input.lanes(request, 'private_search');
    const corpusIds = expandSourceAnswerCorpusIds(
      sourceAnswerCorpusIds(request),
      lanes.registry,
      ['secure_local'],
      lanes.tierSiblings,
    );
    const excluded = lanes.excludedCorpusIds ?? new Set<string>();
    const gate = (hits: SourceIndexRoutedSearchHit[]) => lanes.visibilityGate ? applySourceIndexVisibilityGate(lanes.visibilityGate, hits) : Promise.resolve(hits);
    if (request.selected_items?.length) {
      let unchecked = false;
      const hits: SourceIndexRoutedSearchHit[] = [];
      for (const selected of selectedEvidenceItemsFromRequest(request)) {
        const corpus = lanes.registry.get(selected.corpusId);
        if (!corpus || corpus.trustDomain !== 'secure_local') continue;
        if (corpusIds && !corpusIds.includes(corpus.corpusId)) continue;
        const adapter = lanes.adapters[corpus.corpusId];
        if (!adapter) {
          if (!excluded.has(corpus.corpusId)) unchecked = true;
          continue;
        }
        if (!adapter.selectedItemServable) {
          unchecked = true;
          continue;
        }
        if (!adapter.selectedItemServable(selected.sourceItem)) continue;
        hits.push({
          corpusId: corpus.corpusId,
          trustDomain: corpus.trustDomain,
          sourceItem: selected.sourceItem,
          provenance: { sourceItem: selected.sourceItem },
          score: 1,
          rawExposed: false,
        });
      }
      if (hits.length > 0 && (await gate(hits)).length > 0) return 'match';
      return unchecked ? 'unknown' : 'no_match';
    }
    const search = (context: { lexicalOnly?: boolean }) => routeSourceIndexSearch({
      registry: lanes.registry,
      adapters: lanes.adapters,
      request: {
        query: request.query?.trim() || question,
        maxResults: PRIVATE_EVIDENCE_MAX_RESULTS,
        context: {
          allowedTrustDomains: ['secure_local'],
          allowCloudQueries: false,
          metadataOnly: true,
          requireRelevanceForRecency: true,
          ...context,
          ...(corpusIds ? { allowedCorpusIds: corpusIds } : {}),
        },
        ...(corpusIds ? { corpusIds } : {}),
      },
      ...(lanes.visibilityGate ? { visibilityGate: lanes.visibilityGate } : {}),
      laneTimeoutMs: input.timeoutMs,
    });
    const matched = (result: Awaited<ReturnType<typeof search>>) => result.hits.some((hit) => hit.trustDomain === 'secure_local');
    // A match is the one verdict a first, cheaper stage can give, so the stages
    // go from the cheapest, and none waits on the local model. The model is
    // busy with the sniffer or an answer, or slow on a CPU-only computer, and
    // this probe has a few seconds: a question's keyword translation (the model
    // asked once per new wording, keyword-expansion.ts) is used only when it is
    // already finished.
    // 1. The words alone: no question is embedded.
    // 2. The words and the meaning, as the answer searches.
    // 3. Only when the model's translation could still change the answer: the
    //    full match, which waits for it as long as the bound allows.
    const translation: CachedKeywordExpansion = { missing: false };
    const secretVerdict = (routed: Awaited<ReturnType<typeof search>>) => {
      try {
        return (lanes.secretLocations?.(question, routed.searchedCorpora) ?? []).length > 0;
      } catch { return false; }
    };
    if (request.retrieval_mode === 'hybrid') {
      const lexical = await withCachedKeywordExpansion(translation, () => search({ lexicalOnly: true }));
      if (secretVerdict(lexical)) return input.distinguishSecret ? 'secret_match' : 'match';
      if (matched(lexical)) return 'match';
    }
    let routed = await withCachedKeywordExpansion(translation, () => search({}));
    if (secretVerdict(routed)) return input.distinguishSecret ? 'secret_match' : 'match';
    if (matched(routed)) return 'match';
    if (translation.missing) {
      routed = await search({});
      if (secretVerdict(routed)) return input.distinguishSecret ? 'secret_match' : 'match';
      if (matched(routed)) return 'match';
    }
    // A Private corpus in scope that was not searched, or searched with a lane
    // that should have run and did not, is not a "no".
    const unchecked = (routed.incompleteCorpora?.length ?? 0) > 0
      || routed.skippedCorpora.some((skip) => skip.trustDomain === 'secure_local' && (
        skip.reason === 'lane_timeout'
        || skip.reason === 'metadata_search_unsupported'
        || (skip.reason === 'no_adapter' && !excluded.has(skip.corpusId))
      ));
    return unchecked ? 'unknown' : 'no_match';
  };
  try {
    return await Promise.race([
      withPriorityQueryEmbedding(run),
      new Promise<'unknown'>((resolve) => {
        timer = setTimeout(() => resolve('unknown'), input.timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return 'unknown';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Recheck every source identity under the request's current scope before model dispatch.
export async function guardSourceAnswerEvidence(input: {
  lanes: (request: SourceIndexAnswerRequest) => AnalystAnswerLanes;
  request: SourceIndexAnswerRequest;
  pack: EvidencePack;
  corpusIds: readonly string[];
}): Promise<void> {
  const lanes = input.lanes(input.request);
  for (const [index, candidate] of input.pack.candidates.entries()) {
    const corpusId = input.corpusIds[index];
    const adapter = corpusId ? lanes.adapters[corpusId] : undefined;
    const provider = corpusId ? lanes.contentProviders[corpusId] as
      (LocalContentProvider & { contentServable?: (request: { provenance: SourceIndexProvenance; trustDomain: SourceTrustDomain }) => boolean }) | undefined : undefined;
    let allowed = Boolean(corpusId && lanes.registry.get(corpusId)?.trustDomain === candidate.trustDomain && adapter && provider);
    const hasContent = Boolean(candidate.chunks.length || candidate.tables?.length || candidate.facts?.length);
    if (allowed && hasContent && adapter?.selectedItemServable) allowed = adapter.selectedItemServable(candidate.provenance.sourceItem);
    // Metadata-only candidates remain usable, but their identity must still be
    // visible under current tiers. Content-bearing candidates need content scope.
    if (allowed) {
      if (hasContent && provider?.contentServable) {
        allowed = provider.contentServable({ provenance: candidate.provenance, trustDomain: candidate.trustDomain });
      } else {
        const content = await provider?.fetchLocalContent({ provenance: candidate.provenance, trustDomain: candidate.trustDomain, maxChars: 1 });
        allowed = Boolean(content && (!hasContent || (!content.namesOnly && !content.contentPrivate && content.chunks.length))
          && content.sensitivity.trustDomain === candidate.trustDomain
          && content.sensitivity.trustTier === candidate.trustTier);
      }
    }
    if (!allowed) throw new OperationError('source_index_policy_violation', 'Source evidence is no longer allowed.', 'Ask again under the current source policy.');
  }
}

// Lower-tier admission is minted only by a private job for its original matches.
function privateEvidenceDomain(item: Readonly<Record<string, unknown>>): SourceTrustDomain | undefined {
  if (item.trustDomain === 'secure_local') return 'secure_local';
  if (item.privateAnswerOriginalMatch === true && (item.trustDomain === 'internal' || item.trustDomain === 'public_safe')) return item.trustDomain;
  return undefined;
}

/**
 * Whether each Private evidence item may be read by a model right now: the
 * private answer panel's eligibility guard, asked immediately before every
 * model submission and before an answer is sealed or released. Per item, from
 * live state only (no search, no cache): the item's corpus is still a
 * registered Private corpus (or a lower-tier corpus for a job's marked
 * original match), and its store's content provider
 * would serve its CONTENT now under the owner's current read scope. For a
 * connector store that is `contentServable` (connector-store/local-index.ts):
 * the scope filters, then the item row, a chunk-existence read and one
 * tier-ledger read (the item exists and is not tombstoned, its stored tier is
 * a known tier below S5, no metadata-only owner rule covers its path, it
 * still has stored text, and this store's copy is current WITH the content
 * layer, so a move to Secrets, or a copy that serves only names, refuses
 * it); no chunk text is loaded. Lanes
 * are built per call, so scope and registry are current. A provider without
 * that check is asked for the content itself and must return text. Owner
 * tier rules (always Secret / always Private) are applied by the
 * classification sweep, not here (see
 * docs/design/chatgpt-plugin.md). Fails closed: an error, a missing corpus or
 * provider, or an item without its store identity is not eligible. No query
 * is passed, so no embedding is computed.
 */
export async function checkPrivateEvidenceItems(input: {
  lanes: (request: SourceIndexAnswerRequest) => AnalystAnswerLanes;
  items: readonly Readonly<Record<string, unknown>>[];
}): Promise<boolean[]> {
  if (input.items.length === 0) return [];
  let lanes: AnalystAnswerLanes;
  try {
    lanes = input.lanes({
      question: 'eligibility',
      retrieval_mode: 'keyword',
      include_internal: input.items.some(item => item.privateAnswerOriginalMatch === true),
      include_secure_local: true,
      include_secure_local_content: true,
    });
  } catch {
    return input.items.map(() => false);
  }
  return Promise.all(input.items.map(async (item) => {
    try {
      const corpusId = typeof item.corpusId === 'string' ? item.corpusId : undefined;
      const provenance = item.provenance as SourceIndexProvenance | undefined;
      const trustDomain = privateEvidenceDomain(item);
      if (!corpusId || !provenance?.sourceItem?.localItemId || !trustDomain) return false;
      if (lanes.registry.get(corpusId)?.trustDomain !== trustDomain) return false;
      const provider = lanes.contentProviders[corpusId] as
        | (LocalContentProvider & { contentServable?: (request: { provenance: SourceIndexProvenance; trustDomain: SourceTrustDomain }) => boolean })
        | undefined;
      if (!provider) return false;
      if (typeof provider.contentServable === 'function') {
        return provider.contentServable({ provenance, trustDomain }) === true;
      }
      const content = await provider.fetchLocalContent({ provenance, trustDomain, maxChars: 1 });
      if (!content || content.namesOnly || content.contentPrivate || content.chunks.length === 0) return false;
      if (content.sensitivity.trustDomain !== trustDomain) return false;
      assertModelTrustTierAllowed(content.sensitivity.trustTier);
      return true;
    } catch {
      return false;
    }
  }));
}

/**
 * One Private evidence item's own text, read again from its local store with
 * a larger budget: the whole item when it fits `maxChars`, else its passages
 * most relevant to `question` (the store's own selection, the same as at
 * search time). The private answer panel reads an item that clearly leads in
 * depth through this. Private corpora, or a lower-tier corpus for a job's
 * marked original match, through the same content provider, so the store's tier visibility applies as at search time;
 * undefined when the item is not readable there.
 */
export async function readPrivateEvidenceItem(input: {
  lanes: (request: SourceIndexAnswerRequest, mode?: 'private_search') => AnalystAnswerLanes;
  item: Readonly<Record<string, unknown>>;
  question: string;
  maxChars: number;
}): Promise<readonly string[] | undefined> {
  const corpusId = typeof input.item.corpusId === 'string' ? input.item.corpusId : undefined;
  const provenance = input.item.provenance as SourceIndexProvenance | undefined;
  const trustDomain = privateEvidenceDomain(input.item);
  if (!corpusId || !provenance?.sourceItem || !trustDomain) return undefined;
  // A private search: query embeddings only from providers approved for Private.
  const lanes = input.lanes({
    question: input.question,
    retrieval_mode: 'hybrid',
    include_internal: input.item.privateAnswerOriginalMatch === true,
    include_secure_local: true,
    include_secure_local_content: true,
  }, 'private_search');
  if (lanes.registry.get(corpusId)?.trustDomain !== trustDomain) return undefined;
  const provider = lanes.contentProviders[corpusId];
  if (!provider) return undefined;
  // The search that found this item already translated the question's
  // keywords. Re-reading it never waits on the local model for them: that wait
  // shared the model's one slot, reported its progress to nobody, and the
  // private answer's no-progress clock stopped the answer before its model
  // call (1.5 test-mac canary, 24 Nov 2026). A finished translation is used; a
  // missing one only changes which passages lead.
  const content = await withCachedKeywordExpansion({ missing: false }, () => provider.fetchLocalContent({
    provenance,
    trustDomain,
    maxChars: Math.max(1, Math.floor(input.maxChars)),
    query: input.question,
    // In depth: as many of the item's passages as the budget holds.
    maxPassages: PRIVATE_DEPTH_MAX_PASSAGES,
  }));
  if (!content || content.namesOnly || content.contentPrivate) return undefined;
  return content.chunks;
}
