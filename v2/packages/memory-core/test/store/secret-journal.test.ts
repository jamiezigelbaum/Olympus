import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../fixtures/secret-screen.ts';
import type { Store, UpsertOwnerRuleInput } from '../../src/contracts/store.ts';
import { openDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET } from '../../src/types.ts';
import { account, chat, chunk, deps, high, indexVersion } from './stepback-fixtures.ts';

const database = 'olympus.db';
const journal = database + '-wal';
const canary = 'zjournalcanaryq7m9';
const cleanScreen = createScriptedSecretScreen();
const hitScreen = createScriptedSecretScreen(canary);
const ownFile = fileURLToPath(import.meta.url);

function screening() {
  let enabled = false;
  return {
    setEnabled(value: boolean) {
      enabled = value;
    },
    secretScreen: {
      rulesVersion: hitScreen.rulesVersion,
      screen: (input: Parameters<typeof hitScreen.screen>[0]) =>
        enabled ? hitScreen.screen(input) : cleanScreen.screen(input),
    },
  };
}

function secretRule(target_kind: UpsertOwnerRuleInput['target_kind'], target_id: string) {
  return {
    target_kind,
    target_id,
    tier: LEVEL_SECRET,
    rule_kind: 'tier',
    source_origin: 'dashboard',
  } as const;
}

