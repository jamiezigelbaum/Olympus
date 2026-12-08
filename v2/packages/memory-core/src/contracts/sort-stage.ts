// SortStage contract (Plan 3.2, 4.2, R24, P19a, L0 Amendment 2).
// Interfaces only. Implemented by lane L13 (`olympus/src/privacy/`).
//
// Security boundary:
// - SortStage takes NO ReadScope and holds NO Store reference.
// - The queue reads pending items with the one gate-minted elevated ReadScope, hands
//   item text + body_hash to SortStage.sort(), and writes each returned verdict itself
//   through Store.recordJudgeVerdict() with the hash it read.
// - Whole-item windowing (highest window tier wins), batching/dedup, and
//   "uncertain / unparseable stays Secure (10)" (P19a) belong to SortStage.

import type { Limits } from '../limits.ts';
import type { MediaKind } from '../types.ts';
import type { ModelRouter, SortVerdictLevel } from './model-provider.ts';

/** Single pending item handed from the queue to SortStage (no scope, no store handle). */
export interface SortStageItem {
  readonly item_id: string;
  /** Exact body_hash read by the queue; echoed in SortStageVerdict.judged_hash for hash-checked writes. */
  readonly body_hash: string;
  readonly title: string | null;
  readonly body_text: string;
  readonly source?: string;
  readonly media_kind?: MediaKind;
  /** Optional content-safe metadata context (sender display name, conversation/folder title, etc.). */
  readonly metadata_summary?: string;
}

export interface SortStageOptions {
  /** AbortSignal for interactive preemption (P12, M0 test 5) or graceful queue shutdown. */
  readonly signal?: AbortSignal;
  /** Optional policy prompt override; defaults to deps.getPolicyPrompt(). */
  readonly policy_prompt?: string;
}

/**
 * Whole-item judge verdict returned by SortStage.
 * Carries every field required for the queue to call `Store.recordJudgeVerdict(...)`.
 */
export interface SortStageVerdict {
  readonly item_id: string;
  readonly judged_hash: string;
  readonly level: SortVerdictLevel;
  readonly judge_version: string;
  readonly model: string;
  readonly reason: string;
  /** True when the model response was missing, undecided, or malformed and fell back to Secure (P19a). */
  readonly uncertain?: boolean;
  /** Number of windows evaluated across the item's full body_text (1 for short items, > 1 for windowed items). */
  readonly windows_evaluated?: number;
}

/**
 * Pure classification stage over plain item text.
 * - Rejects with `ModelCallError(kind: 'cancelled')` when aborted so the queue re-queues without failing.
 * - Rejects with retryable `ModelCallError` (`unavailable`, `stalled`, `cap_reached`, `provider_error`)
 *   so the queue applies backoff and parks persistent failures at `WORK_MAX_ATTEMPTS`.
 * - Holds undecided, missing, or malformed model outputs (`bad_output`) at Secure (`LEVEL_SECURE`).
 */
export interface SortStage {
  sort(
    items: readonly SortStageItem[],
    options?: SortStageOptions,
  ): Promise<readonly SortStageVerdict[]>;
}

/** Dependency injection shape for composing SortStage (no Store, no ReadScope, no singletons). */
export interface SortStageDeps {
  readonly models: ModelRouter;
  readonly limits: Limits;
  /** Reads the owner's current plain-English "what to keep Secure" policy prompt. */
  readonly getPolicyPrompt: () => string | Promise<string>;
}

export type CreateSortStage = (deps: SortStageDeps) => SortStage;
