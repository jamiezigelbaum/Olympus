// ModelProvider and six-job contract (Plan section 7, R46).
// Interfaces only. Implemented by lane L3 (`v2/packages/models/`).

import type { LEVEL_PRIVATE, LEVEL_SECURE } from '../types.ts';

export const MODEL_JOBS = ['sort', 'answer', 'embed', 'rerank', 'transcribe', 'see'] as const;
export type ModelJob = (typeof MODEL_JOBS)[number];

export type ModelTrustKind = 'local' | 'sealed_hardware' | 'provider_promise';

export interface ModelCapabilities {
  readonly vision?: boolean;
  readonly image_embed?: boolean;
  readonly structured_output?: boolean;
}

export interface ModelSpec {
  readonly short_name: string;
  readonly provider: string;
  readonly provider_model_id: string;
  readonly trust_kind: ModelTrustKind;
  readonly trust_label: string;
  readonly context_window?: number;
  readonly capabilities: ModelCapabilities;
  readonly min_ram_gb?: number;
  readonly quirks?: Readonly<Record<string, unknown>>;
  readonly calibrated_thresholds?: Readonly<Record<string, number>>;
}

export interface ModelSpendReport {
  readonly bucket: string;
  readonly cost_microusd: number;
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly audio_seconds?: number;
  readonly image_count?: number;
}

export interface ModelCallOptions {
  /** AbortSignal for interactive preemption / cancellation (P12, M0 test 5). */
  readonly signal?: AbortSignal;
  readonly priority?: 'interactive' | 'background';
  /** Called on streamed tokens/bytes to reset stall timers (16 Nov rule). */
  readonly onProgress?: () => void;
}

// --- Job 1: sort ---

export interface SortItemWindow {
  readonly item_id: string;
  readonly window_index: number;
  readonly title?: string | null;
  readonly metadata_summary?: string;
  readonly text: string;
}

export interface SortJobInput {
  readonly policy_prompt: string;
  readonly items: readonly SortItemWindow[];
}

export type SortVerdictLevel = typeof LEVEL_PRIVATE | typeof LEVEL_SECURE;

export interface SortVerdict {
  readonly item_id: string;
  readonly window_index: number;
  readonly level: SortVerdictLevel;
  readonly reason: string;
}

export interface SortJobOutput {
  readonly verdicts: readonly SortVerdict[];
}

// --- Job 2: answer ---

export interface AnswerEvidenceChunk {
  readonly item_id: string;
  readonly start_char: number;
  readonly end_char: number;
  readonly title: string | null;
  readonly sender_line: string | null;
  readonly text: string;
  readonly canonical_url: string | null;
}

export interface AnswerJobInput {
  readonly question: string;
  readonly system_prompt: string;
  readonly evidence: readonly AnswerEvidenceChunk[];
  readonly max_output_tokens?: number;
}

export interface AnswerJobCitation {
  readonly item_id: string;
  readonly start_char: number;
  readonly end_char: number;
}

export interface AnswerJobOutput {
  readonly text: string;
  readonly citations: readonly AnswerJobCitation[];
}

// --- Job 3: embed ---

export interface EmbedInputItem {
  readonly id: string;
  readonly text?: string;
  readonly image_path?: string;
  readonly image_bytes?: Uint8Array;
  /** Required (L0 Amendment 36): a question is embedded as 'query', a stored piece as 'document'. */
  readonly task: 'query' | 'document';
}

export interface EmbedJobInput {
  readonly items: readonly EmbedInputItem[];
}

export interface EmbedOutputItem {
  readonly id: string;
  readonly vector: Float32Array;
  readonly dim: number;
}

export interface EmbedJobOutput {
  readonly vectors: readonly EmbedOutputItem[];
}

// --- Job 4: rerank ---

export interface RerankDocument {
  readonly id: string;
  readonly text: string;
}

export interface RerankJobInput {
  readonly query: string;
  readonly documents: readonly RerankDocument[];
  readonly top_n?: number;
}

export interface RerankScore {
  readonly id: string;
  readonly score: number;
}

export interface RerankJobOutput {
  readonly results: readonly RerankScore[];
}

// --- Job 5: transcribe ---

export interface TranscribeJobInput {
  readonly audio_path: string;
  readonly mime_type?: string;
  readonly language_hint?: string;
}

export interface TranscribeSegment {
  readonly start_sec: number;
  readonly end_sec: number;
  readonly text: string;
}

