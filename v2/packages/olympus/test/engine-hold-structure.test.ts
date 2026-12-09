import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { walkFiles } from '../../../scripts/boundaries/types.ts';
import { lineOf, parseSourceFile } from '../../../scripts/check-boundaries-ast.ts';
import { expect, test } from '../../../testkit.ts';

test('must-hold: the data-folder hold has no release path', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const holdFiles = new Set([
    'packages/lifecycle/src/data-folder-hold.ts',
    'packages/olympus/src/engine/daemon.ts',
    'packages/olympus/src/engine/deps.ts',
    'packages/olympus/src/engine/unlock.ts',
  ]);
  const forbidden: string[] = [];
  const flockCalls: string[] = [];
  for (const file of walkFiles(root)) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const path = relative(root, file);
    const raw = readFileSync(file, 'utf8');
    if (!holdFiles.has(path) && !raw.includes('flock') && !raw.includes('LOCK_' + 'UN')) continue;
    const source = parseSourceFile(path, raw);
    function visit(node: ts.Node) {
      const location = () => `${path}:${lineOf(source, node.getStart(source))}`;
      if (ts.isIdentifier(node) && node.text === 'LOCK_' + 'UN') forbidden.push(location());
      // Release operations for other kinds of resources are outside the folder hold.
      if (
        holdFiles.has(path) &&
        ts.isIdentifier(node) &&
        (node.text === 'release' || node.text === 'released')
      ) {
        forbidden.push(location());
      }
      if (path.includes('/src/') && ts.isCallExpression(node)) {
        const callee = node.expression;
        if (
          (ts.isIdentifier(callee) && callee.text === 'flock') ||
          (ts.isPropertyAccessExpression(callee) && callee.name.text === 'flock')
        ) {
          flockCalls.push(location());
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect({ forbidden, flockSites: flockCalls.length }).toEqual({ forbidden: [], flockSites: 1 });
});
