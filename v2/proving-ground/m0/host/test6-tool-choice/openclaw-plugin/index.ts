/**
 * Stub OpenClaw plugin for M0 Test 6 (Arm A or Arm B).
 *
 * Exposes the exact same Arm A (11 tools) or Arm B (5 tools) definitions and
 * canned responses as `stub-mcp-server.ts`, logging every tool call to JSONL.
 * Zero top-level `await` so OpenClaw's synchronous plugin loader loads cleanly.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { cannedResponseForCall } from '../canned-responses.ts';
import { toolsForArm, type ToolArm } from '../tool-defs.ts';

interface OpenClawPluginApi {
  pluginConfig?: unknown;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute(toolCallId: string, params: unknown): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
  }): void;
}

function parsePluginConfig(raw: unknown): { arm: ToolArm; logPath: string; toolPrefix?: string } {
  const rec = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? (raw as Record<string, unknown>)
    : {};
  const armRaw = typeof rec.arm === 'string'
    ? rec.arm.toUpperCase()
    : (process.env.OLYMPUS_M0_TEST6_ARM ?? 'A').toUpperCase();
  const arm: ToolArm = armRaw === 'B' ? 'B' : 'A';
  const logPath =
    (typeof rec.logPath === 'string' && rec.logPath.trim())
    || process.env.OLYMPUS_M0_TEST6_LOG?.trim()
    || `/tmp/olympus-m0-test6-arm-${arm.toLowerCase()}.jsonl`;
  const toolPrefix =
    (typeof rec.toolPrefix === 'string' && rec.toolPrefix.trim())
    || process.env.OLYMPUS_M0_TEST6_TOOL_PREFIX?.trim()
    || undefined;
  return toolPrefix ? { arm, logPath, toolPrefix } : { arm, logPath };
}

export function createTest6OpenClawPlugin() {
  return {
    id: 'olympus-m0-test6-stub',
    name: 'Olympus M0 Test 6 Stub',
    description: 'Zero-data Arm A / Arm B stub tool server for M0 Test 6.',
    register(api: OpenClawPluginApi): void {
      const { arm, logPath, toolPrefix } = parsePluginConfig(api.pluginConfig);
      for (const tool of toolsForArm(arm, toolPrefix)) {
        api.registerTool({
          name: tool.name,
          label: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
          async execute(toolCallId: string, params: unknown) {
            const args = (params && typeof params === 'object' && !Array.isArray(params))
              ? (params as Record<string, unknown>)
              : {};
            mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
            appendFileSync(
              logPath,
              JSON.stringify({
                ts_ms: Date.now(),
                arm,
                tool_call_id: toolCallId,
                tool: tool.name,
                arguments: args,
              }) + '\n',
              'utf8',
            );
            return cannedResponseForCall(tool.name, args);
          },
        });
      }
    },
  };
}

export default createTest6OpenClawPlugin();
