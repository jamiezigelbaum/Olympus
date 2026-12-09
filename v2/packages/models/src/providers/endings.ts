// Single table of call endings and sole ending function for @olympus/models (Sixth step).
// Owns the only src/ call sites for modelError, cancelledError, clearProof, settle, releaseReservation.

import type * as MC from '@olympus/memory-core';
import { cancelledError, modelError, type TokenUsage } from '../codecs.ts';
import { errMsg } from '../err-msg.ts';
import type { LocalRunnerCause } from '../local-runner/process.ts';
import {
  computeUsageSpend,
  mergeSpend,
  type SpendGate,
  type SpendReservation,
} from './spend-gate.ts';

export type CallPhase =
  | 'check'
  | 'admit'
  | 'prove'
  | 'leave'
  | 'headers'
  | 'body'
  | 'settle'
  | 'route';
export type EndingResult = MC.ModelCallErrorKind | 'result' | 'retry_prove' | 'preserve';
export type MarkAction = 'keep' | 'clear' | 'clear_in_prove_or_headers';
export type SpendAction =
  | 'none'
  | 'release'
  | 'zero'
  | 'reservation'
  | 'usage_or_reservation'
  | 'pending'
  | 'by_phase';

export interface CallEndingRow {
  readonly phase: CallPhase | 'any';
  readonly result: EndingResult;
  readonly retryable: boolean;
  readonly nextEntry: boolean;
  readonly mark: MarkAction;
  readonly spend: SpendAction;
}

const r = (
  phase: CallPhase | 'any',
  result: EndingResult,
  retryable: boolean,
  nextEntry: boolean,
  mark: MarkAction,
  spend: SpendAction,
): CallEndingRow => ({ phase, result, retryable, nextEntry, mark, spend });

const UOR: SpendAction = 'usage_or_reservation';
const CM: MarkAction = 'clear_in_prove_or_headers';
const PE: MC.ModelCallErrorKind = 'provider_error';

export const CALL_ENDINGS = Object.freeze({
  'check: request refused': r('check', PE, false, false, 'keep', 'none'),
  'route: no reachable entry': r('route', 'unavailable', true, false, 'keep', 'none'),
  'admit: cap reached': r('admit', 'cap_reached', false, false, 'keep', 'none'),
  'admit: ledger unavailable': r('admit', PE, true, false, 'keep', 'none'),
  'prove: no response headers': r('prove', 'unavailable', true, true, 'clear', 'release'),
  'prove: body cut, silent or unreadable': r('prove', PE, true, false, 'clear', 'release'),
  'prove: error status or redirect': r('prove', PE, true, false, 'clear', 'release'),
  'prove: trust mismatch': r('prove', PE, false, false, 'clear', 'release'),
  'leave: aged proof is refreshed': r('leave', 'retry_prove', false, false, 'keep', 'none'),
  // Includes an immediate rejected promise from the sender (counted as left for cap honesty).
  'headers: connection reset': r('headers', PE, true, false, 'clear', 'reservation'),
  'headers: first byte stalls': r('headers', 'stalled', true, false, 'clear', 'reservation'),
  'headers: redirect': r('headers', PE, false, false, 'keep', 'zero'),
  'body: retryable HTTP error': r('body', PE, true, false, 'keep', 'zero'),
  'body: nonretryable HTTP error': r('body', PE, false, false, 'keep', 'zero'),
  'body: connection reset': r('body', PE, true, false, 'keep', UOR),
  'body: stalls between bytes': r('body', 'stalled', true, false, 'keep', UOR),
  'body: undecodable success': r('body', 'bad_output', false, false, 'keep', UOR),
  'body: decoded success': r('body', 'result', false, false, 'keep', UOR),
  'settle: ledger write stays pending': r('settle', 'preserve', false, false, 'keep', 'pending'),
  'any: caller cancels': r('any', 'cancelled', false, false, CM, 'by_phase'),
  'any: unexpected fault': r('any', PE, false, false, CM, 'by_phase'),
}) satisfies Readonly<Record<string, CallEndingRow>>;

export type EndingKey = keyof typeof CALL_ENDINGS;
export type AnyEndingKey = 'any: caller cancels' | 'any: unexpected fault';
export type FixedEndingKey = Exclude<EndingKey, AnyEndingKey>;

export interface ProofRecord {
  readonly verifiedTrustKind: MC.ModelTrustKind;
  readonly verifiedAtMs: number;
}

export interface ProofStore {
  get(key: string): ProofRecord | undefined;
  setProof(key: string, record: ProofRecord): void;
  clearProof(key: string): void;
}

export function createProofStore(): ProofStore {
  const m = new Map<string, ProofRecord>();
  return {
    get: (k) => m.get(k),
    setProof: (k, v) => void m.set(k, v),
    clearProof: (k) => void m.delete(k),
  };
}

