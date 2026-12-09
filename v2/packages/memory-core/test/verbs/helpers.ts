// Shared test harness helpers for Verbs conformance and unit tests:
// real SQLite Store opened via `openStore`, deterministic fake `ModelRouter`, and seeding helpers.

import type {
  AnswerEvidenceChunk,
  AnswerJobCitation,
  ModelCallOptions,
  ModelJob,
  ModelJobAssignment,
  ModelJobInputMap,
  ModelJobOutputMap,
  ModelRouter,
  ModelRunResult,
  ModelSpec,
} from '../../src/contracts/model-provider.ts';
import type { SecretScreen } from '../../src/contracts/secret-screen.ts';
import type { Store } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS, type Limits } from '../../src/limits.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_PRIVATE } from '../../src/types.ts';

export const PASS_THROUGH_SCREEN: SecretScreen = {
  rulesVersion: 'test-screen-v1',
  screen(input) {
    const body = input.body_text ?? '';
    const secret = body.includes('SECRET_CANARY_TOKEN');
    return {
      secret_detected: secret,
      masked_title: secret ? '[redacted]' : input.title,
      masked_metadata: secret ? {} : input.metadata,
      rules_version: 'test-screen-v1',
    };
  },
};

export function makeVector(seed: number, dim = 4): Float32Array {
  const vec = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) {
    vec[i] = Math.sin(seed * (i + 1) + 0.5);
  }
  let norm = 0;
  for (let i = 0; i < dim; i += 1) norm += vec[i]! * vec[i]!;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i += 1) vec[i] = vec[i]! / norm;
  return vec;
}

export function float32ToBytes(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

export interface FakeModelRouterOptions {
  readonly enableEmbed?: boolean;
  readonly enableRerank?: boolean;
  readonly embedVectorFor?: (text: string) => Float32Array;
  readonly rerankScorer?: (
    query: string,
    doc: { readonly id: string; readonly text: string },
  ) => number;
  readonly answerDelayMs?: number;
  readonly answerGate?: { readonly wait: () => Promise<void> };
  readonly answerCitations?: (
    evidence: readonly AnswerEvidenceChunk[],
  ) => readonly AnswerJobCitation[];
  readonly onSignal?: (signal?: AbortSignal) => void;
}

export interface FakeModelRouterHandle {
  readonly router: ModelRouter;
  readonly getLastAnswerEvidence: () => readonly string[];
  readonly getLastAnswerChunks: () => readonly AnswerEvidenceChunk[];
  readonly getCalls: () => readonly ModelJob[];
}

export function createFakeModelRouter(opts: FakeModelRouterOptions = {}): FakeModelRouterHandle {
  let lastChunks: readonly AnswerEvidenceChunk[] = [];
  const calls: ModelJob[] = [];

  const specFor = (job: ModelJob): ModelSpec | null => {
    if (job === 'embed' && opts.enableEmbed === false) return null;
    if (job === 'rerank' && !opts.enableRerank) return null;
    return {
      short_name: `fake-${job}-model`,
      provider: 'local',
      provider_model_id: `fake-${job}`,
      trust_kind: 'local',
      trust_label: 'on this computer',
      context_window: 8_192,
      capabilities: { structured_output: true },
    };
  };

  const router: ModelRouter = {
    getActiveModel(job) {
      return specFor(job);
    },
    listJobAssignments(): readonly ModelJobAssignment[] {
      return (['sort', 'answer', 'embed', 'rerank', 'transcribe', 'see'] as const).map((job) => {
        const active = specFor(job);
        return {
          job,
          chain: active ? [active] : [],
          active,
          reason: active ? 'fake active' : 'not configured',
        };
      });
    },
    async run<J extends ModelJob>(
      job: J,
      input: ModelJobInputMap[J],
      callOpts?: ModelCallOptions,
    ): Promise<ModelRunResult<J>> {
      calls.push(job);
      opts.onSignal?.(callOpts?.signal);
      if (callOpts?.signal?.aborted) {
        throw new Error('Model call aborted');
      }
      if (job === 'answer' && opts.answerGate) {
        await opts.answerGate.wait();
      } else if (job === 'answer' && opts.answerDelayMs && opts.answerDelayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, opts.answerDelayMs);
          callOpts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(new Error('Model call aborted'));
            },
            { once: true },
          );
        });
      }

      let output: ModelJobOutputMap[ModelJob];
      if (job === 'embed') {
        const inp = input as ModelJobInputMap['embed'];
        output = {
          vectors: inp.items.map((it) => {
            const vec = opts.embedVectorFor ? opts.embedVectorFor(it.text ?? '') : makeVector(1);
            return { id: it.id, vector: vec, dim: vec.length };
          }),
        };
      } else if (job === 'rerank') {
        const inp = input as ModelJobInputMap['rerank'];
        output = {
          results: inp.documents.map((doc, idx) => ({
            id: doc.id,
            score: opts.rerankScorer
              ? opts.rerankScorer(inp.query, doc)
              : inp.documents.length - idx,
          })),
        };
      } else if (job === 'answer') {
        const inp = input as ModelJobInputMap['answer'];
        lastChunks = inp.evidence;
        const summary =
          inp.evidence.length > 0
            ? `Grounded answer from ${inp.evidence.length} evidence chunk(s): ${inp.evidence[0]!.text.slice(0, 64)}`
            : 'No readable evidence found for this question.';
        output = {
          text: summary,
          citations:
            opts.answerCitations?.(inp.evidence) ??
            inp.evidence.map((ev) => ({
              item_id: ev.item_id,
              start_char: ev.start_char,
              end_char: ev.end_char,
            })),
        };
      } else {
        throw new Error(`Unsupported fake model job: ${job}`);
      }

      return {
        job,
        output: output as ModelJobOutputMap[J],
        model_short_name: `fake-${job}-model`,
        provider: 'local',
        latency_ms: 1,
        spend: { bucket: 'local', cost_microusd: 0 },
      };
    },
  };

  return {
    router,
    getLastAnswerEvidence: () =>
      lastChunks.map((c) => `${c.title ?? ''} ${c.sender_line ?? ''} ${c.text}`),
    getLastAnswerChunks: () => lastChunks,
    getCalls: () => calls,
  };
}

export async function openTestStore(
  dir: string,
  overrides?: Partial<Limits>,
): Promise<{ readonly store: Store; readonly limits: Limits }> {
  const limits: Limits = { ...DEFAULT_LIMITS, ...overrides };
  const store = await openStore(dir, { secretScreen: PASS_THROUGH_SCREEN, limits });
  return { store, limits };
}

export async function settlePrivate(store: Store, itemId: string, bodyHash: string): Promise<void> {
  await store.recordJudgeVerdict({
    item_id: itemId,
    judged_hash: bodyHash,
    level: LEVEL_PRIVATE,
    judge_version: 'test-judge-v1',
    model: 'fake-sort-model',
  });
}
