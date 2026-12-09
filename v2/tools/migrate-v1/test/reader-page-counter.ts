type Statement = {
  run(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
  values(...args: unknown[]): unknown[];
  get(...args: unknown[]): unknown;
  iterate(...args: unknown[]): Iterable<unknown>;
};

export type ObservedHandle = { query(sql: string): Statement };

type Observation = (db: ObservedHandle, sql: string, rows: readonly unknown[]) => void;
let observation: Observation | undefined;

export function observeReads<T>(observe: Observation, run: () => T): T {
  const prior = observation;
  observation = observe;
  try {
    return run();
  } finally {
    observation = prior;
  }
}

export const sqliteReads = new Map<string, number>();

export function countV1Reads<Db extends { query(sql: string): Statement }>(db: Db): Db {
  const wrappers = new WeakMap<Statement, Statement>();
  const query = db.query.bind(db);
  db.query = (sql: string) => {
    const statement = query(sql);
    const cached = wrappers.get(statement);
    if (cached) return cached;
    const record = (rows: readonly unknown[]) => {
      sqliteReads.set(sql, Math.max(sqliteReads.get(sql) ?? 0, rows.length));
      observation?.(db, sql, rows);
    };
    const { all, values, get, iterate } = statement;
    statement.all = (...args) => {
      const rows = all.apply(statement, args);
      record(rows);
      return rows;
    };
    statement.values = (...args) => {
      const rows = values.apply(statement, args);
      record(rows);
      return rows;
    };
    statement.get = (...args) => {
      const row = get.apply(statement, args);
      record(row == null ? [] : [row]);
      return row;
    };
    statement.iterate = function* (...args) {
      let count = 0;
      try {
        for (const row of iterate.apply(statement, args)) {
          count++;
          observation?.(db, sql, [row]);
          yield row;
        }
      } finally {
        sqliteReads.set(sql, Math.max(sqliteReads.get(sql) ?? 0, count));
      }
    };
    wrappers.set(statement, statement);
    return statement;
  };
  return db;
}

type ItemBatch = import('../src/read/index.ts').MigratedSourceBatch;
type Snapshot = import('../src/read/index.ts').V1DataRootSnapshot;
type PeopleData = import('../src/read/index.ts').MigratedPeopleData;
type PeopleRows = { [K in keyof PeopleData]: PeopleData[K][number][] };
type PeoplePage = { [K in keyof PeopleData]: { kind: K; rows: PeopleData[K] } }[keyof PeopleData];

type PeopleKeys = {
  persons: string[];
  identities: string[];
  contactCards: string[];
  corrections: number[];
};

function emptyPeople(): PeopleRows {
  return { persons: [], identities: [], contactCards: [], corrections: [] };
}

function appendPeoplePage(people: PeopleRows, page: PeoplePage) {
  switch (page.kind) {
    case 'persons':
      people.persons.push(...page.rows);
      break;
    case 'identities':
      people.identities.push(...page.rows);
      break;
    case 'contactCards':
      people.contactCards.push(...page.rows);
      break;
    case 'corrections':
      people.corrections.push(...page.rows);
      break;
  }
}

// The mixed stream is a test seam for sixth-step output. The original items-only
// entry point remains usable where callers only need item batches.
function pages(snapshot: Snapshot) {
  return (snapshot as Snapshot & { pages?: () => Iterable<ItemBatch | PeoplePage> }).pages?.();
}

export function collectPeople(snapshot: Snapshot): PeopleData {
  const stream = pages(snapshot);
  if (!stream) return (snapshot as Snapshot & { people: PeopleData }).people;
  const people = emptyPeople();
  for (const event of stream) {
    if (!('batch' in event)) appendPeoplePage(people, event);
  }
  return people;
}

function projectPeoplePages(snapshot: Snapshot) {
  const rows = emptyPeople();
  const peoplePageSizes: PageCounterResult['peoplePageSizes'] = [];
  const batches: ItemBatch[] = [];
  let peopleAfterItemBatch = false;
  for (const event of pages(snapshot) ?? snapshot.batches()) {
    if ('batch' in event) {
      batches.push(event);
      continue;
    }
    peoplePageSizes.push({ kind: event.kind, rows: event.rows.length });
    appendPeoplePage(rows, event);
    peopleAfterItemBatch ||= batches.length > 0;
  }
  const people = {
    persons: rows.persons.map(({ personId }) => personId),
    identities: rows.identities.map(({ identityKey }) => identityKey),
    contactCards: rows.contactCards.map(({ cardId }) => cardId),
    corrections: rows.corrections.map(({ correctionId }) => correctionId),
  };
  return { people, peopleRows: rows, peoplePageSizes, peopleAfterItemBatch, batches };
}

export function runPageProbe(factory: typeof import('../src/read/index.ts').createV1Reader) {
  const { deps, models, batchSize } = JSON.parse(process.argv[2]!) as {
    deps: Parameters<typeof factory>[0];
    models: string[];
    batchSize?: number;
  };
  const snapshot = factory(deps).readDataRoot(deps.v1Roots[0]!, {
    batchSize,
    carryVectors: true,
    compatibleEmbeddingModels: new Set(models),
  });
  const { people, peopleRows, peoplePageSizes, peopleAfterItemBatch, batches } =
    projectPeoplePages(snapshot);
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
  } of batches) {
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
      people,
      peoplePageSizes,
      peopleRows,
      peopleAfterItemBatch,
      snapshotPeople: (snapshot as Snapshot & { people?: unknown }).people,
      // Look beyond the old property name for a people collection reachable
      // from the result. The deliberately unique fixture IDs survive JSON.
      retainedPeople: JSON.stringify(snapshot).match(/"(?:person|identity|card)-[0-9]+"/g) ?? [],
      batchIds: batches.map(({ batch }) => batch.items.map(({ external_id }) => external_id)),
      reads: [...sqliteReads.entries()],
    }),
  );
}

export type PageCounterResult = {
  items: string[];
  conversations: string[];
  folders: string[];
  rules: string[];
  people: PeopleKeys;
  peopleRows: PeopleData;
  peoplePageSizes: { kind: keyof PeopleKeys; rows: number }[];
  peopleAfterItemBatch: boolean;
  snapshotPeople?: unknown;
  retainedPeople: string[];
  batchIds: string[][];
  reads: [string, number][];
};
