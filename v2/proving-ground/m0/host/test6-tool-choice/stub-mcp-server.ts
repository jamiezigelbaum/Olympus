#!/usr/bin/env bun
/**
 * Stub MCP tool server for M0 Test 6 (Arm A vs Arm B).
 *
 * Holds zero data and returns deterministic made-up results. Records every
 * tool call to `--log` (JSONL) so runs through Claude Code or any MCP client
 * can be scored deterministically by `scorer.ts`.
 *
 * Usage:
 *   # Stdio mode (for Claude Code --mcp-config):
 *   bun run v2/proving-ground/m0/host/test6-tool-choice/stub-mcp-server.ts --arm A --log /tmp/t6-a.jsonl
 *
 *   # HTTP mode:
 *   bun run v2/proving-ground/m0/host/test6-tool-choice/stub-mcp-server.ts --arm B --http 4316 --log /tmp/t6-b.jsonl
 *
 *   # Prefixed names (olympus_list, olympus_read, ...):
 *   ... --arm B --tool-prefix olympus_
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  startHttpMcpServer,
  startStdioMcpServer,
  type McpServerConfig,
} from '../common/mcp-stdio-http.ts';
import { cannedResponseForCall } from './canned-responses.ts';
import { toolsForArm, type ToolArm } from './tool-defs.ts';

export interface StubCallLogEntry {
  ts_ms: number;
  arm: ToolArm;
  session_tag: string | null;
  tool: string;
  arguments: Record<string, unknown>;
}

export function createTest6McpConfig(options: {
  arm: ToolArm;
  toolPrefix?: string;
  logPath?: string;
  sessionTag?: string;
  onRecord?: (entry: StubCallLogEntry) => void;
}): McpServerConfig {
  const { arm, toolPrefix, logPath, sessionTag, onRecord } = options;
  return {
    name: `olympus-m0-test6-arm-${arm.toLowerCase()}`,
    version: '0.1.0',
    tools: toolsForArm(arm, toolPrefix),
    onToolCall(name, args) {
      const entry: StubCallLogEntry = {
        ts_ms: Date.now(),
        arm,
        session_tag: sessionTag ?? null,
        tool: name,
        arguments: args,
      };
      if (logPath) {
        mkdirSync(dirname(logPath), { recursive: true });
        appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
      }
      onRecord?.(entry);
      return cannedResponseForCall(name, args);
    },
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let arm: ToolArm = 'A';
  let logPath: string | undefined;
  let httpPort: number | undefined;
  let sessionTag: string | undefined;
  let toolPrefix: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--arm') {
      const val = (argv[++i] ?? '').toUpperCase();
      if (val !== 'A' && val !== 'B') {
        console.error('Error: --arm must be A or B');
        process.exit(2);
      }
      arm = val;
    } else if (flag === '--log') {
      logPath = argv[++i];
    } else if (flag === '--http') {
      httpPort = Number(argv[++i]);
      if (!Number.isInteger(httpPort) || httpPort < 0 || httpPort > 65535) {
        console.error('Error: --http requires a valid port');
        process.exit(2);
      }
    } else if (flag === '--session-tag') {
      sessionTag = argv[++i];
    } else if (flag === '--tool-prefix') {
      toolPrefix = argv[++i] || undefined;
    }
  }

  const config = createTest6McpConfig({
    arm,
    ...(toolPrefix ? { toolPrefix } : {}),
    ...(logPath ? { logPath } : {}),
    ...(sessionTag ? { sessionTag } : {}),
  });

  if (httpPort !== undefined) {
    const started = await startHttpMcpServer(config, httpPort);
    console.error(JSON.stringify({ ready: true, arm, url: started.url, tools: config.tools.length }));
  } else {
    startStdioMcpServer(config);
  }
}
