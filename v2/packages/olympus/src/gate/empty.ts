// Empty non-owner responses and approval-held manage response builders (Amendment 11).

import type {
  AnswerResult,
  ApprovalPromptRef,
  ListInput,
  ListResult,
  SearchResult,
  VerbOutcome,
} from '@olympus/memory-core';
import type { ManageOperation, ManageResult } from '../engine/api-types.ts';

export function emptyListResult(input: ListInput): VerbOutcome<ListResult> {
  const kind = input.kind ?? 'items';
  return {
    status: 'done',
    kind,
    items: kind === 'items' ? [] : undefined,
    conversations: kind === 'conversations' ? [] : undefined,
    folders: kind === 'folders' ? [] : undefined,
    counts: kind === 'count' ? [] : undefined,
    total_matching: 0,
    exact_count: kind === 'count' ? 0 : undefined,
    next_cursor: null,
  };
}

export function emptySearchResult(): VerbOutcome<SearchResult> {
  return {
    status: 'done',
    hits: [],
    total_matching: 0,
    facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
    pool_capped: false,
  };
}

export function emptyAnswerResult(): VerbOutcome<AnswerResult> {
  return {
    status: 'done',
    answer: '',
    citations: [],
    coverage: {
      searched_sources: [],
      items_considered: 0,
      pending_extract_count: 0,
      pending_judge_count: 0,
      parked_failure_count: 0,
      unreadable_count: 0,
      partial_extract_count: 0,
      names_only_count: 0,
      stale_accounts: [],
    },
    model_used: 'none',
    secure: false,
  };
}

export function emptyManageResult(
  action: ManageOperation['action'],
  summary: string,
  approval?: ApprovalPromptRef,
): VerbOutcome<ManageResult> {
  if (action === 'status') {
    return {
      status: 'done',
      action: 'status',
      summary,
      data: {
        engine_version: '2.0.0',
        uptime_ms: 0,
        summary_line: summary,
        sources: [],
        needs_you: [],
        in_progress: {
          extracting: 0,
          judging: 0,
          embedding: 0,
          downloading_models: 0,
          estimated_remaining_ms: null,
        },
        spending: [],
        models: [],
        limits: [],
      },
    };
  }
  if (action === 'doctor') {
    return { status: 'done', action: 'doctor', summary, checks: [], passkeys: [] };
  }
  if (action === 'models') {
    return {
      status: 'done',
      action: 'models',
      summary,
      assignments: [],
      approval_required: approval,
    };
  }
  return { status: 'done', action, summary, approval_required: approval };
}