async function setup(
  store: Store,
  { recordUndo, inheritFolder }: { recordUndo: boolean; inheritFolder: boolean },
) {
  const owner = await account(store);
  const room = await chat(store, owner.id, 'journal-room');
  const folder = await store.upsertFolder({
    account_id: owner.id,
    external_id: 'ruled-folder',
    name: 'Ruled folder',
  });
  const person = await store.upsertPerson({ display_name: 'Synthetic sender' });
  const sender = await store.upsertIdentity({
    person_id: person.id,
    kind: 'handle',
    value_norm: 'synthetic-sender',
    source: 'synthetic',
    link_reason: 'explicit_link',
  });
  const parentInput = {
    account_id: owner.id,
    source: 'synthetic',
    external_id: 'parent',
    media_kind: 'text',
    body_text: 'Benign parent',
    body_hash: 'parent-body',
  } as const;
  const parent = await store.upsertItem(parentInput);

  let undoId: string | undefined;
  if (recordUndo) {
    // Record the deletion before adding a member so the first promotion is the undo.
    const { rule } = await store.upsertOwnerRule(secretRule('folder', folder.id));
    const removed = await store.deleteOwnerRule(rule.id, {
      actor: 'owner_dashboard',
      op: 'delete_owner_rule',
    });
    undoId = removed.change_id;
    assert.ok(undoId);
  }
  if (inheritFolder) {
    await store.upsertOwnerRule(secretRule('folder', folder.id));
  }
  const input = {
    account_id: owner.id,
    source: parentInput.source,
    external_id: 'journal-item',
    media_kind: 'text',
    title: canary,
    body_text: `Synthetic body ${canary}`,
    body_hash: 'original-body',
    metadata_json: JSON.stringify({ fixture: canary }),
    extract_status: 'ready',
    sender_identity_id: sender.id,
    conversation_id: room.id,
    ...(inheritFolder ? { parent_item_id: parent.item_id } : { folder_ids: [folder.id] }),
  } as const;
  await store.setActiveIndexVersion(indexVersion);
  const { fts, vectors } = canaryQueries();
  const embedding = vectors.vector;
  const embeddingBytes = new Uint8Array(embedding.buffer);
  const item = await store.upsertItem({
    ...input,
    chunks: [
      {
        ...chunk('journal-chunk', input.body_text),
        heading: canary,
        embedding: embeddingBytes,
        embedding_dim: embedding.length,
      },
    ],
  });
  assert.equal(
    (
      await store.recordJudgeVerdict({
        item_id: item.item_id,
        judged_hash: input.body_hash,
        level: LEVEL_PRIVATE,
        judge_version: canary,
        model: 'synthetic',
      })
    ).applied,
    true,
  );
  await store.recordWorkFailure({
    item_id: item.item_id,
    stage: 'embed',
    error: 'internal',
    now_ms: Date.now(),
  });
  assert.equal((await store.getItem(high, item.item_id))?.body_text, input.body_text);
  assert.equal((await store.searchNames(high, canary))[0]?.id, item.item_id);
  assert.equal((await store.searchFts(high, fts)).hits[0]?.chunk_id, 'journal-chunk');
  assert.equal((await store.searchVectors(high, vectors)).hits[0]?.chunk_id, 'journal-chunk');
  return { item, input, parentInput, room, folder, person, undoId };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
type ScreenControl = ReturnType<typeof screening>;
type Promote = (store: Store, fixture: Fixture, screen: ScreenControl) => Promise<unknown>;
const promotions = {
  rescreenItem: async (store, { item }, screen) => {
    screen.setEnabled(true);
    return store.rescreenItem(item.item_id);
  },
  upsertItem: async (store, { input }, screen) => {
    screen.setEnabled(true);
    return store.upsertItem({
      ...input,
      body_text: `Changed ${canary}`,
      body_hash: 'changed-body',
    });
  },
  'upsertItem edit': async (store, { input }, screen) => {
    screen.setEnabled(true);
    return store.upsertItem({
      ...input,
      message_kind: 'edit',
      body_text: `Edited ${canary}`,
      body_hash: 'edited-body',
    });
  },
  recordExtractResult: async (store, { item }, screen) => {
    screen.setEnabled(true);
    return store.recordExtractResult({
      item_id: item.item_id,
      extract_status: 'ready',
      body_text: `Extracted ${canary}`,
      body_hash: 'extracted-body',
    });
  },
  'owner item rule': (store, { item }) => store.upsertOwnerRule(secretRule('item', item.item_id)),
  'owner folder rule': (store, { folder }) =>
    store.upsertOwnerRule(secretRule('folder', folder.id)),
  'owner chat rule': (store, { room }) =>
    store.upsertOwnerRule(secretRule('conversation', room.id)),
  'owner sender rule': (store, { person }) =>
    store.upsertOwnerRule(secretRule('person', person.id)),
  'undo restores Secret rule': (store, { undoId }) =>
    store.undoOwnerRuleChange(undoId!, Date.now()),
  importSettledItem: (store, { input }) =>
    store.importSettledItem({
      ...input,
      settled_tier: LEVEL_SECRET,
      settled_tier_source: 'manual',
    }),
  'child follows parent into Secret folder': (store, { parentInput, folder }) =>
    store.upsertItem({ ...parentInput, folder_ids: [folder.id] }),
} satisfies Record<string, Promote>;
type Promotion = keyof typeof promotions;

function preparePromotion(store: Store, promotion: Promotion) {
  return setup(store, {
    recordUndo: promotion === 'undo restores Secret rule',
    inheritFolder: promotion === 'child follows parent into Secret folder',
  });
}

async function filesWithCanary(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await filesWithCanary(path)).map((file) => join(entry.name, file)));
    } else if (entry.isFile() && (await readFile(path)).includes(canary)) {
      found.push(entry.name);
    }
  }
  return found.sort();
}

async function holdView(dir: string) {
  const db = await openDatabase(join(dir, database), { ...deps, readonly: true });
  db.exec('BEGIN');
  db.prepare('SELECT count(*) FROM items').get();
  return db;
}

function canaryQueries() {
  const vector = new Float32Array(Math.ceil(canary.length / Float32Array.BYTES_PER_ELEMENT));
  new Uint8Array(vector.buffer).set(Buffer.from(canary));
  return {
    fts: { query: canary, limit: 10 },
    vectors: { vector, limit: 10 },
  };
}

const startingFiles = [journal, database] as const;
type StartingFile = (typeof startingFiles)[number];

async function checkpointFixture(dir: string) {
  const db = await openDatabase(join(dir, database), deps);
  try {
    assert.deepEqual(db.pragma('wal_checkpoint(TRUNCATE)'), [{ busy: 0, log: 0, checkpointed: 0 }]);
  } finally {
    db.close();
  }
}

