#!/usr/bin/env bun
/**
 * MCP server for M0 Test 13 (Tool Result Truncation).
 *
 * Exposes `m0_truncation_probe`, which returns 50,000 characters of synthetic
 * text with a numbered marker every 1,000 characters (`<<M0_T13_MARKER_000>>`
 * through `<<M0_T13_MARKER_050>>`).
 *
 * Usage:
 *   # Stdio (for Claude Code --mcp-config):
 *   bun run v2/proving-ground/m0/host/test13-tool-truncation/mcp-server.ts
 *
 *   # HTTP:
 *   bun run v2/proving-ground/m0/host/test13-tool-truncation/mcp-server.ts --http 4313
 */

import {
  startHttpMcpServer,
  startStdioMcpServer,
  type McpServerConfig,
  type McpToolDefinition,
} from '../common/mcp-stdio-http.ts';
import {
  buildTruncationPayload,
  DEFAULT_STEP_CHARS,
  DEFAULT_TOTAL_CHARS,
} from './payload.ts';

export const TRUNCATION_TOOL_NAME = 'm0_truncation_probe';

export const TRUNCATION_TOOL_DEF: McpToolDefinition = {
  name: TRUNCATION_TOOL_NAME,
  description: 'Returns 50,000 characters of made-up text containing numbered markers <<M0_T13_MARKER_000>> through <<M0_T13_MARKER_050>> every 1,000 characters. Used to measure tool-result size limits.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      total_chars: {
        type: 'integer',
        minimum: 1000,
        maximum: 200000,
        description: 'Total character length to return (default 50000).',
      },
      step_chars: {
        type: 'integer',
        minimum: 100,
        maximum: 10000,
        description: 'Characters between markers (default 1000).',
      },
    },
  },
};

export function createTest13McpConfig(): McpServerConfig {
  return {
    name: 'olympus-m0-test13-truncation',
    version: '0.1.0',
    tools: [TRUNCATION_TOOL_DEF],
    onToolCall(_name, args) {
      const total = typeof args.total_chars === 'number' && Number.isInteger(args.total_chars)
        ? args.total_chars
        : DEFAULT_TOTAL_CHARS;
      const step = typeof args.step_chars === 'number' && Number.isInteger(args.step_chars)
        ? args.step_chars
        : DEFAULT_STEP_CHARS;
      return {
        content: [{ type: 'text', text: buildTruncationPayload(total, step) }],
      };
    },
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let httpPort: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--http') {
      httpPort = Number(argv[++i]);
      if (!Number.isInteger(httpPort) || httpPort < 0 || httpPort > 65535) {
        console.error('Error: --http requires a valid port');
        process.exit(2);
      }
    }
  }
  const config = createTest13McpConfig();
  if (httpPort !== undefined) {
    const started = await startHttpMcpServer(config, httpPort);
    console.error(JSON.stringify({ ready: true, url: started.url }));
  } else {
    startStdioMcpServer(config);
  }
}
