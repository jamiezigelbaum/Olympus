/**
 * Regenerates arm-c-tool-table.ts from a pinned checkout of the 2.0 tool table.
 *
 *   bun gen-arm-c-tool-table.ts <checkout-root> <source-id,...>
 *
 * <checkout-root> must be a clean checkout at the commit to record (its HEAD is written into the
 * file). The table is built with createToolTable({ limits: DEFAULT_LIMITS, registry }) where the
 * registry holds the given source ids: the stub world's connected sources, so the model sees the
 * same registry ids a real install would list.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [root, idsArg] = process.argv.slice(2);
if (!root || !idsArg) {
  console.error('Usage: bun gen-arm-c-tool-table.ts <checkout-root> <source-id,...>');
  process.exit(2);
}
const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--', 'v2/packages')) throw new Error('checkout has local changes under v2/packages');
const commit = git('rev-parse', 'HEAD');
const sourcePath = 'v2/packages/olympus/src/surfaces/tools.ts';

const { createToolTable } = await import(join(root, sourcePath));
const { DEFAULT_LIMITS } = await import(join(root, 'v2/packages/memory-core/src/limits.ts'));
const { createConnectorRegistry } = await import(join(root, 'v2/packages/memory-core/src/connectors/registry.ts'));

const ids = idsArg.split(',').map((s) => s.trim()).filter(Boolean);
const registry = createConnectorRegistry(
  ids.map((sourceId) => ({
    sourceId,
    displayName: sourceId,
    logoSvg: '<svg/>',
    auth: { kind: 'none' },
    capabilities: { folders: true, conversations: true, labels: true, senders: true, media: true, children: false },
    ruleGroupings: ['source', 'folder'],
    parts: [],
  })),
);
const tools = (createToolTable({ limits: DEFAULT_LIMITS, registry }) as Array<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}>).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
const builtWith = `createToolTable({ limits: DEFAULT_LIMITS, registry }) from @olympus/memory-core, registry ${ids.join(', ')}`;

const table = {
  source_commit: commit,
  source_path: sourcePath,
  built_with: builtWith,
  serialized_chars: JSON.stringify(tools).length,
  tools,
};

const out = `/**
 * Arm C for M0 test 6: the real Olympus 2.0 tool table, generated (not hand-copied) by
 * gen-arm-c-tool-table.ts from commit ${commit},
 * ${sourcePath}, built with ${builtWith}.
 * \`serialized_chars\` is JSON.stringify of [{name, description, inputSchema}] for the five tools.
 * Regenerate only from a pinned commit; this file is plain data so the OpenClaw plugin loader
 * (no import.meta, no JSON imports) can load it.
 */

export interface ArmCToolTable {
  source_commit: string;
  source_path: string;
  built_with: string;
  serialized_chars: number;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
}

export const ARM_C_TOOL_TABLE: ArmCToolTable = ${JSON.stringify(table, null, 2)};
`;
writeFileSync(join(import.meta.dir, 'arm-c-tool-table.ts'), out);
console.log(`arm-c-tool-table.ts: ${commit} ${tools.length} tools ${table.serialized_chars} chars`);
