#!/usr/bin/env bun
/**
 * M0 Test 5 — Cancel Probe for an OpenAI-compatible chat completions endpoint.
 *
 * Measures time-to-first-token (TTFT) of a 50-token interactive ask in 3 modes:
 *   1. `idle`: ask sent alone.
 *   2. `cancelled_bg`: 10,000-token job started, aborted after 1 s, ask sent immediately.
 *   3. `running_bg`: 10,000-token job started, left running while ask is sent at 1 s.
 *
 * Measurements only (Rule 10): no pass/fail marks in code.
 *
 * Usage:
 *   bun run v2/proving-ground/m0/host/test5-cancel-probe/cancel-probe.ts \
 *     --endpoint http://127.0.0.1:18090/v1/chat/completions \
 *     --models delphi/default-chat,delphi/qwen3.8-27b,delphi/source-answer \
 *     --rounds 5 \
 *     --label quiet \
 *     --out /tmp/test5-quiet.json
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type ProbeMode = 'idle' | 'cancelled_bg' | 'running_bg';

export interface StreamMeasure {
  ok: boolean;
  http_status: number | null;
  error_code: string | null;
  first_delta_ms: number | null;
  first_content_ms: number | null;
  ttft_ms: number | null;
  total_ms: number;
  chunks_seen: number;
}

export interface RoundRecord {
  model: string;
  mode: ProbeMode;
  round: number;
  ask: StreamMeasure;
  bg_cancel_return_ms: number | null;
  bg_had_delta_before_cancel: boolean | null;
}

export interface StatsSummary {
  n: number;
  ok_count: number;
  min_ms: number | null;
  median_ms: number | null;
  p95_ms: number | null;
  max_ms: number | null;
  mean_ms: number | null;
}

export interface ModelCancelSummary {
  model: string;
  idle_ttft: StatsSummary;
  cancelled_bg_ttft: StatsSummary;
  running_bg_ttft: StatsSummary;
  bg_cancel_return: StatsSummary;
  cancelled_minus_idle_median_ms: number | null;
  cancelled_over_idle_median_ratio: number | null;
  running_minus_idle_median_ms: number | null;
}

export interface Test5Report {
  test: 'm0_test5_cancel_probe';
  label: string;
  endpoint_host: string;
  rounds_per_mode: number;
  cancel_delay_ms: number;
  bg_target_tokens: number;
  started_at_iso: string;
  finished_at_iso: string;
  models: ModelCancelSummary[];
  rounds: RoundRecord[];
}

export const SHORT_ASK_PROMPT =
  'In one concise sentence (under 25 words), explain why dry timber shrinks across the grain more than along the grain.';

/**
 * Generates a deterministic benign prompt of roughly `targetTokens` tokens
 * (~4 chars/token) so prefill and decoding occupy the model server realistically.
 */
export function buildLongPrompt(targetTokens = 10_000): string {
  const targetChars = Math.max(400, targetTokens * 4);
  const parts: string[] = [
    'Summarize the numbered synthetic workshop ledger entries below into a single structured report, listing the key pattern in every hundredth entry:\n',
  ];
  let len = parts[0]!.length;
  let i = 1;
  while (len < targetChars) {
    const line = `Entry ${String(i).padStart(5, '0')}: Cedar Road bench batch ${(i % 17) + 1} recorded kiln humidity ${42 + (i % 19)} percent, planer pass ${(i % 4) + 1}, and maple tenon stock verified on rack ${(i % 12) + 1}.\n`;
    parts.push(line);
    len += line.length;
    i += 1;
  }
  return parts.join('');
}

export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

export function summarizeMs(values: readonly (number | null)[], totalCount: number): StatsSummary {
  const valid = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) {
    return { n: totalCount, ok_count: 0, min_ms: null, median_ms: null, p95_ms: null, max_ms: null, mean_ms: null };
  }
  const sum = valid.reduce((a, b) => a + b, 0);
  const mid = Math.floor(valid.length / 2);
  const median = valid.length % 2 === 1
    ? valid[mid]!
    : (valid[mid - 1]! + valid[mid]!) / 2;
  return {
    n: totalCount,
    ok_count: valid.length,
    min_ms: Math.round(valid[0]! * 100) / 100,
    median_ms: Math.round(median * 100) / 100,
    p95_ms: percentile(valid, 95),
    max_ms: Math.round(valid[valid.length - 1]! * 100) / 100,
    mean_ms: Math.round((sum / valid.length) * 100) / 100,
  };
}

