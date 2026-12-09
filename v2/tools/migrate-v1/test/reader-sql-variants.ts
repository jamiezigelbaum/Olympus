import assert from 'node:assert/strict';
import ts from 'typescript';

type Prepare = (sql: string) => void;

export type VariantBuilders = {
  page: (from: string, cols: string, where?: string, keyCol?: string) => string[];
  inWhere: (keyCol: string, width: number) => string;
  conv: (from: string, col: string) => string[];
  itemKeys: (from: string) => string[];
  existsKey: (from: string) => string;
  ledger: (hasCol: HasColumn) => string;
  embed: (hasCol: HasColumn) => string;
  items: (hasCol: HasColumn) => string[];
  chunks: (hasInHash: boolean, hasMediaCols: boolean) => string;
  jobs: (col: HasColumn) => string;
  folders: (hasAccountId: boolean, hasOrdinal: boolean) => string;
  verdict: (
    prepare: Prepare,
    kind: 'window' | 'sniffer' | 'sniffer-no-hash',
    subjs: string[],
    primary: string | null,
    hashes: string[],
  ) => void;
};

type HasColumn = (name: string) => boolean;

// Compile the SQL expressions from the copied reader. The variant driver supplies
// only the inputs to those expressions, so a change to the reader's SQL reaches SQLite.
export function sqlBuilderExports(file: string, text: string): string {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function find<T extends ts.Node>(scope: ts.Node, match: (node: ts.Node) => node is T): T {
    const matches: T[] = [];
    function visit(node: ts.Node) {
      if (match(node)) matches.push(node);
      ts.forEachChild(node, visit);
    }
    visit(scope);
    assert.equal(matches.length, 1, `Expected one SQL builder node in ${file}: ${matches.length}`);
    return matches[0]!;
  }
  const fn = (name: string) =>
    find(
      source,
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) && node.name?.text === name,
    );
  const vars = (owner: string, ...names: string[]) =>
    names
      .map((name) =>
        find(
          fn(owner),
          (node): node is ts.VariableDeclaration =>
            ts.isVariableDeclaration(node) && node.name.getText(source) === name,
        ).getText(source),
      )
      .map((decl) => `const ${decl};`)
      .join('\n');
  const pages = (owner: string) =>
    `${vars(owner, 'firstSql', 'nextSql')}\nreturn [firstSql, nextSql];`;

  switch (file) {
    case 'v1-sql.ts':
      return `
export function auditPage(fromClause, cols, whereSql = '', keyCol = 'rowid') {
  ${pages('streamRowidPages')}
}
export function auditInWhere(keyCol, width) {
  const slice = Array(width).fill('');
  const extraWhere = '';
  ${vars('forEachInRow', 'where')}
  return where;
}`;
    case 'v1-verdicts.ts': {
      const body = fn('queryVerdictOneRow').getText(source);
      return `
${body.replace('function queryVerdictOneRow(', 'function auditQueryVerdict(')}
export function auditConv(from, col) {
  ${pages('streamDistinctConvKeys')}
}
export function auditVerdict(prepare, kind, subjs, primary, hashes) {
  const spec = kind === 'window' ? WIN_SPEC : {
    from: 'FROM sniffer_verdicts', col: 'model_subject', expr: SNIFFER_EXPR,
    hasHash: kind === 'sniffer', allowNull: true,
  };
  // Drive the SQL builder through the nonempty aggregate path. No migration
  // runs with these inputs, and the callback prepares against empty SQLite.
  auditQueryVerdict({ get(sql) { prepare(sql); return { cnt: 1 }; } }, spec, subjs, primary, hashes);
}`;
    }
    case 'v1-sidecars.ts': {
      const ledger = fn('buildLedgerAggSql');
      const projection = find(ledger, (node): node is ts.ReturnStatement =>
        ts.isReturnStatement(node),
      );
      const exists = find(
        fn('existsKeyRow'),
        (node): node is ts.CallExpression =>
          ts.isCallExpression(node) && node.expression.getText(source) === 'db.get',
      );
      return `
export function auditItemKeys(from) {
  ${vars('streamDistinctItemKeys', 'grp')}
  ${pages('streamDistinctItemKeys')}
}
export function auditExistsKey(from) { return ${exists.arguments[0]!.getText(source)}; }
export function auditLedger(hasCol) {
  ${vars('buildLedgerAggSql', 'optClaim')}
  ${projection.getText(source)}
}
export function auditEmbed(hasCol) {
  ${vars('openStoreHandle', 'optEm').replace("columnExists(db, 'embedding_models', c)", 'hasCol(c)')}
  ${vars('openStoreHandle', 'cols')}
  return cols;
}
export function auditItems(hasCol) {
  const hasItems = true, hasChunks = true;
  ${vars(
    'openStoreHandle',
    'opt',
    'convCol',
    'conv',
    'itemCols',
    'repSql',
    'repChunkSql',
  ).replaceAll("columnExists(db, 'items', ", 'hasCol(')}
  return [repSql, repChunkSql];
}
export function auditChunks(hasInHash, hasMediaCols) {
  const hasChunks = true;
  ${vars('openStoreHandle', 'chunkCols')}
  return chunkCols;
}`;
    }
    case 'v1-aux.ts':
      return `
export function auditJobs(col) {
  const hasJobs = true;
  ${vars('openV1ExtractionReader', 'hasAccountScope', 'hasSourceVersion', 'hasUpdatedAt', 'errCol', 'extKindCol', 'jobSql')}
  return jobSql;
}
export function auditFolders(hasAccountId, hasOrdinal) {
  ${vars('openV1XFolderReader', 'sql')}
  return sql;
}`;
    default:
      return '';
  }
}