export interface FinishCallCommon {
  readonly job: MC.ModelJob;
  readonly spec: MC.ModelSpec;
  readonly message?: string;
  readonly messagePrefix?: string;
  readonly redactKey?: string;
  readonly cause?: unknown;
  readonly signal?: AbortSignal;
  readonly proofs?: ProofStore;
  readonly proofKey?: string;
  readonly spendGate?: SpendGate;
  readonly reservation?: SpendReservation | null;
  readonly requestLeft?: boolean;
  readonly estimate?: MC.ModelSpendReport;
  readonly usage?: TokenUsage;
  readonly billed?: boolean;
  readonly spendBucket?: string;
  readonly audioSeconds?: number;
  readonly imageCount?: number;
  readonly priorSpend?: MC.ModelSpendReport;
}

export type FinishCallInput =
  | (FinishCallCommon & { readonly ending: FixedEndingKey; readonly phase?: never })
  | (FinishCallCommon & { readonly ending: AnyEndingKey; readonly phase: CallPhase });

function resolveStepSpend(
  action: SpendAction,
  i: FinishCallInput,
): MC.ModelSpendReport | undefined {
  const bucket = i.spendBucket ?? i.estimate?.bucket;
  if (!bucket) return undefined;
  if (action === 'zero') return { bucket, cost_microusd: 0 };
  if (action === 'reservation') return i.estimate;
  if (action !== UOR) return undefined;
  if (i.usage === undefined) return i.estimate;
  return computeUsageSpend(i.spec, i.billed === true, bucket, {
    usage: i.usage,
    audioSeconds: i.audioSeconds,
    imageCount: i.imageCount,
  });
}

export async function finishCall(i: FinishCallInput): Promise<MC.ModelSpendReport | undefined> {
  const row = CALL_ENDINGS[i.ending];
  const phase: CallPhase = row.phase === 'any' ? i.phase! : row.phase;
  const clear =
    row.mark === 'clear' || (row.mark === CM && (phase === 'prove' || phase === 'headers'));
  if (clear && i.proofs && i.proofKey !== undefined) i.proofs.clearProof(i.proofKey);

  let total = i.priorSpend;
  const action: SpendAction =
    row.result !== 'result' && !i.requestLeft
      ? i.reservation
        ? 'release'
        : 'none'
      : row.spend !== 'by_phase'
        ? row.spend
        : phase === 'body'
          ? UOR
          : phase === 'settle'
            ? 'none'
            : 'reservation';

  if (action === 'release') {
    if (i.reservation && i.spendGate) await i.spendGate.releaseReservation(i.reservation);
  } else if (action === 'zero' || action === 'reservation' || action === UOR) {
    const step = resolveStepSpend(action, i);
    if (step) total = mergeSpend(total, step);
    if (i.reservation && i.spendGate && step) {
      const units =
        (step.input_tokens ?? 0) +
        (step.output_tokens ?? 0) +
        (step.audio_seconds ?? 0) +
        (step.image_count ?? 0);
      await i.spendGate.settle(i.reservation, {
        job: i.job,
        model_short_name: i.spec.short_name,
        cost_microusd: step.cost_microusd,
        units,
      });
    }
  }

  const res = row.result;
  if (res === 'cancelled' || i.signal?.aborted) {
    throw cancelledError(i.spec, i.signal?.reason ?? i.cause, total);
  }
  if (res === 'result') return total;
  const kind: MC.ModelCallErrorKind = res === 'retry_prove' || res === 'preserve' ? PE : res;
  const rawMsg =
    i.message !== undefined
      ? errMsg(i.message, i.redactKey)
      : i.messagePrefix !== undefined
        ? `${i.messagePrefix}${errMsg(i.cause, i.redactKey)}`
        : i.cause !== undefined
          ? errMsg(i.cause, i.redactKey)
          : i.ending;
  throw modelError(
    kind,
    i.spec,
    row.retryable,
    rawMsg.length > 0 ? rawMsg : i.ending,
    i.cause,
    total,
  );
}

const RUNNER_ENDINGS: Readonly<Record<Exclude<LocalRunnerCause, 'cancelled'>, FixedEndingKey>> =
  Object.freeze({
    did_not_start: 'prove: no response headers',
    exited_after_request: 'headers: connection reset',
    reply_error: 'body: nonretryable HTTP error',
    reply_unreadable: 'body: undecodable success',
  });

export async function finishLocalRunnerCause(opts: {
  readonly runnerCause: LocalRunnerCause;
  readonly message: string;
  readonly cause?: unknown;
  readonly spec: MC.ModelSpec;
  readonly job?: MC.ModelJob;
  readonly signal?: AbortSignal;
  readonly proofs?: ProofStore;
  readonly proofKey?: string;
}): Promise<never> {
  const job = opts.job ?? 'embed';
  if (opts.runnerCause === 'cancelled') {
    await finishCall({ ...opts, job, ending: 'any: caller cancels', phase: 'prove' });
  } else {
    await finishCall({ ...opts, job, ending: RUNNER_ENDINGS[opts.runnerCause] });
  }
  throw new Error('Unreachable: local runner cause did not end call');
}
