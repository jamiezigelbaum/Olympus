type Statement = {
  all(...args: unknown[]): unknown[];
  values(...args: unknown[]): unknown[];
  get(...args: unknown[]): unknown;
  iterate(...args: unknown[]): Iterable<unknown>;
};

export const sqliteReads = new Map<string, number>();

export function countV1Reads<Db extends { query(sql: string): Statement }>(db: Db): Db {
  const wrappers = new WeakMap<Statement, Statement>();
  const query = db.query.bind(db);
  db.query = (sql: string) => {
    const statement = query(sql);
    const cached = wrappers.get(statement);
    if (cached) return cached;
    const record = (count: number) =>
      sqliteReads.set(sql, Math.max(sqliteReads.get(sql) ?? 0, count));
    const { all, values, get, iterate } = statement;
    statement.all = (...args) => {
      const rows = all.apply(statement, args);
      record(rows.length);
      return rows;
    };
    statement.values = (...args) => {
      const rows = values.apply(statement, args);
      record(rows.length);
      return rows;
    };
    statement.get = (...args) => {
      const row = get.apply(statement, args);
      record(row == null ? 0 : 1);
      return row;
    };
    statement.iterate = function* (...args) {
      let count = 0;
      try {
        for (const row of iterate.apply(statement, args)) {
          count++;
          yield row;
        }
      } finally {
        record(count);
      }
    };
    wrappers.set(statement, statement);
    return statement;
  };
  return db;
}

export function runPageProbe(factory: typeof import('../src/read/index.ts').createV1Reader) {
  const { deps, models } = JSON.parse(process.argv[2]!) as {
    deps: Parameters<typeof factory>[0];
    models: string[];
  };
  const snapshot = factory(deps).readDataRoot(deps.v1Roots[0]!, {
    carryVectors: true,
    compatibleEmbeddingModels: new Set(models),
  });
  const items = [];
  const conversations = new Set<string>();
  const folders = new Set<string>();
  for (const {
    source,
    v1_source_id,
    part,
    slot,
    account_external_id,
    batch,
    settlements,
  } of snapshot.batches()) {
    const ids = { source, v1_source_id, part, slot, account_external_id };
    for (const item of batch.items) {
      const settlement = settlements.find(({ external_id }) => external_id === item.external_id);
      // A SQL page boundary may change the output batch boundaries and iteration order.
      const levelRecords = settlement?.level_records.map((record) => JSON.stringify(record)).sort();
      items.push(
        JSON.stringify({ ids, item, settlement: { ...settlement, level_records: levelRecords } }),
      );
    }
    for (const value of batch.conversations ?? [])
      conversations.add(JSON.stringify({ ids, value }));
    for (const value of batch.folders ?? []) folders.add(JSON.stringify({ ids, value }));
  }
  console.log(
    JSON.stringify({
      items: items.sort(),
      conversations: [...conversations].sort(),
      folders: [...folders].sort(),
      rules: snapshot.ownerRules.map((rule) => JSON.stringify(rule)).sort(),
      people: snapshot.people,
      reads: [...sqliteReads.entries()],
    }),
  );
}

export type PageCounterResult = {
  items: string[];
  conversations: string[];
  folders: string[];
  rules: string[];
  people: unknown;
  reads: [string, number][];
};