async function assertPurged(store: Store, id: string, dir: string) {
  const { fts, vectors } = canaryQueries();
  assert.equal(await store.getItem(high, id), null);
  assert.deepEqual(await store.getChunksForItem(high, id, { limit: 20 }), []);
  assert.deepEqual((await store.searchFts(high, fts)).hits, []);
  assert.deepEqual((await store.searchVectors(high, vectors)).hits, []);
  assert.deepEqual(await store.searchNames(high, canary), []);
  assert.ok(!(await store.listWorkFailures()).some(({ item_id }) => item_id === id));
  const db = await openDatabase(join(dir, database), { ...deps, readonly: true });
  try {
    const row = db
      .prepare('SELECT tier, body_text, title, metadata_json FROM items WHERE id = ?')
      .get<{ tier: number; body_text: string | null }>(id);
    assert.equal(row?.tier, LEVEL_SECRET);
    assert.equal(row.body_text, null);
    assert.ok(
      !JSON.stringify(row).includes(canary),
      'the committed item row still holds the canary',
    );
    assert.equal(
      db.prepare('SELECT 1 FROM item_judge_verdicts WHERE item_id = ?').get(id),
      undefined,
    );
  } finally {
    db.close();
  }
}

async function assertPurgeState(
  dir: string,
  id: string,
  owed: boolean,
  step: string,
  writer?: Store,
) {
  // Read-only settlement reports the debt without clearing it.
  const reader = await openStore(dir, { ...deps, readonly: true });
  try {
    const files = await filesWithCanary(dir);
    const { clear_owed_since } = await reader.settleJournal();
    await assertPurged(writer ?? reader, id, dir);
    if (files.length > 0) {
      assert.equal(typeof clear_owed_since, 'number', `${step}: canary in ${files.join(', ')}`);
    }
    if (owed) {
      assert.equal(typeof clear_owed_since, 'number', step);
    } else {
      assert.equal(clear_owed_since, null, step);
    }
    return files;
  } finally {
    await reader.close();
  }
}

function startChild(mode: 'writer' | 'reader', dir: string, promotion: Promotion) {
  const child = spawn(process.execPath, [ownFile, '--journal-fixture', mode, dir, promotion], {
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 12_000,
    killSignal: 'SIGKILL',
  });
  const exit = once(child, 'exit');
  void exit.catch(() => {});
  const output = createInterface({ input: child.stdout });
  const lines = output[Symbol.asyncIterator]();
  return {
    child,
    exit,
    async receive() {
      const line = await lines.next();
      assert.equal(line.done, false, `${mode} exited before reporting its state`);
      return line.value;
    },
    async stop() {
      child.kill('SIGKILL');
      output.close();
      await exit;
    },
  };
}

async function runChild(mode: string, dir: string, promotion: Promotion) {
  const input = createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  if (mode === 'reader') {
    const reader = await holdView(dir);
    try {
      console.log('view held');
      await lines.next();
    } finally {
      reader.close();
      input.close();
    }
    return;
  }
  const screen = screening();
  const writer = await openStore(dir, { ...deps, secretScreen: screen.secretScreen });
  // Leave the connection open after the promotion so only SIGKILL can end this writer.
  console.log('writer ready');
  const { value: start } = await lines.next();
  assert.ok(start === database || start === journal);
  const fixture = await preparePromotion(writer, promotion);
  if (start === database) await checkpointFixture(dir);
  console.log(fixture.item.item_id);
  assert.equal((await lines.next()).value, 'purge');
  await promotions[promotion](writer, fixture, screen);
  await lines.next();
}