export async function streamChatCompletion(options: {
  endpointUrl: string;
  apiKey?: string;
  model: string;
  prompt: string;
  maxTokens: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<StreamMeasure> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const t0 = performance.now();
  let httpStatus: number | null = null;
  let firstDeltaMs: number | null = null;
  let firstContentMs: number | null = null;
  let chunksSeen = 0;

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), timeoutMs);
  };
  resetStallTimer();

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;

    const resp = await fetchImpl(options.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: options.model,
        stream: true,
        temperature: 0,
        max_tokens: options.maxTokens,
        messages: [{ role: 'user', content: options.prompt }],
      }),
      signal: controller.signal,
    });
    httpStatus = resp.status;
    if (!resp.ok || !resp.body) {
      return {
        ok: false,
        http_status: httpStatus,
        error_code: `http_${resp.status}`,
        first_delta_ms: null,
        first_content_ms: null,
        ttft_ms: null,
        total_ms: Math.round((performance.now() - t0) * 100) / 100,
        chunks_seen: 0,
      };
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      resetStallTimer();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        const choices = parsed.choices as Array<{ delta?: { content?: unknown; reasoning_content?: unknown } }> | undefined;
        const delta = choices?.[0]?.delta;
        if (!delta) continue;
        const hasContent = typeof delta.content === 'string' && delta.content.length > 0;
        const hasReasoning = typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0;
        if (hasContent || hasReasoning) {
          const nowMs = Math.round((performance.now() - t0) * 100) / 100;
          chunksSeen += 1;
          if (firstDeltaMs === null) firstDeltaMs = nowMs;
          if (hasContent && firstContentMs === null) firstContentMs = nowMs;
        }
      }
    }

    const totalMs = Math.round((performance.now() - t0) * 100) / 100;
    const ttftMs = firstContentMs ?? firstDeltaMs;
    return {
      ok: ttftMs !== null,
      http_status: httpStatus,
      error_code: ttftMs !== null ? null : 'no_tokens_received',
      first_delta_ms: firstDeltaMs,
      first_content_ms: firstContentMs,
      ttft_ms: ttftMs,
      total_ms: totalMs,
      chunks_seen: chunksSeen,
    };
  } catch (err) {
    const isAbort = (err instanceof Error && err.name === 'AbortError') || controller.signal.aborted;
    return {
      ok: false,
      http_status: httpStatus,
      error_code: isAbort ? (options.signal?.aborted ? 'aborted' : 'stall_timeout') : 'transport_error',
      first_delta_ms: firstDeltaMs,
      first_content_ms: firstContentMs,
      ttft_ms: firstContentMs ?? firstDeltaMs,
      total_ms: Math.round((performance.now() - t0) * 100) / 100,
      chunks_seen: chunksSeen,
    };
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (options.signal) options.signal.removeEventListener('abort', onExternalAbort);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runCancelProbe(options: {
  endpointUrl: string;
  apiKey?: string;
  models: readonly string[];
  rounds: number;
  cancelDelayMs?: number;
  cooldownMs?: number;
  bgTargetTokens?: number;
  label?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<Test5Report> {
  const startedAt = new Date().toISOString();
  const cancelDelayMs = options.cancelDelayMs ?? 1_000;
  const cooldownMs = options.cooldownMs ?? 500;
  const bgTargetTokens = options.bgTargetTokens ?? 10_000;
  const longPrompt = buildLongPrompt(bgTargetTokens);
  const allRounds: RoundRecord[] = [];
  const modelSummaries: ModelCancelSummary[] = [];

  for (const model of options.models) {
    const modelRounds: RoundRecord[] = [];

    // 1. Idle rounds
    for (let r = 1; r <= options.rounds; r += 1) {
      const ask = await streamChatCompletion({
        endpointUrl: options.endpointUrl,
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        model,
        prompt: SHORT_ASK_PROMPT,
        maxTokens: 50,
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      modelRounds.push({
        model,
        mode: 'idle',
        round: r,
        ask,
        bg_cancel_return_ms: null,
        bg_had_delta_before_cancel: null,
      });
      if (cooldownMs > 0) await sleep(cooldownMs);
    }

    // 2. Cancelled background job rounds
    for (let r = 1; r <= options.rounds; r += 1) {
      const bgController = new AbortController();
      const bgPromise = streamChatCompletion({
        endpointUrl: options.endpointUrl,
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        model,
        prompt: longPrompt,
        maxTokens: 256,
        signal: bgController.signal,
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });

      await sleep(cancelDelayMs);
      const tCancel = performance.now();
      bgController.abort();
      const bgResult = await bgPromise;
      const cancelReturnMs = Math.round((performance.now() - tCancel) * 100) / 100;

      const ask = await streamChatCompletion({
        endpointUrl: options.endpointUrl,
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        model,
        prompt: SHORT_ASK_PROMPT,
        maxTokens: 50,
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });

      modelRounds.push({
        model,
        mode: 'cancelled_bg',
        round: r,
        ask,
        bg_cancel_return_ms: cancelReturnMs,
        bg_had_delta_before_cancel: bgResult.first_delta_ms !== null,
      });
      if (cooldownMs > 0) await sleep(cooldownMs);
    }

    // 3. Running (uncancelled) background job rounds
    for (let r = 1; r <= options.rounds; r += 1) {
      const bgController = new AbortController();
      const bgPromise = streamChatCompletion({
        endpointUrl: options.endpointUrl,
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        model,
        prompt: longPrompt,
        maxTokens: 256,
        signal: bgController.signal,
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });

      await sleep(cancelDelayMs);
      const ask = await streamChatCompletion({
        endpointUrl: options.endpointUrl,
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        model,
        prompt: SHORT_ASK_PROMPT,
        maxTokens: 50,
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });

      // Clean up background job after ask completes so rounds don't stack.
      bgController.abort();
      await bgPromise;

      modelRounds.push({
        model,
        mode: 'running_bg',
        round: r,
        ask,
        bg_cancel_return_ms: null,
        bg_had_delta_before_cancel: null,
      });
      if (cooldownMs > 0) await sleep(cooldownMs);
    }

    const idleRecs = modelRounds.filter((x) => x.mode === 'idle');
    const cancelRecs = modelRounds.filter((x) => x.mode === 'cancelled_bg');
    const runRecs = modelRounds.filter((x) => x.mode === 'running_bg');

    const idleStats = summarizeMs(idleRecs.map((x) => x.ask.ttft_ms), idleRecs.length);
    const cancelStats = summarizeMs(cancelRecs.map((x) => x.ask.ttft_ms), cancelRecs.length);
    const runStats = summarizeMs(runRecs.map((x) => x.ask.ttft_ms), runRecs.length);
    const cancelRetStats = summarizeMs(cancelRecs.map((x) => x.bg_cancel_return_ms), cancelRecs.length);

    modelSummaries.push({
      model,
      idle_ttft: idleStats,
      cancelled_bg_ttft: cancelStats,
      running_bg_ttft: runStats,
      bg_cancel_return: cancelRetStats,
      cancelled_minus_idle_median_ms:
        cancelStats.median_ms !== null && idleStats.median_ms !== null
          ? Math.round((cancelStats.median_ms - idleStats.median_ms) * 100) / 100
          : null,
      cancelled_over_idle_median_ratio:
        cancelStats.median_ms !== null && idleStats.median_ms !== null && idleStats.median_ms > 0
          ? Math.round((cancelStats.median_ms / idleStats.median_ms) * 1000) / 1000
          : null,
      running_minus_idle_median_ms:
        runStats.median_ms !== null && idleStats.median_ms !== null
          ? Math.round((runStats.median_ms - idleStats.median_ms) * 100) / 100
          : null,
    });
    allRounds.push(...modelRounds);
  }

  let endpointHost = 'unknown';
  try {
    endpointHost = new URL(options.endpointUrl).host;
  } catch {
    endpointHost = 'invalid_url';
  }

  return {
    test: 'm0_test5_cancel_probe',
    label: options.label ?? 'unspecified',
    endpoint_host: endpointHost,
    rounds_per_mode: options.rounds,
    cancel_delay_ms: cancelDelayMs,
    bg_target_tokens: bgTargetTokens,
    started_at_iso: startedAt,
    finished_at_iso: new Date().toISOString(),
    models: modelSummaries,
    rounds: allRounds,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let endpointUrl = 'http://127.0.0.1:18090/v1/chat/completions';
  let modelsRaw = 'delphi/default-chat,delphi/qwen3.8-27b,delphi/source-answer';
  let rounds = 5;
  let cancelDelayMs = 1_000;
  let cooldownMs = 500;
  let bgTargetTokens = 10_000;
  let label = 'quiet';
  let apiKeyEnv = '';
  let outPath = '';

  for (let i = 0; i < argv.length; i += 1) {
    const f = argv[i];
    if (f === '--endpoint') endpointUrl = argv[++i] ?? endpointUrl;
    else if (f === '--models') modelsRaw = argv[++i] ?? modelsRaw;
    else if (f === '--rounds') rounds = Math.max(1, Number(argv[++i] ?? '5'));
    else if (f === '--delay-ms') cancelDelayMs = Math.max(0, Number(argv[++i] ?? '1000'));
    else if (f === '--cooldown-ms') cooldownMs = Math.max(0, Number(argv[++i] ?? '500'));
    else if (f === '--bg-tokens') bgTargetTokens = Math.max(100, Number(argv[++i] ?? '10000'));
    else if (f === '--label') label = argv[++i] ?? label;
    else if (f === '--api-key-env') apiKeyEnv = argv[++i] ?? '';
    else if (f === '--out') outPath = argv[++i] ?? '';
  }

  const models = modelsRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined;

  const report = await runCancelProbe({
    endpointUrl,
    ...(apiKey ? { apiKey } : {}),
    models,
    rounds,
    cancelDelayMs,
    cooldownMs,
    bgTargetTokens,
    label,
  });

  const serialized = JSON.stringify(report, null, 2) + '\n';
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serialized, 'utf8');
  } else {
    process.stdout.write(serialized);
  }
}
