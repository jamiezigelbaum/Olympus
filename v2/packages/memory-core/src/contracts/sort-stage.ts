// SortStage contract (Plan 3.2, 4.2, R24, P19a, L0 Amendment 2).

import type { Limits } from '../limits.ts';
import type { MediaKind } from '../types.ts';
import type { ModelRouter, SortVerdictLevel } from './model-provider.ts';

export interface SortStageItem {
  readonly item_id: string;
  readonly body_hash: string;
  readonly title: string | null;
  readonly body_text: string;
  readonly source?: string;
  readonly media_kind?: MediaKind;
  readonly metadata_summary?: string;
}

export interface SortStageOptions {
  readonly signal?: AbortSignal;
  readonly policy_prompt?: string;
}

export interface SortStageVerdict {
  readonly item_id: string;
  readonly judged_hash: string;
  readonly level: SortVerdictLevel;
  readonly judge_version: string;
  readonly model: string;
  readonly reason: string;
  readonly uncertain?: boolean;
  readonly windows_evaluated?: number;
}

export type SortStageUndecidedKind = 'missing' | 'bad_output';

export interface SortStageUndecided {
  readonly item_id: string;
  readonly judged_hash: string;
  readonly kind: SortStageUndecidedKind;
}

export interface SortStageResult {
  readonly verdicts: readonly SortStageVerdict[];
  readonly undecided: readonly SortStageUndecided[];
}

export interface SortStage {
  sort(items: readonly SortStageItem[], options?: SortStageOptions): Promise<SortStageResult>;
}

export interface SortStageDeps {
  readonly models: ModelRouter;
  readonly limits: Limits;
  readonly getPolicyPrompt: () => string | Promise<string>;
}

export type CreateSortStage = (deps: SortStageDeps) => SortStage;
