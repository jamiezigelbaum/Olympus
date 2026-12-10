// Verbs contract (Plan 5.1, 11.9, R15, R19, R36, R42, L0 Amendment 2).

import type { ConnectorRegistryView } from '../connectors/registry.ts';
import type { Limits } from '../limits.ts';
import type { ReadScope } from '../types.ts';
import type {
  AnswerInput,
  AnswerResult,
  DisambiguationCandidate,
  ListInput,
  ListResult,
  ReadInput,
  ReadResult,
  SearchInput,
  SearchResult,
  VerbOutcome,
} from '../verb-types.ts';
import type { ModelRouter } from './model-provider.ts';
import type { Queue } from './queue.ts';
import type { Store } from './store.ts';

export interface VerbCallOptions {
  readonly signal?: AbortSignal;
  readonly probe?: boolean;
}

export interface Verbs {
  list(
    scope: ReadScope,
    input: ListInput,
    options?: VerbCallOptions,
  ): Promise<VerbOutcome<ListResult>>;
  read(
    scope: ReadScope,
    input: ReadInput,
    options?: VerbCallOptions,
  ): Promise<VerbOutcome<ReadResult>>;
  search(
    scope: ReadScope,
    input: SearchInput,
    options?: VerbCallOptions,
  ): Promise<VerbOutcome<SearchResult>>;
  answer(
    scope: ReadScope,
    input: AnswerInput,
    options?: VerbCallOptions,
  ): Promise<VerbOutcome<AnswerResult>>;
  resolveNames(
    scope: ReadScope,
    query: string,
    kinds: readonly DisambiguationCandidate['kind'][],
    options?: VerbCallOptions,
  ): Promise<readonly DisambiguationCandidate[]>;
}

export interface VerbsDeps {
  readonly store: Store;
  readonly models: ModelRouter;
  readonly limits: Limits;
  readonly connectorRegistry?: ConnectorRegistryView;
  readonly freshness?: Pick<Queue, 'requestFreshness'>;
  readonly answerSystemPrompt?: string;
  readonly nowMs?: () => number;
}

export type CreateVerbs = (deps: VerbsDeps) => Verbs;
