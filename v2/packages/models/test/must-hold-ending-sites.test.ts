import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, fail, test } from '../../../testkit.ts';

interface Site {
  kind: string;
  location: string;
  owner: string;
}

const src = fileURLToPath(new URL('../src/', import.meta.url));
const namedSites: Readonly<Record<string, string>> = {
  modelError: 'model error',
  cancelledError: 'cancelled error',
  setProof: 'set proof',
  clearProof: 'clear proof',
  settle: 'settle reservation',
  releaseReservation: 'release reservation',
};

function callKind(call: ts.CallExpression): string | undefined {
  const expression = call.expression;
  if (ts.isIdentifier(expression)) return namedSites[expression.text];
  if (!ts.isPropertyAccessExpression(expression)) return undefined;
  const method = expression.name.text;
  const receiver = expression.expression.getText();
  if (receiver === 'preflightState') {
    if (method === 'set') return 'set proof';
    if (method === 'delete' || method === 'clear') return 'clear proof';
  }
  if (receiver === 'spendGate' && method === 'release') return 'release reservation';
  return namedSites[method];
}

function findSites(path: string, text: string): Site[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const sites: Site[] = [];
  function location(node: ts.Node) {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    return `${path}:${line + 1}`;
  }
  function visit(node: ts.Node, owner: string) {
    const inside = ts.isFunctionLike(node) ? location(node) : owner;
    if (ts.isCallExpression(node)) {
      const kind = callKind(node);
      if (kind) sites.push({ kind, location: location(node), owner: inside });
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  }
  visit(file, path);
  return sites;
}

test('must-hold: structural ownership of transport ending call sites', async () => {
  const files = await readdir(src, { recursive: true, withFileTypes: true });
  const scans = files.filter((entry) => entry.isFile() && entry.name.endsWith('.ts'));
  const all = await Promise.all(
    scans.map(async (entry) => {
      const path = join(entry.parentPath, entry.name);
      return findSites(relative(src, path), await readFile(path, 'utf8'));
    }),
  );
  const sites = all.flat();
  function one(kind: string) {
    const matches = sites.filter((site) => site.kind === kind);
    if (matches.length !== 1) {
      fail(
        `Expected one ${kind} call site, found ${matches.length}: ${matches.map((s) => s.location).join(', ')}`,
      );
    }
    return matches[0]!;
  }
  const ending = one('model error').owner;
  expect(one('cancelled error').owner).toBe(ending);
  expect(one('clear proof').owner).toBe(ending);
  expect(one('settle reservation').owner).toBe(ending);
  const releases = sites.filter((site) => site.kind === 'release reservation');
  if (releases.length > 0) expect(one('release reservation').owner).toBe(ending);
  expect(one('set proof').owner).not.toBe(ending);
  expect(ending).toMatch(/^providers\//);
});

test('must-hold: structural phase ownership belongs to the ending row', async () => {
  const phases = new Set([
    'check',
    'admit',
    'prove',
    'leave',
    'headers',
    'body',
    'settle',
    'route',
  ]);
  const files = await readdir(src, { recursive: true, withFileTypes: true });
  const violations: string[] = [];
  for (const entry of files) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const path = join(entry.parentPath, entry.name);
    const file = ts.createSourceFile(path, await readFile(path, 'utf8'), ts.ScriptTarget.Latest);
    function inspect(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(file);
        const [first, second] = node.arguments;
        const namedEnding = first && ts.isStringLiteral(first) && first.text.includes(': ');
        const positionalPhase = second && ts.isStringLiteral(second) && phases.has(second.text);
        if ((namedEnding || callee === 'end' || callee === 'finishCall') && positionalPhase) {
          if (!namedEnding || !first.text.startsWith('any: ')) report(node);
        }
        if (callee === 'finishCall') {
          for (const arg of node.arguments) {
            if (!ts.isObjectLiteralExpression(arg)) continue;
            const phase = arg.properties.find((prop) => prop.name?.getText(file) === 'phase');
            const ending = arg.properties.find((prop) => prop.name?.getText(file) === 'ending');
            if (!phase) continue;
            const key = ending && ts.isPropertyAssignment(ending) ? ending.initializer : first;
            if (!key || !ts.isStringLiteral(key) || !key.text.startsWith('any: ')) report(phase);
          }
        }
      }
      ts.forEachChild(node, inspect);
    }
    function report(node: ts.Node) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
      violations.push(`${relative(src, path)}:${line + 1} ${node.getText(file).split('\n')[0]}`);
    }
    inspect(file);
  }
  if (violations.length > 0) fail(violations.join('\n'));
});
