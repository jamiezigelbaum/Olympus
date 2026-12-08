#!/usr/bin/env bun
/**
 * Runs M0 Test 6 asks in fresh Claude Code sessions against `stub-mcp-server.ts`
 * (Arm A or Arm B) and emits `AskRunTrace` JSONL for `scorer.ts`.
 *
 * Each ask uses a dedicated per-ask call-log file written by `stub-mcp-server.ts`
 * so tool names and exact arguments are captured straight from the stub server
 * regardless of Claude Code CLI output format changes.
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AskItem } from './run-openai-compat.ts';
import type { AskRunTrace, RecordedToolCall } from './scorer.ts';
import type { StubCallLogEntry } from './stub-mcp-server.ts';
import type { ToolArm } from './tool-defs.ts';

export function buildClaudeMcpConfig(options: {
  bunBin: string;
  serverScriptPath: string;
  arm: ToolArm;
  logPath: string;
  sessionTag: string;
  toolPrefix?: string;
}): Record<string, unknown> {
  return {
    mcpServers: {
      olympus: {
        command: options.bunBin,
        args: [
          'run',
          options.serverScriptPath,
          '--arm',
          options.arm,
          '--log',
          options.logPath,
          '--session-tag',
          options.sessionTag,
          ...(options.toolPrefix ? ['--tool-prefix', options.toolPrefix] : []),
        ],
      },
    },
  };
}

export function stripMcpPrefix(toolName: string): string {
  // Claude Code prefixes MCP tools as `mcp__olympus__<tool>`, while the stub
  // server itself logs the bare tool name. Handle both defensively.
  const parts = toolName.split('__');
  return parts.length >= 3 && parts[0] === 'mcp' ? parts.slice(2).join('__') : toolName;
}

export function readCallsFromStubLog(logPath: string): RecordedToolCall[] {
  if (!existsSync(logPath)) return [];
  const lines = readFileSync(logPath, 'utf8').split('\n');
  const calls: RecordedToolCall[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const entry = JSON.parse(trimmed) as StubCallLogEntry;
    calls.push({ tool: stripMcpPrefix(entry.tool), arguments: entry.arguments ?? {} });
  }
  return calls;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let arm: ToolArm = 'A';
  let outPath = '';
  let modelLabel = 'claude-code';
  let claudeBin = 'claude';
  let rounds = 1;
  let toolPrefix: string | undefined;
  let asksPath = join(dirname(import.meta.path), 'asks.json');
  let promptPath = join(dirname(import.meta.path), 'system-prompt.md');

  for (let i = 0; i < argv.length; i += 1) {
    const f = argv[i];
    if (f === '--arm') arm = (argv[++i] ?? 'A').toUpperCase() === 'B' ? 'B' : 'A';
    else if (f === '--out') outPath = argv[++i] ?? '';
    else if (f === '--model-label') modelLabel = argv[++i] ?? modelLabel;
    else if (f === '--claude-bin') claudeBin = argv[++i] ?? claudeBin;
    else if (f === '--rounds') rounds = Math.max(1, Number(argv[++i] ?? '1'));
    else if (f === '--tool-prefix') toolPrefix = argv[++i] || undefined;
    else if (f === '--asks') asksPath = argv[++i] ?? asksPath;
    else if (f === '--system-prompt') promptPath = argv[++i] ?? promptPath;
  }

  if (!outPath) {
    console.error('Usage: run-claude-code.ts --arm A|B --out <traces.jsonl> [--rounds 1] [--model-label claude-code] [--tool-prefix olympus_]');
    process.exit(2);
  }

  const serverScriptPath = resolve(dirname(import.meta.path), 'stub-mcp-server.ts');
  const asksFile = JSON.parse(readFileSync(asksPath, 'utf8')) as { asks: AskItem[] };
  mkdirSync(dirname(outPath), { recursive: true });
  const workDir = mkdtempSync(join(tmpdir(), 'm0-t6-claude-'));

  try {
    for (let round = 1; round <= rounds; round += 1) {
      for (const ask of asksFile.asks) {
        const tag = `${ask.ask_id}_r${round}_${arm}`;
        const callLogPath = join(workDir, `${tag}.jsonl`);
        const mcpConfigPath = join(workDir, `${tag}.mcp.json`);
        writeFileSync(
          mcpConfigPath,
          JSON.stringify(
            buildClaudeMcpConfig({
              bunBin: process.execPath,
              serverScriptPath,
              arm,
              logPath: callLogPath,
              sessionTag: tag,
              ...(toolPrefix ? { toolPrefix } : {}),
            }),
            null,
            2,
          ),
          'utf8',
        );

        const proc = Bun.spawnSync(
          [
            claudeBin,
            '-p',
            ask.prompt,
            '--mcp-config',
            mcpConfigPath,
            '--strict-mcp-config',
            '--append-system-prompt-file',
            resolve(promptPath),
            '--no-session-persistence',
            '--allowedTools',
            'mcp__olympus__*',
          ],
          {
            stdout: 'pipe',
            stderr: 'pipe',
            timeout: 120_000,
          },
        );
        if (proc.exitCode !== 0) {
          console.error(`[t6-claude] ${tag} exited with code ${proc.exitCode}`);
        }
        const trace: AskRunTrace = {
          ask_id: ask.ask_id,
          arm,
          model: modelLabel,
          round,
          calls: readCallsFromStubLog(callLogPath),
        };
        appendFileSync(outPath, JSON.stringify(trace) + '\n', 'utf8');
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
