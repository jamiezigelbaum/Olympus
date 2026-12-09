import { strict as assert } from 'node:assert';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { test, withTempDir } from '../../../../testkit.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import * as writePath from '../../src/store/write-path.ts';
import { LEVEL_SECRET, LEVEL_SECURE, type ItemStatus, type Level } from '../../src/types.ts';
import { at, dbName, source } from './ended-item-fixture.ts';
import { Database } from './sqlite-recorder.ts';

const storeDir = fileURLToPath(new URL('../../src/store/', import.meta.url));

interface NativeStatement {
  run(...args: unknown[]): unknown;
  get(...args: unknown[]): unknown;
}
interface NativeConnection {
  filename: string;
  prepare(sql: string): NativeStatement;
  exec(sql: string): void;
}

const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();

async function traceEnds(
  dir: string,
  exercise: (store: Awaited<ReturnType<typeof openStore>>) => Promise<void>,
) {
  const path = join(dir, dbName);
  const prepare = Database.prototype.prepare;
  const ending = new Set<string>();
  let connection: NativeConnection | undefined;
  Database.prototype.prepare = function (this: NativeConnection, sql: string) {
    if (this.filename === path) connection = this;
    return prepare.call(this, sql);
  };
  const cleanScreen = {
    rulesVersion: 'fixture',
    screen: (input: { body_text: string | null }) => ({
      secret_detected: input.body_text === 'Synthetic screened edit',
      masked_title: null,
      masked_metadata: null,
      rules_version: 'fixture',
    }),
  };
  const store = await (async () => {
    try {
      return await openStore(dir, { limits: DEFAULT_LIMITS, secretScreen: cleanScreen });
    } finally {
      Database.prototype.prepare = prepare;
    }
  })();
  try {
    assert.ok(connection, 'trace must attach to the openStore connection');
    const db = connection;
    db.exec(`
      CREATE TEMP TABLE test_ends (ended INTEGER);
      CREATE TEMP TRIGGER test_ended_insert AFTER INSERT ON main.items
      WHEN new.tier = ${LEVEL_SECRET} OR new.status = 'deleted'
      BEGIN INSERT INTO test_ends VALUES (1); END;
      CREATE TEMP TRIGGER test_ended_update AFTER UPDATE ON main.items
      WHEN (old.tier != ${LEVEL_SECRET} AND new.tier = ${LEVEL_SECRET})
        OR (old.status != 'deleted' AND new.status = 'deleted')
      BEGIN INSERT INTO test_ends VALUES (1); END;
    `);
    const count = prepare.call(db, 'SELECT COUNT(*) AS n FROM test_ends');
    db.prepare = (sql) => {
      const statement: NativeStatement = prepare.call(db, sql);
      if (!/\b(?:UPDATE\s+items|INSERT\s+(?:OR\s+\w+\s+)?INTO\s+items)\b/i.test(sql)) {
        return statement;
      }
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        const before = (count.get() as { n: number }).n;
        const result = run(...args);
        if ((count.get() as { n: number }).n > before) ending.add(normalize(sql));
        return result;
      };
      return statement;
    };
    await exercise(store);
    return ending;
  } finally {
    await store.close();
  }
}

