import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import { test, withTempDir } from '../../../../testkit.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { deps } from './stepback-fixtures.ts';

test('Rule 8 structure: SqliteStatement.all requires a numeric bound before the bindings', async () => {
  const path = new URL('../../src/store/driver.ts', import.meta.url);
  const source = ts.createSourceFile(
    'driver.ts',
    await readFile(path, 'utf8'),
    ts.ScriptTarget.Latest,
  );
  const statement = source.statements.find(
    (node): node is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(node) && node.name.text === 'SqliteStatement',
  );
  assert.ok(statement, 'the store SQLite statement interface exists');
  const all = statement.members.filter(
    (node): node is ts.MethodSignature =>
      ts.isMethodSignature(node) && node.name.getText(source) === 'all',
  );
  assert.ok(all.length > 0, 'the explicit bounded all method exists');
  for (const method of all) {
    const first = method.parameters[0];
    assert.ok(
      first?.type?.kind === ts.SyntaxKind.NumberKeyword &&
        !first.dotDotDotToken &&
        !first.questionToken &&
        !first.initializer,
      `SQLite read accepts no explicit row bound: ${method.getText(source)}`,
    );
  }
});

test('Rule 8 driver: all rejects one row past the caller bound and names the statement', async () => {
  await withTempDir('l1-driver-bound-', async (dir) => {
    const store = await openStore(dir, deps);
    await store.close();
    const db = await openDatabase(join(dir, 'olympus.db'), { ...deps, readonly: true });
    try {
      const stmt = db.prepare(
        'SELECT 1 AS fixture UNION ALL SELECT 2 UNION ALL SELECT 3',
        'synthetic_three_rows',
      );
      // Runtime assertions also run against the earlier signature while this test is red.
      const all = (args: number[]) => Reflect.apply(stmt.all, stmt, args);
      assert.throws(() => all([2]), { name: 'RangeError', message: /synthetic_three_rows/ });
      assert.deepEqual(all([3]), [{ fixture: 1 }, { fixture: 2 }, { fixture: 3 }]);
      assert.throws(() => all([]), 'leaving out the bound must fail');
    } finally {
      db.close();
    }
  });
});

test('Rule 8 driver: SQLite stops at the overflow row instead of materializing the rest', async () => {
  await withTempDir('l1-driver-stop-row-', async (dir) => {
    const store = await openStore(dir, deps);
    await store.close();
    const db = await openDatabase(join(dir, 'olympus.db'), { ...deps, readonly: true });
    try {
      // The fourth row raises SQLite's integer overflow. A two-row read must
      // fail on the third row with the driver's named RangeError instead.
      const stmt = db.prepare(
        'SELECT 1 AS fixture UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT abs(-9223372036854775808)',
        'synthetic_stop_at_third_row',
      );
      assert.throws(() => Reflect.apply(stmt.all, stmt, [2]), {
        name: 'RangeError',
        message: /synthetic_stop_at_third_row/,
      });
    } finally {
      db.close();
    }
  });
});

test('Rule 8 structure: pragma cannot return an unbounded table listing', async () => {
  await withTempDir('l1-driver-pragma-', async (dir) => {
    const store = await openStore(dir, deps);
    await store.close();
    const db = await openDatabase(join(dir, 'olympus.db'), { ...deps, readonly: true });
    try {
      const pragma: unknown = Reflect.get(db, 'pragma');
      if (typeof pragma !== 'function') return;
      let result: unknown;
      try {
        result = Reflect.apply(pragma, db, ['table_list']);
      } catch {
        return; // Refusing arbitrary read PRAGMAs also closes this entry point.
      }
      assert.ok(!Array.isArray(result) || result.length <= 1, 'pragma accepted an unbounded read');
    } finally {
      db.close();
    }
  });
});
