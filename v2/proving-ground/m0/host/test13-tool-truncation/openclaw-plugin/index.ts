/**
 * Stub OpenClaw plugin for M0 Test 13 (Tool Result Truncation).
 *
 * Exposes `m0_truncation_probe` returning 50,000 characters with a numbered
 * marker every 1,000 characters. Zero top-level `await`.
 */

import {
  buildTruncationPayload,
  DEFAULT_STEP_CHARS,
  DEFAULT_TOTAL_CHARS,
} from '../payload.ts';
import { TRUNCATION_TOOL_DEF } from '../mcp-server.ts';

interface OpenClawPluginApi {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute(toolCallId: string, params: unknown): Promise<{ content: Array<{ type: 'text'; text: string }> }>;
  }): void;
}

export function createTest13OpenClawPlugin() {
  return {
    id: 'olympus-m0-test13-truncation',
    name: 'Olympus M0 Test 13 Truncation Probe',
    description: 'Returns 50,000 characters of synthetic marked text to measure OpenClaw tool-result retention.',
    register(api: OpenClawPluginApi): void {
      api.registerTool({
        name: TRUNCATION_TOOL_DEF.name,
        label: 'M0 Truncation Probe',
        description: TRUNCATION_TOOL_DEF.description,
        parameters: TRUNCATION_TOOL_DEF.inputSchema,
        async execute(_toolCallId: string, params: unknown) {
          const rec = (params && typeof params === 'object' && !Array.isArray(params))
            ? (params as Record<string, unknown>)
            : {};
          const total = typeof rec.total_chars === 'number' && Number.isInteger(rec.total_chars)
            ? rec.total_chars
            : DEFAULT_TOTAL_CHARS;
          const step = typeof rec.step_chars === 'number' && Number.isInteger(rec.step_chars)
            ? rec.step_chars
            : DEFAULT_STEP_CHARS;
          return {
            content: [{ type: 'text', text: buildTruncationPayload(total, step) }],
          };
        },
      });
    },
  };
}

export default createTest13OpenClawPlugin();