function sqlText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return (
      node.head.text +
      node.templateSpans
        .map(
          ({ expression, literal }) =>
            (expression.getText() === 'LEVEL_SECRET' ? LEVEL_SECRET : '?') + literal.text,
        )
        .join('')
    );
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = sqlText(node.left);
    const right = sqlText(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

async function endStatementSites(observed: ReadonlySet<string>) {
  const files = await readdir(storeDir, { recursive: true, withFileTypes: true });
  const sites: string[] = [];
  const literalEnd =
    /^UPDATE items SET\b(?:(?!\bWHERE\b).)*\b(?:tier\s*=\s*30\b|status\s*=\s*'deleted')/i;
  for (const file of files) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    const body = await readFile(path, 'utf8');
    if (file.name.endsWith('.sql')) {
      for (const [index, statement] of body.split(';').entries()) {
        const sql = normalize(statement.replace(/--[^\n]*/g, ''));
        if (literalEnd.test(sql) || observed.has(sql))
          sites.push(`${relative(storeDir, path)} statement ${index + 1}`);
      }
    }
    if (!file.name.endsWith('.ts')) continue;
    const fileAst = ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      const value = sqlText(node);
      if (value !== undefined) {
        const sql = normalize(value);
        if (literalEnd.test(sql) || observed.has(sql)) {
          const line = fileAst.getLineAndCharacterOfPosition(node.getStart(fileAst)).line + 1;
          sites.push(`${relative(storeDir, path)}:${line}`);
          return;
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(fileAst);
  }
  return sites.sort();
}

test('A42 One statement: Secret and removal share one UPDATE site', async () => {
  await withTempDir('l1-end-statement-', async (dir) => {
    const observed = await traceEnds(dir, async (store) => {
      const account = await store.upsertAccount({
        source,
        external_account_id: 'fixture',
        display_name: 'Fixture',
      });
      const base = {
        account_id: account.id,
        source,
        media_kind: 'text',
        body_text: 'Fixture body',
      } as const;
      const ruled = { ...base, external_id: 'ruled' };
      const { item_id: id } = await store.upsertItem(ruled);
      await store.upsertOwnerRule({
        target_kind: 'item',
        target_id: id,
        tier: LEVEL_SECRET,
        rule_kind: 'tier',
        source_origin: 'dashboard',
      });
      const edited = { ...base, external_id: 'edit' };
      await store.upsertItem(edited);
      await store.upsertItem({
        ...edited,
        message_kind: 'edit',
        body_text: 'Synthetic screened edit',
      });
      const direct = { ...base, external_id: 'direct' };
      await store.importSettledItem({
        ...direct,
        settled_tier: LEVEL_SECRET,
        settled_tier_source: 'manual',
      });
      const removed = { ...base, external_id: 'removed' };
      await store.upsertItem(removed);
      await store.upsertItem({ ...removed, status: 'deleted', deleted_at: at });
      assert.equal((await store.rescreenItem(id)).applied, false);
    });
    const sites = await endStatementSites(observed);
    assert.ok(observed.size > 0, 'trace must see ending writes');
    assert.equal(sites.length, 1, `expected one ending UPDATE, found ${sites.join(', ')}`);
    assert.equal(observed.size, 1, 'the ending writes used multiple SQL statements');
    assert.match([...observed][0]!, /^UPDATE items SET\b/i);
  });
});

// Private implementation seam. This stays out of the openStore package entry point.
// The upsert/edit runner takes a resolved state and an execution callback.
type RunLiveItemStatement = (
  state: { tier: Level; status: ItemStatus },
  run: () => unknown,
) => unknown;

for (const state of [
  { tier: LEVEL_SECRET, status: 'live' },
  { tier: LEVEL_SECURE, status: 'deleted' },
] as const) {
  test(`A42 One statement: the regular writer refuses ${state.tier}/${state.status}`, async () => {
    await withTempDir('l1-live-statement-', async (dir) => {
      const store = await openStore(dir, {
        limits: DEFAULT_LIMITS,
        secretScreen: {
          rulesVersion: 'fixture',
          screen: (input) => ({
            secret_detected: false,
            masked_title: input.title,
            masked_metadata: input.metadata,
            rules_version: 'fixture',
          }),
        },
      });
      try {
        const account = await store.upsertAccount({
          source,
          external_account_id: 'fixture',
          display_name: 'Fixture',
        });
        const { item_id: id } = await store.upsertItem({
          account_id: account.id,
          source,
          external_id: 'item',
          media_kind: 'text',
        });
        const db = await openDatabase(join(dir, dbName), { limits: DEFAULT_LIMITS });
        try {
          const run = Reflect.get(writePath, 'runLiveItemStatement') as
            | RunLiveItemStatement
            | undefined;
          assert.equal(
            typeof run,
            'function',
            'regular item writes have no shared refusing runner',
          );
          const stmt = db.prepare('UPDATE items SET tier = ?, status = ? WHERE id = ?');
          let executions = 0;
          function execute(tier: Level, status: ItemStatus) {
            executions++;
            return stmt.run(tier, status, id);
          }
          run!({ tier: LEVEL_SECURE, status: 'live' }, () => execute(LEVEL_SECURE, 'live'));
          assert.equal(executions, 1, 'the runner must execute an allowed statement');
          assert.throws(() => run!(state, () => execute(state.tier, state.status)));
          assert.equal(executions, 1, 'refusal must precede SQL execution');
        } finally {
          db.close();
        }
      } finally {
        await store.close();
      }
    });
  });
}
