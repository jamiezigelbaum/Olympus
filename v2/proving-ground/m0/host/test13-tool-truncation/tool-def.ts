/**
 * The M0 Test 13 tool definition, kept apart from `mcp-server.ts` so the
 * OpenClaw plugin can import it without loading a module that uses
 * `import.meta` (OpenClaw's plugin loader rejects that in imported files).
 */

import type { McpToolDefinition } from '../common/mcp-stdio-http.ts';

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