// Explore both answers to each distinct column check, including combinations.
function columnProfiles<T>(build: (hasColumn: HasColumn) => T, visit: (value: T) => void) {
  const choices = new Map<string, boolean>();
  const missingChoice = Symbol('column choice');
  function walk() {
    let next = '';
    try {
      visit(
        build((name) => {
          const value = choices.get(name);
          if (value !== undefined) return value;
          next = name;
          throw missingChoice;
        }),
      );
      return;
    } catch (error) {
      if (error !== missingChoice) throw error;
    }
    for (const present of [false, true]) {
      choices.set(next, present);
      walk();
    }
    choices.delete(next);
  }
  walk();
}

export function prepareSqlVariants(
  build: VariantBuilders,
  pageSize: number,
  prepare: (sql: string, at: string) => void,
) {
  const pages = (sql: string[]) => sql.forEach((s) => prepare(s, 'v1-sql.ts:streamRowidPages'));
  for (const table of ['items', 'secret_locations']) {
    const from = `FROM ${table}`;
    for (const sql of [...build.itemKeys(from), build.existsKey(from)])
      prepare(sql, 'v1-sidecars.ts:item scan');
  }
  for (const table of [
    'tier_items',
    'tier_copies',
    'tier_overrides',
    'tier_write_intents',
    'secret_locations',
  ]) {
    for (const sql of build.conv(`FROM ${table}`, 'conversation_key'))
      prepare(sql, 'v1-verdicts.ts:streamDistinctConvKeys');
  }
  for (const col of ['normalized_conversation', "COALESCE(provider_conversation_id, '')"]) {
    for (const sql of build.conv('FROM items', col))
      prepare(sql, 'v1-verdicts.ts:streamDistinctConvKeys');
  }
  columnProfiles(build.ledger, (sql) => prepare(sql, 'v1-sidecars.ts:buildLedgerAggSql'));
  columnProfiles(build.embed, (cols) => pages(build.page('FROM embedding_models', cols)));
  columnProfiles(build.items, (sqls) => {
    for (const sql of sqls) prepare(sql, 'v1-sidecars.ts:openStoreHandle');
  });
  for (const hasInHash of [false, true]) {
    for (const hasMediaCols of [false, true]) {
      pages(
        build.page(
          'FROM chunks',
          build.chunks(hasInHash, hasMediaCols),
          'item_pk = ?',
          'chunk_index',
        ),
      );
    }
  }
  for (let width = 1; width <= pageSize; width++) {
    pages(
      build.page(
        'FROM chunk_embeddings',
        'chunk_pk, item_pk, model_id, content_hash, embedding',
        build.inWhere('chunk_pk', width),
      ),
    );
    pages(
      build.page(
        'FROM media_judgments',
        'media_sha256, verdict',
        build.inWhere('media_sha256', width),
      ),
    );
  }
  columnProfiles(build.jobs, (sql) => prepare(sql, 'v1-aux.ts:openV1ExtractionReader'));
  for (const hasAccountId of [false, true]) {
    for (const hasOrdinal of [false, true])
      prepare(build.folders(hasAccountId, hasOrdinal), 'v1-aux.ts:openV1XFolderReader');
  }
}

export function prepareVerdictVariants(
  build: VariantBuilders,
  pageSize: number,
  prepare: Prepare,
  shard: number,
  shards: number,
) {
  const primary = 'primary';
  const subjs = Array(pageSize).fill('other') as string[];
  const hashes = Array(pageSize * 2).fill('hash') as string[];
  // A primary-bearing subject page can have any width. Each hash-list
  // width changes the SQL, including the final slice of a multi-page list.
  for (const kind of ['window', 'sniffer', 'sniffer-no-hash'] as const) {
    for (let width = shard + 1; width <= pageSize; width += shards) {
      const rest = subjs.slice(0, width - 1);
      const subjects = [primary, ...rest];
      build.verdict(prepare, kind, subjs.slice(0, width), null, []);
      build.verdict(prepare, kind, subjects, primary, []);
      if (kind === 'sniffer-no-hash') continue;
      for (let hashWidth = 1; hashWidth <= pageSize; hashWidth++)
        build.verdict(prepare, kind, subjects, primary, hashes.slice(0, hashWidth));
    }
    if (shard !== 0 || kind === 'sniffer-no-hash') continue;
    // In the overflow branch the subject aggregate and each hash aggregate
    // are separate statements. Their widths do not form a Cartesian product.
    const overflow = new Set<string>();
    const collect = (sql: string) => overflow.add(sql);
    for (let width = 1; width <= pageSize; width++)
      build.verdict(collect, kind, subjs.slice(0, width), null, hashes);
    for (let width = 1; width <= pageSize; width++)
      build.verdict(collect, kind, [primary], primary, hashes.slice(0, pageSize + width));
    overflow.forEach(prepare);
  }
}
