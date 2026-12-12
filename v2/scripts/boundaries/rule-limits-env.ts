// Rule 9 boundary checks: DEFAULT_LIMITS confinement and process.env / Bun.env entry-point allowlist.

import ts from 'typescript';
import { inspectLimitsAuthority, isEnvRoot } from '../check-boundaries-ast.ts';
import { findDefaultLimitsViolations } from '../check-boundaries-limits.ts';
import { isProductScope, isTestOrConformance, type AddBreach } from './types.ts';

export const ENTRY_POINTS = new Set([
  'packages/olympus/src/engine/main.ts',
  'packages/olympus/src/surfaces/cli/main.ts',
  'packages/olympus/src/surfaces/mcp/server.ts',
  'packages/olympus/src/surfaces/openclaw/plugin.ts',
  'packages/relay-bridge/src/main.ts',
  'tools/migrate-v1/src/main.ts',
]);
const AMBIENT_CALLS = new Set(['homedir', 'tmpdir']);

export interface Rule9FileFlags {
  readonly checkRule9Env: boolean;
}

export function prepareRule9File(params: {
  readonly rootDir: string;
  readonly rel: string;
  readonly sf: ts.SourceFile;
  readonly add: AddBreach;
}): Rule9FileFlags {
  const { rootDir, rel, sf, add } = params;

  if (rel === 'packages/memory-core/src/limits.ts') {
    const { count } = inspectLimitsAuthority(sf);
    if (count === null || count === 0) {
      add(9, rel, 1, 'DEFAULT_LIMITS object literal missing or empty in limits.ts');
    }
  }

  if (
    isProductScope(rel) &&
    !isTestOrConformance(rel) &&
    rel !== 'packages/memory-core/src/limits.ts'
  ) {
    for (const hit of findDefaultLimitsViolations(sf, rel, rootDir)) {
      add(9, rel, hit.line, hit.reason);
    }
  }

  return {
    checkRule9Env:
      isProductScope(rel) &&
      !/(^|\/)test\//.test(rel) &&
      !/\.test\.ts$/.test(rel) &&
      !ENTRY_POINTS.has(rel),
  };
}

export function checkRule9AstNode(params: {
  readonly node: ts.Node;
  readonly rel: string;
  readonly line: number;
  readonly flags: Rule9FileFlags;
  readonly add: AddBreach;
}): void {
  const { node, rel, line, flags, add } = params;
  if (!flags.checkRule9Env) return;

  if (isEnvRoot(node)) {
    add(
      9,
      rel,
      line,
      'reads process.env / Bun.env below an entry point (take the value from the caller)',
    );
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : null;
    const isCwd =
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'process' &&
      callee.name.text === 'cwd';
    if (isCwd || (name !== null && AMBIENT_CALLS.has(name))) {
      add(
        9,
        rel,
        line,
        `calls ${isCwd ? 'process.cwd' : name}() below an entry point (take the value from the caller)`,
      );
    }
  }
}