async function killedAfterCommit(dir: string, promotion: Promotion, start: StartingFile) {
  const writer = startChild('writer', dir, promotion);
  try {
    assert.equal(await writer.receive(), 'writer ready');
    const seed = async () => {
      writer.child.stdin.write(`${start}\n`);
      const id = await writer.receive();
      assert.ok(id);
      assert.deepEqual(await filesWithCanary(dir), [start]);
      return id;
    };
    let id = start === database ? await seed() : undefined;
    const reader = startChild('reader', dir, promotion);
    try {
      assert.equal(await reader.receive(), 'view held');
      id ??= await seed();
      const probe = await openDatabase(join(dir, database), { ...deps, readonly: true });
      try {
        const get = () =>
          probe
            .prepare('SELECT tier, body_text FROM items WHERE id = ?')
            .get<{ tier: number; body_text: string | null }>(id!);
        assert.equal(get()?.tier, LEVEL_PRIVATE);
        writer.child.stdin.write('purge\n');
        // Observe the commit from a fresh statement, even inside the first checkpoint.
        const deadline = Date.now() + 5_000;
        while (get()?.tier !== LEVEL_SECRET && Date.now() < deadline) {
          await setImmediate();
        }
        assert.deepEqual(get(), { tier: LEVEL_SECRET, body_text: null });
        await assertPurgeState(dir, id, true, 'committed with external reader');

        assert.equal(writer.child.kill('SIGKILL'), true);
        assert.deepEqual(await writer.exit, [null, 'SIGKILL']);
        await assertPurgeState(dir, id, true, 'writer killed');

        reader.child.stdin.end('release\n');
        assert.deepEqual(await reader.exit, [0, null]);
        await assertPurgeState(dir, id, true, 'external reader released');

        const reopened = await openStore(dir, deps);
        try {
          await assertPurgeState(dir, id, false, 'writer reopened', reopened);
        } finally {
          await reopened.close();
        }
      } finally {
        probe.close();
      }
    } finally {
      await reader.stop();
    }
  } finally {
    await writer.stop();
  }
}

const columns = [
  'no reader',
  'held view then ordinary write',
  'held view then settleJournal',
  'SIGKILL with external reader',
  'large untruncated journal',
] as const;
type Column = (typeof columns)[number];

async function liveCase(dir: string, promotion: Promotion, column: Column, start: StartingFile) {
  const screen = screening();
  const options = {
    ...deps,
    secretScreen: screen.secretScreen,
    limits: { ...deps.limits, DB_BUSY_TIMEOUT_MS: 25 },
  };
  const writer = await openStore(dir, options);
  const held = column.startsWith('held view');
  let reader: Awaited<ReturnType<typeof holdView>> | undefined;
  try {
    if (column === 'large untruncated journal') {
      const initialSize = (await stat(join(dir, journal))).size;
      const owner = await account(writer, 'filler');
      // Grow the WAL well past 2x initial size while leaving headroom below SQLite's 1000-page auto-checkpoint
      // so the subsequent canary seed stays solely in olympus.db-wal.
      for (let i = 0; i < 48; i++) {
        await writer.upsertItem({
          account_id: owner.id,
          source: 'synthetic',
          external_id: `filler-${i}`,
          media_kind: 'text',
          body_text: `Filler ${i} ${'synthetic '.repeat(2_000)}`,
        });
      }
      assert.ok((await stat(join(dir, journal))).size > initialSize * 2, 'WAL did not grow');
    }
    if (held && start === journal) reader = await holdView(dir);
    const fixture = await preparePromotion(writer, promotion);
    const id = fixture.item.item_id;
    if (start === database) await checkpointFixture(dir);
    assert.deepEqual(await filesWithCanary(dir), [start]);
    if (held && start === database) reader = await holdView(dir);

    await promotions[promotion](writer, fixture, screen);
    const remaining = await assertPurgeState(dir, id, held, 'promotion returned', writer);
    if (!reader) return;
    assert.ok(remaining.includes(start), `the old view must pin the canary in ${start}`);

    const owed = await writer.settleJournal();
    assert.equal(typeof owed.clear_owed_since, 'number', 'blocked checkpoint must report debt');
    await assertPurgeState(dir, id, true, 'settlement attempted with held reader', writer);

    reader.close();
    reader = undefined;
    await assertPurgeState(dir, id, true, 'held reader released', writer);

    if (column === 'held view then ordinary write') {
      await account(writer, 'retry-write');
    } else {
      assert.equal((await writer.settleJournal()).clear_owed_since, null);
    }
    await assertPurgeState(dir, id, false, 'debt paid', writer);
  } finally {
    reader?.close();
    await writer.close();
  }
}

async function runReadingThread({
  dir,
  id,
  progress,
}: {
  dir: string;
  id: string;
  progress: SharedArrayBuffer;
}) {
  const state = new Int32Array(progress);
  const reader = await openStore(dir, { ...deps, readonly: true });
  try {
    while (Atomics.load(state, 0) === 0) {
      assert.ok(await reader.getItem(high, id));
      if (Atomics.add(state, 1, 1) === 0) parentPort!.postMessage('reading');
    }
  } finally {
    await reader.close();
  }
}