export interface TranscribeJobOutput {
  readonly text: string;
  readonly language?: string;
  readonly duration_seconds?: number;
  readonly segments?: readonly TranscribeSegment[];
}

// --- Job 6: see ---

export interface SeeJobInput {
  readonly image_path?: string;
  readonly image_bytes?: Uint8Array;
  readonly mime_type: string;
  readonly prompt: string;
}

export interface SeeJobOutput {
  readonly text: string;
  readonly extracted_text?: string;
  readonly description?: string;
}

export interface ModelJobInputMap {
  readonly sort: SortJobInput;
  readonly answer: AnswerJobInput;
  readonly embed: EmbedJobInput;
  readonly rerank: RerankJobInput;
  readonly transcribe: TranscribeJobInput;
  readonly see: SeeJobInput;
}

export interface ModelJobOutputMap {
  readonly sort: SortJobOutput;
  readonly answer: AnswerJobOutput;
  readonly embed: EmbedJobOutput;
  readonly rerank: RerankJobOutput;
  readonly transcribe: TranscribeJobOutput;
  readonly see: SeeJobOutput;
}

export interface ModelRunResult<J extends ModelJob> {
  readonly job: J;
  readonly output: ModelJobOutputMap[J];
  readonly model_short_name: string;
  readonly provider: string;
  readonly latency_ms: number;
  readonly spend: ModelSpendReport;
}

export interface ModelAvailability {
  readonly available: boolean;
  readonly reason?: string;
}

// --- Typed model call errors (freeze review G, Plan section 7) ---

export type ModelCallErrorKind =
  | 'unavailable'
  | 'cap_reached'
  | 'stalled'
  | 'cancelled'
  | 'bad_output'
  | 'provider_error';

export interface ModelCallErrorOptions {
  readonly kind: ModelCallErrorKind;
  readonly provider: string;
  readonly model_short_name: string;
  readonly retryable: boolean;
  /** Present when a failed call still incurred provider billing (e.g. stalled or bad_output). */
  readonly spend?: ModelSpendReport;
  readonly cause?: unknown;
}

export class ModelCallError extends Error {
  readonly kind: ModelCallErrorKind;
  readonly provider: string;
  readonly model_short_name: string;
  readonly retryable: boolean;
  readonly spend?: ModelSpendReport;

  constructor(message: string, options: ModelCallErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ModelCallError';
    this.kind = options.kind;
    this.provider = options.provider;
    this.model_short_name = options.model_short_name;
    this.retryable = options.retryable;
    if (options.spend !== undefined) {
      this.spend = options.spend;
    }
  }
}

export function isModelCallError(err: unknown): err is ModelCallError {
  return err instanceof ModelCallError;
}

// --- Narrow spending-cap ledger injected into ModelRouter (Plan 11.6) ---

export interface ModelSpendCapStatus {
  readonly allowed: boolean;
  readonly bucket: string;
  readonly spent_microusd: number;
  readonly cap_microusd: number | null;
}

export interface ModelSpendLedger {
  checkDailyCap(bucket: string, dayUtc: string): Promise<ModelSpendCapStatus>;
  recordSpend(entry: {
    readonly bucket: string;
    readonly job: ModelJob;
    readonly model_short_name: string;
    readonly day_utc: string;
    readonly cost_microusd: number;
    readonly units?: number;
  }): Promise<void>;
}

export interface ModelProvider {
  readonly providerId: string;
  readonly trustKind: ModelTrustKind;
  readonly trustLabel: string;
  readonly supportedJobs: readonly ModelJob[];

  isAvailable(spec: ModelSpec, signal?: AbortSignal): Promise<ModelAvailability>;

  run<J extends ModelJob>(
    job: J,
    spec: ModelSpec,
    input: ModelJobInputMap[J],
    options?: ModelCallOptions,
  ): Promise<ModelRunResult<J>>;
}

export interface ModelJobAssignment {
  readonly job: ModelJob;
  readonly chain: readonly ModelSpec[];
  readonly active: ModelSpec | null;
  readonly reason: string;
}

export interface ModelRouter {
  run<J extends ModelJob>(
    job: J,
    input: ModelJobInputMap[J],
    options?: ModelCallOptions,
  ): Promise<ModelRunResult<J>>;
  getActiveModel(job: ModelJob): ModelSpec | null;
  listJobAssignments(): readonly ModelJobAssignment[];
}
