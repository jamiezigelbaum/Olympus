#!/usr/bin/env bun
/**
 * Fresh-session runner for M0 Test 6 against any OpenAI-compatible chat
 * completions endpoint (e.g. Venice or an OpenClaw gateway chat completions
 * endpoint).
 *
 * Each ask runs in a fresh message list with the arm-neutral system prompt and
 * the Arm A (11) or Arm B (5) tool schemas. Tool calls are fulfilled in-process
 * by `cannedResponseForCall` (zero DB) up to `maxTurns` so we record the exact
 * first call and any extra calls in `AskRunTrace` JSONL format for `scorer.ts`.
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cannedResponseForCall } from './canned-responses.ts';
import type { AskRunTrace, RecordedToolCall } from './scorer.ts';
import { toOpenAiTools, type ToolArm } from './tool-defs.ts';

export interface AskItem {
  ask_id: string;
  draft_ref: string;
  batch: string;
  prompt: string;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type?: string;
        function: { name: string; arguments: string };
      }>;
    };
  }>;
}

export async function runAskAgainstOpenAiEndpoint(options: {
  endpointUrl: string;
  apiKey?: string;
  model: string;
  arm: ToolArm;
  round: number;
  ask: AskItem;
  systemPrompt: string;
  maxTurns?: number;
  fetchImpl?: typeof fetch;
  toolPrefix?: string;
}): Promise<AskRunTrace> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxTurns = options.maxTurns ?? 3;
  const tools = toOpenAiTools(options.arm, options.toolPrefix);
  const recordedCalls: RecordedToolCall[] = [];

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: options.systemPrompt },
    { role: 'user', content: options.ask.prompt },
  ];

  for (let turn = 0; turn < maxTurns; turn += 1) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
    const resp = await fetchImpl(options.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: options.model,
        temperature: 0,
        messages,
        tools,
        tool_choice: 'auto',
      }),
    });
    if (!resp.ok) {
      throw new Error(`chat_completions_http_${resp.status}`);
    }
    const data = (await resp.json()) as ChatCompletionResponse;
    const msg = data.choices?.[0]?.message;
    const toolCalls = msg?.tool_calls ?? [];
    if (toolCalls.length === 0) break;

    messages.push({
      role: 'assistant',
      content: msg?.content ?? null,
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(tc.function.arguments || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedArgs = parsed as Record<string, unknown>;
        }
      } catch {
        parsedArgs = {};
      }
      recordedCalls.push({ tool: tc.function.name, arguments: parsedArgs });
      const stubResp = cannedResponseForCall(tc.function.name, parsedArgs);
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: stubResp.content.map((c) => c.text).join('\n'),
      });
    }
  }

  return {
    ask_id: options.ask.ask_id,
    arm: options.arm,
    model: options.model,
    round: options.round,
    calls: recordedCalls,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let endpointUrl = '';
  let model = '';
  let arm: ToolArm = 'A';
  let rounds = 1;
  let apiKeyEnv = '';
  let toolPrefix: string | undefined;
  let asksPath = join(dirname(import.meta.path), 'asks.json');
  let promptPath = join(dirname(import.meta.path), 'system-prompt.md');
  let outPath = '';

  for (let i = 0; i < argv.length; i += 1) {
    const f = argv[i];
    if (f === '--endpoint') endpointUrl = argv[++i] ?? '';
    else if (f === '--model') model = argv[++i] ?? '';
    else if (f === '--arm') arm = (argv[++i] ?? 'A').toUpperCase() === 'B' ? 'B' : 'A';
    else if (f === '--rounds') rounds = Math.max(1, Number(argv[++i] ?? '1'));
    else if (f === '--api-key-env') apiKeyEnv = argv[++i] ?? '';
    else if (f === '--tool-prefix') toolPrefix = argv[++i] || undefined;
    else if (f === '--asks') asksPath = argv[++i] ?? asksPath;
    else if (f === '--system-prompt') promptPath = argv[++i] ?? promptPath;
    else if (f === '--out') outPath = argv[++i] ?? '';
  }

  if (!endpointUrl || !model || !outPath) {
    console.error(
      'Usage: run-openai-compat.ts --endpoint <url> --model <model> --arm A|B --rounds <n> --out <traces.jsonl> [--api-key-env <ENV>] [--tool-prefix olympus_]',
    );
    process.exit(2);
  }

  const apiKey = apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined;
  const asksFile = JSON.parse(readFileSync(asksPath, 'utf8')) as { asks: AskItem[] };
  const systemPrompt = readFileSync(promptPath, 'utf8');
  mkdirSync(dirname(outPath), { recursive: true });

  for (let round = 1; round <= rounds; round += 1) {
    for (const ask of asksFile.asks) {
      const trace = await runAskAgainstOpenAiEndpoint({
        endpointUrl,
        ...(apiKey ? { apiKey } : {}),
        model,
        arm,
        round,
        ask,
        systemPrompt,
        ...(toolPrefix ? { toolPrefix } : {}),
      });
      appendFileSync(outPath, JSON.stringify(trace) + '\n', 'utf8');
    }
  }
}
