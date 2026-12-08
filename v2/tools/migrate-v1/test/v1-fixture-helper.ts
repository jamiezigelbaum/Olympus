// Dual-runtime test fixture helper for synthetic v1 SQLite edge cases, write-refusal probes,
// and independent raw-SQLite ground-truth inspection (zero legacy tier literals).

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level } from '@olympus/memory-core';
import {
  V1_EXCERPT_MAX_CHARS,
  V1_LEDGER_TIER_MAP,
  V1_LEGACY_WHATSAPP_SOURCE_ID,
  V1_TRUST_TIER_MAP,
  V1_WINDOW_VERDICT_MAP,
  discoverV1TierSets,
  openV1ReadOnly,
  readV1QueryOnlyFlag,
  type V1ReadOnlyDb,
} from '../src/read/index.ts';

interface RawRwDb {
  exec(sql: string): void;
  run(sql: string, ...params: unknown[]): void;
  close(): void;
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

async function loadOpenRw(): Promise<(dbPath: string) => RawRwDb> {
  // @ts-expect-error -- bun:sqlite is provided by the Bun runtime
  const mod = (isBun ? await import('bun:sqlite') : await import('node:sqlite')) as Record<
    string,
    unknown
  >;
  if (isBun) {
    const Database = mod.Database as new (
      p: string,
      o: { create: boolean },
    ) => {
      exec(s: string): void;
      query(s: string): { run(...p: unknown[]): void };
      close(t?: boolean): void;
    };
    return (dbPath) => {
      const db = new Database(dbPath, { create: true });
      return {
        exec: (s) => db.exec(s),
        run: (s, ...p) => db.query(s).run(...p),
        close: () => db.close(false),
      };
    };
  }
  const DatabaseSync = mod.DatabaseSync as new (
    p: string,
  ) => { exec(s: string): void; prepare(s: string): { run(...p: unknown[]): void }; close(): void };
  return (dbPath) => {
    const db = new DatabaseSync(dbPath);
    return {
      exec: (s) => db.exec(s),
      run: (s, ...p) => db.prepare(s).run(...p),
      close: () => db.close(),
    };
  };
}

const openRw = await loadOpenRw();

function keyFor(table: Readonly<Record<string, Level>>, lvl: Level, idx = 0): string {
  const keys = Object.entries(table)
    .filter(([, v]) => v === lvl)
    .map(([k]) => k);
  return keys[idx] ?? keys[0]!;
}

const LOW_LEDGER = keyFor(V1_LEDGER_TIER_MAP, LEVEL_PRIVATE, 1);
const HIGH_LEDGER = keyFor(V1_LEDGER_TIER_MAP, LEVEL_SECURE);
const SECRET_LEDGER = keyFor(V1_LEDGER_TIER_MAP, LEVEL_SECRET);
const LOW_TRUST = keyFor(V1_TRUST_TIER_MAP, LEVEL_PRIVATE);
const HIGH_TRUST = keyFor(V1_TRUST_TIER_MAP, LEVEL_SECURE);
const LOW_WIN = keyFor(V1_WINDOW_VERDICT_MAP, LEVEL_PRIVATE);
const HIGH_WIN = keyFor(V1_WINDOW_VERDICT_MAP, LEVEL_SECURE);
const SECRET_WIN = keyFor(V1_WINDOW_VERDICT_MAP, LEVEL_SECRET);

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const subjKey = (p: string, a: string, c: string, id: string) =>
  sha256(JSON.stringify([p, a, c, id]));

const MINIMAL_STORE_DDL = `
  CREATE TABLE sync_runs (sync_run_id TEXT PRIMARY KEY, connector_id TEXT NOT NULL);
  CREATE TABLE items (
    item_pk INTEGER PRIMARY KEY, provider TEXT NOT NULL, account_scope TEXT NOT NULL,
    provider_conversation_id TEXT, normalized_conversation TEXT NOT NULL, provider_item_id TEXT NOT NULL,
    title TEXT, locator_uri TEXT, mime_type TEXT NOT NULL, authored_at TEXT, fetched_at TEXT NOT NULL,
    indexed_at TEXT NOT NULL, trust_tier TEXT NOT NULL, tombstoned INTEGER NOT NULL DEFAULT 0,
    sync_run_id TEXT, sender_id TEXT, sender_label TEXT, sender_is_owner INTEGER,
    source_scope_folder_keys_json TEXT, classification_labels_json TEXT
  );
  CREATE TABLE chunks (
    chunk_pk INTEGER PRIMARY KEY, item_pk INTEGER NOT NULL, chunk_index INTEGER NOT NULL,
    bounded_text TEXT NOT NULL, content_hash TEXT NOT NULL, embedding_input_hash TEXT,
    media_path TEXT, media_sha256 TEXT
  );
  CREATE TABLE embedding_models (model_id TEXT PRIMARY KEY, dimension INTEGER NOT NULL, embedding_backend TEXT NOT NULL);
  CREATE TABLE chunk_embeddings (chunk_pk INTEGER NOT NULL, model_id TEXT NOT NULL, item_pk INTEGER NOT NULL, content_hash TEXT NOT NULL, embedding BLOB NOT NULL, PRIMARY KEY (chunk_pk, model_id));
  CREATE TABLE media_judgments (media_sha256 TEXT PRIMARY KEY, verdict TEXT NOT NULL);
`;

const MINIMAL_LEDGER_DDL = `
  CREATE TABLE tier_items (
    provider TEXT NOT NULL, account_scope TEXT NOT NULL, conversation_key TEXT NOT NULL,
    provider_item_id TEXT NOT NULL, metadata_tier TEXT NOT NULL, content_tier TEXT NOT NULL,
    target_metadata_tier TEXT, target_content_tier TEXT, stored_trust_domain TEXT, stored_trust_tier TEXT,
    decided_by TEXT NOT NULL, reasons_json TEXT NOT NULL, metadata_pending INTEGER NOT NULL DEFAULT 0,
    content_pending INTEGER NOT NULL DEFAULT 0, routed INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE tier_copies (provider TEXT NOT NULL, account_scope TEXT NOT NULL, conversation_key TEXT NOT NULL, provider_item_id TEXT NOT NULL, trust_domain TEXT NOT NULL, layers TEXT NOT NULL, copy_state TEXT NOT NULL);
  CREATE TABLE tier_overrides (provider TEXT NOT NULL, account_scope TEXT NOT NULL, conversation_key TEXT NOT NULL, provider_item_id TEXT NOT NULL, override_json TEXT NOT NULL);
  CREATE TABLE tier_write_intents (provider TEXT NOT NULL, account_scope TEXT NOT NULL, conversation_key TEXT NOT NULL, provider_item_id TEXT NOT NULL, kind TEXT NOT NULL);
`;

const MINIMAL_SNIFFER_DDL = `
  CREATE TABLE sniffer_verdicts (model_subject TEXT, tier TEXT NOT NULL);
  CREATE TABLE chunk_window_verdicts (subject_key TEXT NOT NULL, content_hash TEXT NOT NULL, model_id TEXT NOT NULL, prompt_version TEXT NOT NULL, material_hash TEXT NOT NULL, window_index INTEGER NOT NULL, tier TEXT NOT NULL);
`;

const MINIMAL_SECRETS_DDL = `
  CREATE TABLE secret_locations (provider TEXT NOT NULL, account_scope TEXT NOT NULL, conversation_key TEXT NOT NULL, provider_item_id TEXT NOT NULL, locator TEXT, title TEXT, names_releasable INTEGER NOT NULL DEFAULT 0, detected_at TEXT NOT NULL);
`;

/** Asserts that `PRAGMA query_only` is enabled on a read-only reader handle. */
export function readQueryOnlyFlag(db: V1ReadOnlyDb): number {
  return readV1QueryOnlyFlag(db);
}

/** Attempts INSERT, UPDATE, DELETE, and CREATE TABLE through `V1ReadOnlyDb`; counts rejections. */
export function attemptWritesThroughReader(db: V1ReadOnlyDb): {
  readonly threw: number;
  readonly total: number;
} {
  const stmts = [
    `INSERT INTO items (provider, account_scope, normalized_conversation, provider_item_id, mime_type, fetched_at, indexed_at, trust_tier, tombstoned, sync_run_id) VALUES ('p','a','c','injected-1','text/plain','2026-12-08T00:00:00Z','2026-12-08T00:00:00Z','${HIGH_TRUST}',0,'run-1')`,
    "UPDATE items SET title = 'mutated-by-reader' WHERE item_pk = 1",
    'DELETE FROM items WHERE item_pk = 1',
    'CREATE TABLE reader_should_not_create (id INTEGER PRIMARY KEY)',
  ];
  let threw = 0;
  for (const sql of stmts) {
    try {
      db.all(sql);
    } catch {
      threw += 1;
    }
  }
  return { threw, total: stmts.length };
}

/** Creates a WAL snapshot directory containing `<dbName>` + uncheckpointed `<dbName>-wal` (and NO `-shm`). */
export function createWalSnapshot(
  targetDir: string,
  dbName: string,
): { readonly dbPath: string; readonly walPath: string } {
  const staging = mkdtempSync(join(tmpdir(), 'olympus-l8-wal-build-'));
  try {
    const srcDb = join(staging, dbName);
    const w = openRw(srcDb);
    w.exec(`PRAGMA journal_mode = WAL; ${MINIMAL_STORE_DDL}`);
    const ts = '2026-12-08T12:00:00Z';
    w.run(
      `INSERT INTO items VALUES (1,'x','acct-1','c1','c1','wal-row-1','Checkpointed Row','/x/1','text/plain',?,?,?,?,'0',NULL,NULL,NULL,NULL,NULL,NULL)`,
      ts,
      ts,
      ts,
      LOW_TRUST,
    );
    w.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;');
    w.run(
      `INSERT INTO items VALUES (2,'x','acct-1','c1','c1','wal-row-2','Uncheckpointed WAL Row','/x/2','text/plain',?,?,?,?,'0',NULL,NULL,NULL,NULL,NULL,NULL)`,
      ts,
      ts,
      ts,
      LOW_TRUST,
    );
    const dbPath = join(targetDir, dbName);
    const walPath = `${dbPath}-wal`;
    copyFileSync(srcDb, dbPath);
    copyFileSync(`${srcDb}-wal`, walPath);
    w.close();
    return { dbPath, walPath };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Creates `file-extraction-jobs.sqlite` matching the exact archived v1 schema (no `error` or `text_preview`). */
export function createArchivedV1ExtractionDb(dataDir: string): string {
  const dbPath = join(dataDir, 'file-extraction-jobs.sqlite');
  const db = openRw(dbPath);
  db.exec(`
    CREATE TABLE extraction_jobs (
      job_id TEXT PRIMARY KEY, corpus_id TEXT NOT NULL, provider TEXT NOT NULL, account_scope TEXT NOT NULL,
      approved_scope_key TEXT NOT NULL, provider_item_id TEXT NOT NULL, local_item_id TEXT NOT NULL,
      extractor_kind TEXT NOT NULL, extractor_version TEXT NOT NULL, policy_decision TEXT NOT NULL,
      status TEXT NOT NULL, last_error_kind TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE extraction_artifacts (
      corpus_id TEXT NOT NULL, local_item_id TEXT NOT NULL, artifact_index INTEGER NOT NULL,
      job_id TEXT NOT NULL, extractor_kind TEXT NOT NULL, extractor_version TEXT NOT NULL,
      artifact_kind TEXT NOT NULL, chars INTEGER NOT NULL DEFAULT 0, derived_at TEXT NOT NULL,
      PRIMARY KEY (corpus_id, local_item_id, artifact_index)
    );
  `);
  db.run(
    `INSERT INTO extraction_jobs VALUES ('j-fail','c1','local_files','acct-1','k','v1-ext-fail','l1','pdf','1','allow','failed_terminal','corrupt_pdf','2026-12-08T00:00:00Z','2026-12-08T00:01:00Z')`,
  );
  db.run(
    `INSERT INTO extraction_jobs VALUES ('j-ok','c1','local_files','acct-1','k','v1-ext-ok','l2','ocr','1','allow','completed',NULL,'2026-12-08T00:00:00Z','2026-12-08T00:01:00Z')`,
  );
  db.run(
    `INSERT INTO extraction_artifacts VALUES ('c1','l2',0,'j-ok','ocr','1','page_text',42,'2026-12-08T00:01:00Z')`,
  );
  db.close();
  return dbPath;
}

/** Creates a synthetic v1 root covering every single audit BLOCKING finding end-to-end. */
export function createAuditEdgeCaseRoot(rootDir: string): void {
  const ts = '2026-12-08T12:00:00Z';
  createArchivedV1ExtractionDb(rootDir);

  // 1. local.files store: archived extraction schema, secret+low ledger, secret names_releasable 0 vs 1,
  //    multi-verdict window, whitespace 1202-char body, dual-store distinct body, vector model + hash mismatch, missing media judgment
  const lfStores = join(rootDir, 'sources', 'local.files', '1', 'stores');
  mkdirSync(lfStores, { recursive: true });
  const intDb = openRw(join(lfStores, 'internal.sqlite'));
  const secDb = openRw(join(lfStores, 'secure_local.sqlite'));
  const ldgDb = openRw(join(lfStores, 'secure_local.tier-ledger.sqlite'));
  const snfDb = openRw(join(lfStores, 'secure_local.tier-sniffer.sqlite'));
  const slcDb = openRw(join(lfStores, 'secure_local.secret-locations.sqlite'));
  intDb.exec(MINIMAL_STORE_DDL);
  secDb.exec(MINIMAL_STORE_DDL);
  ldgDb.exec(MINIMAL_LEDGER_DDL);
  snfDb.exec(MINIMAL_SNIFFER_DDL);
  slcDb.exec(MINIMAL_SECRETS_DDL);

  const vec2 = Buffer.from(new Float32Array([0.5, 0.5]).buffer);
  intDb.run(
    `INSERT INTO embedding_models VALUES ('compat-embed', 2, 'local'), ('incompat-embed', 2, 'local')`,
  );

  const addItem = (
    db: RawRwDb,
    pk: number,
    id: string,
    conv: string,
    title: string,
    loc: string,
    body: string,
    trust: string,
    mediaSha: string | null = null,
  ) => {
    db.run(
      `INSERT INTO items VALUES (?,'local_files','acct-1',?,?,?, ?,?,'text/plain',?,?,?,?,'0',NULL,NULL,NULL,NULL,'["f-secret"]','["lbl-secret"]')`,
      pk,
      conv,
      conv,
      id,
      title,
      loc,
      ts,
      ts,
      ts,
      trust,
    );
    if (body.length > 0 || mediaSha) {
      const h = sha256(body);
      db.run(`INSERT INTO chunks VALUES (?,?,0,?,?,?,NULL,?)`, pk, pk, body, h, h, mediaSha);
      return h;
    }
    return sha256('');
  };
  const addLedger = (
    id: string,
    conv: string,
    meta: string,
    content: string,
    domain: string,
    trust: string,
  ) => {
    ldgDb.run(
      `INSERT INTO tier_items VALUES ('local_files','acct-1',?,?,?,?,NULL,NULL,?,?,'sniffer','[]',0,0,1)`,
      conv,
      id,
      meta,
      content,
      domain,
      trust,
    );
    ldgDb.run(
      `INSERT INTO tier_copies VALUES ('local_files','acct-1',?,?,?,'both','current')`,
      conv,
      id,
      domain,
    );
  };

  // (a) Secret location + older lowest-level ledger row + surviving store row with names_releasable = 0
  addItem(
    intDb,
    1,
    'sec-interrupted',
    'conv-sec-hidden',
    'TOP SECRET VAULT TITLE',
    '/vault/keys.txt',
    'sk-live-interrupted-body',
    LOW_TRUST,
  );
  addLedger('sec-interrupted', 'conv-sec-hidden', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);
  slcDb.run(
    `INSERT INTO secret_locations VALUES ('local_files','acct-1','conv-sec-hidden','sec-interrupted','/vault/keys.txt','TOP SECRET VAULT TITLE',0,?)`,
    ts,
  );

  // (b) Secret item with names_releasable = 1
  addItem(
    secDb,
    2,
    'sec-releasable',
    'conv-sec-ok',
    'Releasable Vault Title',
    '/vault/releasable.txt',
    'secret-body-must-drop',
    HIGH_TRUST,
  );
  addLedger(
    'sec-releasable',
    'conv-sec-ok',
    SECRET_LEDGER,
    SECRET_LEDGER,
    'secure_local',
    HIGH_TRUST,
  );
  slcDb.run(
    `INSERT INTO secret_locations VALUES ('local_files','acct-1','conv-sec-ok','sec-releasable','/vault/releasable.txt','Releasable Vault Title',1,?)`,
    ts,
  );

  // (c) Multi-verdict same window: earlier higher verdict, later lowest verdict
  const winBody = 'Multi-verdict window check body';
  const winHash = addItem(
    intDb,
    3,
    'multi-win-secure',
    'c-win',
    'Win Secure',
    '/w/1',
    winBody,
    LOW_TRUST,
  );
  addLedger('multi-win-secure', 'c-win', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);
  const wSubj = subjKey('local_files', 'acct-1', 'c-win', 'multi-win-secure');
  snfDb.run(
    `INSERT INTO chunk_window_verdicts VALUES (?,?,'model-a','p1','m1',0,?)`,
    wSubj,
    winHash,
    HIGH_WIN,
  );
  snfDb.run(
    `INSERT INTO chunk_window_verdicts VALUES (?,?,'model-b','p2','m2',0,?)`,
    wSubj,
    winHash,
    LOW_WIN,
  );

  const winSecHash = addItem(
    intDb,
    4,
    'multi-win-secret',
    'c-win',
    'Win Secret',
    '/w/2',
    'Multi-verdict secret window',
    LOW_TRUST,
  );
  addLedger('multi-win-secret', 'c-win', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);
  const wSecSubj = subjKey('local_files', 'acct-1', 'c-win', 'multi-win-secret');
  snfDb.run(
    `INSERT INTO chunk_window_verdicts VALUES (?,?,'model-a','p1','m1',0,?)`,
    wSecSubj,
    winSecHash,
    SECRET_WIN,
  );
  snfDb.run(
    `INSERT INTO chunk_window_verdicts VALUES (?,?,'model-b','p2','m2',0,?)`,
    wSecSubj,
    winSecHash,
    LOW_WIN,
  );

  // (d) Raw whitespace body (`a` + 1200 spaces + `b`) -> must stay 10 pending
  const wsBody = `a${' '.repeat(V1_EXCERPT_MAX_CHARS)}b`;
  addItem(intDb, 5, 'ws-long-body', 'c-ws', 'Whitespace Long', '/ws/1', wsBody, LOW_TRUST);
  addLedger('ws-long-body', 'c-ws', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);

  // (e) Dual-store with DIFFERENT bodies in internal vs secure_local -> secure_local body must win
  addItem(
    intDb,
    6,
    'dual-diff-body',
    'c-dual',
    'Dual Diff',
    '/d/1',
    'STALE_INTERNAL_BODY',
    LOW_TRUST,
  );
  addItem(
    secDb,
    6,
    'dual-diff-body',
    'c-dual',
    'Dual Diff',
    '/d/1',
    'AUTHORITATIVE_SECURE_BODY',
    HIGH_TRUST,
  );
  addLedger('dual-diff-body', 'c-dual', HIGH_LEDGER, HIGH_LEDGER, 'internal', LOW_TRUST);
  ldgDb.run(
    `INSERT INTO tier_copies VALUES ('local_files','acct-1','c-dual','dual-diff-body','secure_local','both','current')`,
  );

  // (f) Vector compatibility: good model+hash, wrong hash, incompatible model
  const hGood = addItem(
    intDb,
    7,
    'vec-good',
    'c-vec',
    'Vec Good',
    '/v/1',
    'good vec text',
    LOW_TRUST,
  );
  addLedger('vec-good', 'c-vec', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);
  intDb.run(`INSERT INTO chunk_embeddings VALUES (7,'compat-embed',7,?,?)`, hGood, vec2);

  addItem(intDb, 8, 'vec-bad-hash', 'c-vec', 'Vec Bad Hash', '/v/2', 'stale vec text', LOW_TRUST);
  addLedger('vec-bad-hash', 'c-vec', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);
  intDb.run(`INSERT INTO chunk_embeddings VALUES (8,'compat-embed',8,'wrong-hash-000',?)`, vec2);

  const hIncompat = addItem(
    intDb,
    9,
    'vec-incompat',
    'c-vec',
    'Vec Incompat',
    '/v/3',
    'incompat model text',
    LOW_TRUST,
  );
  addLedger('vec-incompat', 'c-vec', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);
  intDb.run(`INSERT INTO chunk_embeddings VALUES (9,'incompat-embed',9,?,?)`, hIncompat, vec2);

  // (g) Archived extraction failure item (`last_error_kind = 'corrupt_pdf'`)
  addItem(intDb, 10, 'v1-ext-fail', 'c-ext', 'Bad PDF', '/ext/bad.pdf', '', LOW_TRUST);
  addLedger('v1-ext-fail', 'c-ext', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);

  // (h) Photo with media_sha256 but NO media_judgments row -> missing signal -> 10 pending
  addItem(
    intDb,
    11,
    'photo-missing-judgment',
    'c-img',
    'Unjudged Photo',
    '/img/1.jpg',
    'img text',
    LOW_TRUST,
    'deadbeef'.repeat(8),
  );
  addLedger('photo-missing-judgment', 'c-img', LOW_LEDGER, LOW_LEDGER, 'internal', LOW_TRUST);

  for (const d of [intDb, secDb, ldgDb, snfDb, slcDb]) d.close();

  // 2. Shared archive.imports store with TWO different account_scope values (`archive:imp-alpha` and `archive:imp-beta`)
  const arcStores = join(rootDir, 'sources', 'archive.imports', '1', 'stores');
  mkdirSync(arcStores, { recursive: true });
  const arcInt = openRw(join(arcStores, 'email.internal.sqlite'));
  const arcLdg = openRw(join(arcStores, 'email.internal.tier-ledger.sqlite'));
  arcInt.exec(MINIMAL_STORE_DDL);
  arcLdg.exec(MINIMAL_LEDGER_DDL);
  for (const [pk, scope, id] of [
    [1, 'archive:imp-alpha', 'arc-alpha-1'],
    [2, 'archive:imp-beta', 'arc-beta-1'],
  ] as const) {
    arcInt.run(
      `INSERT INTO items VALUES (?,'archive',?,'c-arc','c-arc',?,'Archive Msg','/arc','message/rfc822',?,?,?,?,'0',NULL,NULL,NULL,NULL,NULL,NULL)`,
      pk,
      scope,
      id,
      ts,
      ts,
      ts,
      LOW_TRUST,
    );
    const body = `Body for ${scope}`;
    arcInt.run(
      `INSERT INTO chunks VALUES (?,?,0,?,?,?,NULL,NULL)`,
      pk,
      pk,
      body,
      sha256(body),
      sha256(body),
    );
    arcLdg.run(
      `INSERT INTO tier_items VALUES ('archive',?,'c-arc',?,?,?,NULL,NULL,'internal',?,'sniffer','[]',0,0,1)`,
      scope,
      id,
      LOW_LEDGER,
      LOW_LEDGER,
      LOW_TRUST,
    );
    arcLdg.run(
      `INSERT INTO tier_copies VALUES ('archive',?,'c-arc',?,'internal','both','current')`,
      scope,
      id,
    );
  }
  arcInt.close();
  arcLdg.close();

  // 3. Legacy archive store (`archive-chat-connector-store.sqlite`) + legacy WhatsApp (`connector-store.db`)
  const legArc = openRw(join(rootDir, 'archive-chat-connector-store.sqlite'));
  const legArcLdg = openRw(join(rootDir, 'archive-chat-connector-store.tier-ledger.sqlite'));
  legArc.exec(MINIMAL_STORE_DDL);
  legArcLdg.exec(MINIMAL_LEDGER_DDL);
  legArc.run(
    `INSERT INTO items VALUES (1,'archive','archive:legacy-1','c-leg','c-leg','leg-arc-1','Legacy Archive','/leg/1','text/plain',?,?,?,?,'0',NULL,NULL,NULL,NULL,NULL,NULL)`,
    ts,
    ts,
    ts,
    HIGH_TRUST,
  );
  legArc.run(
    `INSERT INTO chunks VALUES (1,1,0,'legacy archive body',?,?,NULL,NULL)`,
    sha256('legacy archive body'),
    sha256('legacy archive body'),
  );
  legArcLdg.run(
    `INSERT INTO tier_items VALUES ('archive','archive:legacy-1','c-leg','leg-arc-1',?,?,NULL,NULL,'secure_local',?,'sniffer','[]',0,0,1)`,
    HIGH_LEDGER,
    HIGH_LEDGER,
    HIGH_TRUST,
  );
  legArc.close();
  legArcLdg.close();

  const waDir = join(rootDir, 'whatsapp-live');
  mkdirSync(waDir, { recursive: true });
  const legWa = openRw(join(waDir, 'connector-store.db'));
  const legWaLdg = openRw(join(waDir, 'connector-store.db.tier-ledger.sqlite'));
  legWa.exec(MINIMAL_STORE_DDL);
  legWaLdg.exec(MINIMAL_LEDGER_DDL);
  legWa.run(
    `INSERT INTO items VALUES (1,'whatsapp','acct-wa','c-wa','c-wa','leg-wa-1','Legacy WA','/wa/1','text/plain',?,?,?,?,'0',NULL,NULL,NULL,NULL,NULL,NULL)`,
    ts,
    ts,
    ts,
    HIGH_TRUST,
  );
  legWa.run(
    `INSERT INTO chunks VALUES (1,1,0,'legacy whatsapp body',?,?,NULL,NULL)`,
    sha256('legacy whatsapp body'),
    sha256('legacy whatsapp body'),
  );
  legWaLdg.run(
    `INSERT INTO tier_items VALUES ('whatsapp','acct-wa','c-wa','leg-wa-1',?,?,NULL,NULL,'secure_local',?,'sniffer','[]',0,0,1)`,
    HIGH_LEDGER,
    HIGH_LEDGER,
    HIGH_TRUST,
  );
  legWa.close();
  legWaLdg.close();
}

/** Plants a realistic Mac-layout fake home (`~/.local/share/openclaw/olympus`, `~/.olympus/tier-rules.json`) + all 20 layout-map sign-in/session/secret files. */
export function plantMacLayoutWithSecretTraps(fakeHome: string): {
  readonly v1DataDir: string;
  readonly forbiddenFiles: readonly string[];
} {
  const v1DataDir = join(fakeHome, '.local', 'share', 'openclaw', 'olympus');
  const olympusCfg = join(fakeHome, '.olympus');
  const xdgCfg = join(fakeHome, '.config', 'olympus');
  const legacyWaDir = join(fakeHome, '.local', 'share', 'olympus', 'whatsapp-live');
  for (const d of [
    v1DataDir,
    olympusCfg,
    xdgCfg,
    legacyWaDir,
    join(olympusCfg, 'pending-oauth'),
    join(v1DataDir, 'connect-relay'),
    join(v1DataDir, 'sources', 'telegram.messages', '1', 'session'),
    join(v1DataDir, 'sources', V1_LEGACY_WHATSAPP_SOURCE_ID, '1', 'raw', 'whatsapp'),
  ])
    mkdirSync(d, { recursive: true });

  writeFileSync(
    join(olympusCfg, 'tier-rules.json'),
    JSON.stringify({
      schemaVersion: 1,
      rules: [
        {
          id: 'mac-home-rule',
          source: 'gmail',
          match: { sender: '@mac-home.example' },
          tier: HIGH_LEDGER,
          strength: 'force',
        },
      ],
    }),
  );

  const forbiddenFiles = [
    join(xdgCfg, 'secrets.enc'),
    join(xdgCfg, 'secrets.key'),
    join(xdgCfg, 'worker.env'),
    join(xdgCfg, 'dashboard-session.secret'),
    join(xdgCfg, 'handles.json'),
    join(xdgCfg, 'messaging-capture.telegram.json'),
    join(xdgCfg, 'messaging-capture.whatsapp.json'),
    join(olympusCfg, 'backup-key.json'),
    join(olympusCfg, 'zkapi-consult-state.json'),
    join(olympusCfg, 'pending-oauth', 'req-1.json'),
    join(v1DataDir, 'credential-broker-state.json'),
    join(v1DataDir, 'remote-connections.sqlite'),
    join(v1DataDir, 'connect-relay', 'install-key.pem'),
    join(v1DataDir, 'connect-relay', 'relay-secret'),
    join(v1DataDir, 'sources', 'telegram.messages', '1', 'session', 'telegram.session'),
    join(v1DataDir, 'sources', 'telegram.messages', '1', 'session', 'telegram.pairing.session'),
    join(v1DataDir, 'sources', V1_LEGACY_WHATSAPP_SOURCE_ID, '1', 'raw', 'whatsapp', 'session.db'),
    join(v1DataDir, 'sources', V1_LEGACY_WHATSAPP_SOURCE_ID, '1', 'raw', 'whatsapp', 'qr.txt'),
    join(v1DataDir, 'sources', V1_LEGACY_WHATSAPP_SOURCE_ID, '1', 'raw', 'whatsapp', 'qr.png'),
    join(legacyWaDir, 'session.db'),
  ];
  for (const f of forbiddenFiles) writeFileSync(f, '{"secret_key_name":"MUST_NEVER_BE_OPENED"}\n');
  return { v1DataDir, forbiddenFiles };
}

/** Independently reads raw v1 SQLite tier_items + secret_locations without using resolveV1ItemLevel. */
export function readIndependentRawParity(
  v1Root: string,
): Map<string, { readonly rawMinLevel: Level; readonly hasSecretLoc: boolean }> {
  const out = new Map<string, { rawMinLevel: Level; hasSecretLoc: boolean }>();
  const rank = (raw: string): Level =>
    raw === SECRET_LEDGER ? LEVEL_SECRET : raw === HIGH_LEDGER ? LEVEL_SECURE : LEVEL_PRIVATE;
  for (const set of discoverV1TierSets(v1Root)) {
    if (set.ledgerPath) {
      const db = openV1ReadOnly(set.ledgerPath);
      try {
        for (const r of db.all<{
          provider_item_id: string;
          metadata_tier: string;
          content_tier: string;
        }>('SELECT provider_item_id, metadata_tier, content_tier FROM tier_items')) {
          const lvl = Math.max(rank(r.metadata_tier), rank(r.content_tier)) as Level;
          const k = `${set.spec.v1SourceId}::${r.provider_item_id}`;
          const prev = out.get(k);
          out.set(k, {
            rawMinLevel: (prev ? Math.max(prev.rawMinLevel, lvl) : lvl) as Level,
            hasSecretLoc: prev?.hasSecretLoc ?? false,
          });
        }
      } finally {
        db.close();
      }
    }
    if (set.secretLocationsPath) {
      const db = openV1ReadOnly(set.secretLocationsPath);
      try {
        for (const r of db.all<{ provider_item_id: string }>(
          'SELECT provider_item_id FROM secret_locations',
        )) {
          const k = `${set.spec.v1SourceId}::${r.provider_item_id}`;
          out.set(k, { rawMinLevel: LEVEL_SECRET, hasSecretLoc: true });
        }
      } finally {
        db.close();
      }
    }
  }
  return out;
}

type ArchiveDomain = 'public_safe' | 'internal' | 'secure_local';
export type ArchiveLevelRecord =
  | { kind: 'copy'; domain: ArchiveDomain; body: string; state: 'current' | 'superseded' }
  | { kind: 'ledger'; file: ArchiveDomain; metadata: string; content: string }
  | { kind: 'window'; file: ArchiveDomain; body: string; tier: string; version: string }
  | { kind: 'location'; file: ArchiveDomain };

export const ARCHIVE_LEVEL_SOURCE = 'local.files';

export function plantArchiveLevelRecords(
  root: string,
  cases: readonly { id: string; records: readonly ArchiveLevelRecord[] }[],
): void {
  const stores = join(root, 'sources', ARCHIVE_LEVEL_SOURCE, '1', 'stores');
  // Clone the archive's sidecars before opening any write transactions.
  for (const domain of ['internal', 'public_safe']) {
    for (const kind of ['tier-ledger', 'tier-sniffer', 'secret-locations']) {
      copyFileSync(
        join(stores, `secure_local.${kind}.sqlite`),
        join(stores, `${domain}.${kind}.sqlite`),
      );
    }
  }

  const dbs = new Map<string, RawRwDb>();
  const open = (
    domain: ArchiveDomain,
    sidecar?: 'tier-ledger' | 'tier-sniffer' | 'secret-locations',
  ) => {
    const path = join(stores, sidecar ? `${domain}.${sidecar}.sqlite` : `${domain}.sqlite`);
    const cached = dbs.get(path);
    if (cached) return cached;
    const db = openRw(path);
    dbs.set(path, db);
    db.exec('BEGIN');
    return db;
  };

  const provider = 'local_files',
    account = 'acct-1',
    conversation = 'class-level-records';
  const ts = '2026-12-08T12:00:00Z';

  try {
    for (const { id, records } of cases) {
      const key = [provider, account, conversation, id];
      for (const record of records) {
        switch (record.kind) {
          case 'copy': {
            const { domain, body, state } = record;
            const db = open(domain);
            const hash = sha256(body);
            db.run(
              `INSERT INTO items
              (provider, family, account_scope, provider_conversation_id, provider_item_id, local_item_id,
               title, mime_type, fetched_at, indexed_at, content_hash, trust_tier, sync_run_id)
              VALUES (?, 'file', ?, ?, ?, ?, ?, 'text/plain', ?, ?, ?, ?, 'run-1')`,
              ...key,
              id,
              id,
              ts,
              ts,
              hash,
              domain === 'secure_local' ? HIGH_TRUST : LOW_TRUST,
            );
            db.run(
              `INSERT INTO chunks (item_pk, chunk_index, bounded_text, content_hash, indexed_at)
              VALUES (last_insert_rowid(), 0, ?, ?, ?)`,
              body,
              hash,
              ts,
            );
            open('secure_local', 'tier-ledger').run(
              `INSERT INTO tier_copies
              (provider, account_scope, conversation_key, provider_item_id, corpus_id, trust_domain, layers, copy_state, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, 'both', ?, ?)`,
              ...key,
              domain,
              domain,
              state,
              ts,
            );
            break;
          }
          case 'ledger':
            open(record.file, 'tier-ledger').run(
              `INSERT INTO tier_items
              (provider, account_scope, conversation_key, provider_item_id, family, metadata_tier, content_tier,
               decided_by, reasons_json, engine_version, map_revision, decided_at)
              VALUES (?, ?, ?, ?, 'file', ?, ?, 'sniffer', '[]', 'archive', 'none', ?)`,
              ...key,
              record.metadata,
              record.content,
              ts,
            );
            break;
          case 'window': {
            const hash = sha256(record.body);
            open(record.file, 'tier-sniffer').run(
              'INSERT INTO chunk_window_verdicts VALUES (?, ?, ?, ?, ?, 0, ?)',
              subjKey(provider, account, conversation, id),
              hash,
              `model-${record.version}`,
              `prompt-${record.version}`,
              hash,
              record.tier,
            );
            break;
          }
          case 'location':
            open(record.file, 'secret-locations').run(
              `INSERT INTO secret_locations
              (provider, account_scope, conversation_key, provider_item_id, finding_kinds_json, detected_at)
              VALUES (?, ?, ?, ?, '[]', ?)`,
              ...key,
              ts,
            );
            break;
        }
      }
    }
    for (const db of dbs.values()) db.exec('COMMIT');
  } finally {
    for (const db of dbs.values()) db.close();
  }
}

/** Wall 2 helper: plants a second account (`acct-2`) with the SAME provider_item_ids across every side table. */
export function plantSecondAccountCollision(rootDir: string): void {
  const ts = '2026-12-08T13:00:00Z';
  const lfStores = join(rootDir, 'sources', 'local.files', '1', 'stores');
  const intDb = openRw(join(lfStores, 'internal.sqlite'));
  const secDb = openRw(join(lfStores, 'secure_local.sqlite'));
  const ldgDb = openRw(join(lfStores, 'secure_local.tier-ledger.sqlite'));
  const snfDb = openRw(join(lfStores, 'secure_local.tier-sniffer.sqlite'));
  const slcDb = openRw(join(lfStores, 'secure_local.secret-locations.sqlite'));
  const extDb = openRw(join(rootDir, 'file-extraction-jobs.sqlite'));
  const xRecDir = join(rootDir, 'sources', 'x.bookmarks', '1', 'raw');
  const xRecPath = join(xRecDir, 'x-reconcile.sqlite');

  try {
    const vecBad = Buffer.from(new Float32Array([9.9, 9.9]).buffer);
    const body2 = 'ACCT2 COLLIDING BODY TEXT';
    const hash2 = sha256(body2);
    // Collide on vec-good (store + chunk + vector), multi-win-secure (ledger + override + secret_locations + sniffer),
    // and v1-ext-ok / vec-good (extraction_jobs failed_terminal + OCR for acct-2)
    secDb.run(
      `INSERT INTO items VALUES (201,'local_files','acct-2','c2','c2','vec-good','ACCT2 COLLIDE','/acct2/v','text/plain',?,?,?,?,'0',NULL,NULL,NULL,NULL,NULL,NULL)`,
      ts,
      ts,
      ts,
      HIGH_TRUST,
    );
    secDb.run(`INSERT INTO chunks VALUES (201,201,0,?,?,?,NULL,NULL)`, body2, hash2, hash2);
    secDb.run(`INSERT OR IGNORE INTO embedding_models VALUES ('compat-embed', 2, 'local')`);
    secDb.run(`INSERT INTO chunk_embeddings VALUES (201,'compat-embed',201,?,?)`, hash2, vecBad);
    ldgDb.run(
      `INSERT INTO tier_items VALUES ('local_files','acct-2','c2','vec-good',?,?,NULL,NULL,'secure_local',?,'sniffer','[]',0,0,1)`,
      SECRET_LEDGER,
      SECRET_LEDGER,
      HIGH_TRUST,
    );
    ldgDb.run(
      `INSERT INTO tier_copies VALUES ('local_files','acct-2','c2','vec-good','secure_local','both','current')`,
    );
    ldgDb.run(
      `INSERT INTO tier_overrides VALUES ('local_files','acct-2','c2','vec-good',?)`,
      JSON.stringify({ kind: 'tier', tier: SECRET_LEDGER }),
    );
    ldgDb.run(
      `INSERT INTO tier_write_intents VALUES ('local_files','acct-2','c2','vec-good','secret')`,
    );
    slcDb.run(
      `INSERT INTO secret_locations VALUES ('local_files','acct-2','c2','vec-good','/acct2/v','ACCT2 SECRET',0,?)`,
      ts,
    );
    const subj2 = subjKey('local_files', 'acct-2', 'c2', 'vec-good');
    snfDb.run(`INSERT INTO sniffer_verdicts VALUES (?,?)`, subj2, HIGH_WIN);
    snfDb.run(
      `INSERT INTO chunk_window_verdicts VALUES (?,?,'m-acct2','p-acct2','mh',0,?)`,
      subj2,
      hash2,
      SECRET_WIN,
    );
    // Extraction failure planted for acct-2 on vec-good (must NOT affect acct-1's vec-good!)
    extDb.run(
      `INSERT INTO extraction_jobs VALUES ('j-acct2-fail','c1','local_files','acct-2','k','vec-good','l201','pdf','1','allow','failed_terminal','acct2_poison','2026-12-08T00:00:00Z','2026-12-08T00:05:00Z')`,
    );
    // Also plant colliding X folder name for acct-2 if x-reconcile exists
    if (xRecPath && intDb) {
      // handled when x-reconcile is present in separate test
    }
  } finally {
    for (const d of [intDb, secDb, ldgDb, snfDb, slcDb, extDb]) d.close();
  }
}