function registerTests() {
  for (const promotion of Object.keys(promotions) as Promotion[]) {
    for (const column of columns) {
      for (const start of startingFiles) {
        test(`Secret journal: ${promotion} / ${column} / seeded in ${start}`, async () => {
          await withTempDir('l1-secret-journal-', (dir) =>
            column === 'SIGKILL with external reader'
              ? killedAfterCommit(dir, promotion, start)
              : liveCase(dir, promotion, column, start),
          );
        });
      }
    }
  }

  test('store calls the SQLite checkpoint in one place', async () => {
    const dir = fileURLToPath(new URL('../../src/store/', import.meta.url));
    const files = await readdir(dir, { recursive: true });
    const sites: string[] = [];
    for (const file of files.filter((name) => /\.(ts|sql)$/.test(name))) {
      const source = await readFile(join(dir, file), 'utf8');
      for (const [index, line] of source.split('\n').entries()) {
        if (/\b(?:wal_checkpoint|sqlite3_wal_checkpoint(?:_v2)?)\b/i.test(line)) {
          sites.push(`${file}:${index + 1}`);
        }
      }
    }
    assert.equal(sites.length, 1, sites.join(', '));
  });

  test('driver seam exposes no statement iterator', async () => {
    await withTempDir('l1-driver-seam-', async (dir) => {
      const db = await openDatabase(join(dir, database), deps);
      try {
        const stmt = db.prepare('SELECT 1');
        assert.deepEqual(Reflect.ownKeys(stmt).sort(), ['all', 'get', 'run']);
        assert.ok(!('iterate' in stmt));
        assert.ok(!(Symbol.iterator in stmt));
        assert.ok(!(Symbol.asyncIterator in stmt));
      } finally {
        db.close();
      }
    });
  });

  test('one thousand purges leave no debt beside an engine reading thread', async () => {
    await withTempDir('l1-continuous-reader-', async (dir) => {
      const screen = screening();
      const writer = await openStore(dir, { ...deps, secretScreen: screen.secretScreen });
      const reporter = await openStore(dir, { ...deps, readonly: true });
      let worker: Worker | undefined;
      const progress = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
      const state = new Int32Array(progress);
      try {
        const owner = await account(writer);
        const input = {
          account_id: owner.id,
          source: 'synthetic',
          external_id: 'reader-target',
          media_kind: 'text',
          body_text: 'Synthetic reader target',
        } as const;
        const anchor = await writer.upsertItem(input);
        worker = new Worker(ownFile, { workerData: { dir, id: anchor.item_id, progress } });
        const exited = once(worker, 'exit');
        void exited.catch(() => {});
        assert.deepEqual(await once(worker, 'message'), ['reading']);
        const before = Atomics.load(state, 1);
        const report = reporter.settleJournal?.bind(reporter);
        const failures: { purge: number; owed: number }[] = [];
        for (let purge = 0; purge < 1_000; purge++) {
          screen.setEnabled(false);
          const candidate = await writer.upsertItem({
            ...input,
            external_id: `purge-${purge}`,
            body_text: canary,
          });
          screen.setEnabled(true);
          const receipt = await writer.rescreenItem(candidate.item_id);
          assert.equal(receipt.tier, LEVEL_SECRET);
          // The read-only reporter observes debt without settling it.
          if (report) {
            const { clear_owed_since } = await report();
            if (clear_owed_since !== null) failures.push({ purge, owed: clear_owed_since });
          }
        }
        assert.ok(Atomics.load(state, 1) > before, 'reader did not overlap the purges');
        Atomics.store(state, 0, 1);
        assert.deepEqual(await exited, [0]);
        assert.ok(report, 'Store.settleJournal is required to observe all 1,000 purges');
        assert.equal(failures.length, 0, JSON.stringify(failures.slice(0, 3)));
        assert.deepEqual(await filesWithCanary(dir), []);
      } finally {
        Atomics.store(state, 0, 1);
        if (worker) await worker.terminate();
        await reporter.close();
        await writer.close();
      }
    });
  });
}

if (!isMainThread) {
  await runReadingThread(workerData);
} else if (process.argv[2] === '--journal-fixture') {
  await runChild(process.argv[3]!, process.argv[4]!, process.argv[5] as Promotion);
} else {
  registerTests();
}
