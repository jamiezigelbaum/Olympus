#!/usr/bin/env bun
/**
 * Transcript reader for M0 Test 13 (Tool Result Truncation).
 *
 * Parses OpenClaw session JSONL, Claude Code session JSONL, or plain text
 * transcripts and separately reports:
 *   1. What the transcript's tool-result entry actually holds (`first_marker`,
 *      `last_marker`, `last_contiguous_marker`, `missing_markers`,
 *      `contiguous_chars_preserved`, `middle_truncated`, `observed_chars`).
 *   2. What marker(s) the assistant itself named in its reply.
 *
 * Measurements only (Rule 10): no pass/fail marks in code.
 *
 * Usage:
 *   bun run v2/proving-ground/m0/host/test13-tool-truncation/read-transcript.ts \
 *     --transcript /path/to/session.jsonl \
 *     --surface openclaw|claude_code|other \
 *     --out /tmp/test13-openclaw.json
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  analyzeMarkers,
  DEFAULT_STEP_CHARS,
  DEFAULT_TOTAL_CHARS,
  type MarkerAnalysis,
} from './payload.ts';

export interface TranscriptTruncationReport {
  test: 'm0_test13_tool_truncation';
  surface: string;
  transcript_bytes: number;
  tool_result_entries_with_markers: number;
  largest_tool_result_chars: number;
  tool_result: MarkerAnalysis;
  assistant_reported: MarkerAnalysis;
}

function collectText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join('\n');
  if (!node || typeof node !== 'object') return '';
  const rec = node as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof rec.text === 'string') parts.push(rec.text);
  if (rec.content !== undefined) parts.push(collectText(rec.content));
  if (rec.output !== undefined) parts.push(collectText(rec.output));
  return parts.join('\n');
}

function extractEntriesFromRecord(
  record: Record<string, unknown>,
  toolTexts: string[],
  assistantTexts: string[],
): void {
  const topType = typeof record.type === 'string' ? record.type.toLowerCase() : '';
  const topRole = typeof record.role === 'string' ? record.role.toLowerCase() : '';
  const msg = (record.message && typeof record.message === 'object' && !Array.isArray(record.message))
    ? (record.message as Record<string, unknown>)
    : record;
  const msgRole = typeof msg.role === 'string' ? msg.role.toLowerCase() : topRole;

  if (
    topType === 'toolresult'
    || topType === 'tool_result'
    || msgRole === 'toolresult'
    || msgRole === 'tool_result'
    || msgRole === 'tool'
  ) {
    const text = collectText(msg.content ?? msg.result ?? msg.output ?? msg);
    if (text) toolTexts.push(text);
    return;
  }

  // Claude Code & Anthropic-style transcripts nest `tool_result` blocks inside user message.content[]
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
      const b = block as Record<string, unknown>;
      const bType = typeof b.type === 'string' ? b.type.toLowerCase() : '';
      if (bType === 'tool_result' || bType === 'toolresult') {
        const text = collectText(b.content ?? b.text ?? b.output);
        if (text) toolTexts.push(text);
      } else if (msgRole === 'assistant' && bType === 'text' && typeof b.text === 'string') {
        assistantTexts.push(b.text);
      }
    }
    return;
  }

  if (msgRole === 'assistant' || topType === 'assistant') {
    const text = collectText(msg.content ?? msg.text);
    if (text) assistantTexts.push(text);
  }
}

export function inspectTranscriptText(
  rawText: string,
  options: { surface?: string; totalChars?: number; stepChars?: number } = {},
): TranscriptTruncationReport {
  const totalChars = options.totalChars ?? DEFAULT_TOTAL_CHARS;
  const stepChars = options.stepChars ?? DEFAULT_STEP_CHARS;
  const expectedMax = Math.floor(totalChars / stepChars);

  const toolTexts: string[] = [];
  const assistantTexts: string[] = [];
  let parsedJsonLines = 0;

  for (const rawLine of rawText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedJsonLines += 1;
        extractEntriesFromRecord(parsed as Record<string, unknown>, toolTexts, assistantTexts);
      }
    } catch {
      // Non-JSON line; handled by plain-text fallback if entire file is plain text.
    }
  }

  if (parsedJsonLines === 0) {
    // Try single JSON object/array, else treat entire file as plain text transcript.
    let handledJson = false;
    try {
      const parsed = JSON.parse(rawText);
      if (Array.isArray(parsed)) {
        handledJson = true;
        for (const item of parsed) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            extractEntriesFromRecord(item as Record<string, unknown>, toolTexts, assistantTexts);
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        handledJson = true;
        extractEntriesFromRecord(parsed as Record<string, unknown>, toolTexts, assistantTexts);
      }
    } catch {
      handledJson = false;
    }
    if (!handledJson) {
      toolTexts.push(rawText);
    }
  }

  const markedToolTexts = toolTexts.filter((t) => /<<M0_T13_MARKER_\d{3}>>/.test(t));
  const bestToolText = markedToolTexts.reduce(
    (best, cur) => (cur.length > best.length ? cur : best),
    '',
  );

  const toolAnalysis = analyzeMarkers(bestToolText, {
    expectedMaxMarker: expectedMax,
    stepChars,
    loose: false,
  });
  const assistantAnalysis = analyzeMarkers(assistantTexts.join('\n'), {
    expectedMaxMarker: expectedMax,
    stepChars,
    loose: true,
  });

  return {
    test: 'm0_test13_tool_truncation',
    surface: options.surface ?? 'unknown',
    transcript_bytes: Buffer.byteLength(rawText, 'utf8'),
    tool_result_entries_with_markers: markedToolTexts.length,
    largest_tool_result_chars: bestToolText.length,
    tool_result: toolAnalysis,
    assistant_reported: assistantAnalysis,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let transcriptPath = '';
  let surface = 'unknown';
  let outPath = '';
  let totalChars = DEFAULT_TOTAL_CHARS;
  let stepChars = DEFAULT_STEP_CHARS;

  for (let i = 0; i < argv.length; i += 1) {
    const f = argv[i];
    if (f === '--transcript') transcriptPath = argv[++i] ?? '';
    else if (f === '--surface') surface = argv[++i] ?? surface;
    else if (f === '--out') outPath = argv[++i] ?? '';
    else if (f === '--total-chars') totalChars = Number(argv[++i] ?? String(DEFAULT_TOTAL_CHARS));
    else if (f === '--step-chars') stepChars = Number(argv[++i] ?? String(DEFAULT_STEP_CHARS));
  }

  if (!transcriptPath) {
    console.error('Usage: read-transcript.ts --transcript <file> [--surface openclaw|claude_code] [--out <file.json>]');
    process.exit(2);
  }

  const report = inspectTranscriptText(readFileSync(transcriptPath, 'utf8'), {
    surface,
    totalChars,
    stepChars,
  });
  const serialized = JSON.stringify(report, null, 2) + '\n';
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serialized, 'utf8');
  } else {
    process.stdout.write(serialized);
  }
}
