import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, test } from '../../../../testkit.ts';

const src = new URL('../../src/', import.meta.url);

function functions(file: ts.SourceFile): ts.FunctionDeclaration[] {
  return file.statements.filter(ts.isFunctionDeclaration);
}

function parse(path: string) {
  return ts.createSourceFile(
    path,
    readFileSync(new URL(path, src), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
}

test('the lane uses one exported synchronous layout walk', () => {
  const name = 'walkPathUnderDataDir';
  const laneFiles = ['connectors', 'queue', 'people'].flatMap((dir) =>
    readdirSync(new URL(dir, src))
      .filter((path) => path.endsWith('.ts'))
      .map((path) => join(dir, path)),
  );
  const homes = ['layout-walk.ts', ...laneFiles]
    .filter((path) => existsSync(new URL(path, src)))
    .flatMap((path) =>
      functions(parse(path))
        .filter((fn) => fn.name?.text === name)
        .map(() => path),
    );
  expect(homes).toEqual(['layout-walk.ts']);
  const file = parse('layout-walk.ts');
  const walker = functions(file).find((fn) => fn.name?.text === name)!;
  const modifiers = walker.modifiers?.map((mod) => mod.kind) ?? [];
  expect(modifiers).toContain(ts.SyntaxKind.ExportKeyword);
  expect(modifiers).not.toContain(ts.SyntaxKind.AsyncKeyword);
  expect(file.text).not.toMatch(/['"](?:node:)?fs\/promises['"]|\b(?:async|await)\s+|\bPromise\b/);

  for (const path of ['connectors/local-files.ts', 'connectors/helpers.ts', 'queue/prepare.ts']) {
    const caller = parse(path);
    expect(caller.text).toMatch(/from ['"]\.\.\/layout-walk\.ts['"]/);
  }
  for (const path of laneFiles) {
    // A component walk requires a realpath comparison or directory stat inside a loop.
    const tree = parse(path);
    function inspect(node: ts.Node) {
      if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node)) {
        const body = node.statement.getText(tree);
        expect({ path, walks: /\b(?:realpath(?:Sync)?|lstatSync)\s*\(/.test(body) }).toEqual({
          path,
          walks: false,
        });
      }
      ts.forEachChild(node, inspect);
    }
    inspect(tree);
  }
});
