/**
 * Writes a read-only-compatible Olympus v1 data root for all ten v1 sources
 * in v1's exact layout and SQLite schemas (V1_DATA_LAYOUT.md & v1-archive).
 */
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openOwnedDir } from '../../packages/memory-core/src/owned-dir.ts';
import {
  buildVectorPair,
  FIXTURE_CFG,
  isoOffset,
  sha256Hex,
  subjectKey,
  V1_FORMAT,
} from './formats.ts';
import {
  type ItemInput,
  migCasesFor,
  plantSourceItems,
  plantXBookmarks,
  writeStaticAssets,
} from './plant.ts';
import { writeArchiveSpools } from './spools.ts';
import type { SeededRng } from './util.ts';
import type { FixtureRow, FixtureRows, FixtureSchema, FixtureTables } from './v1-fixture-rows.ts';
import * as V1 from './v1-names.ts';
import v1Schemas from './v1-schemas.json' with { type: 'json' };
import * as W from './world.ts';

const T_LOW = V1.V1_TIERS.low;
const T_MID = V1.V1_TIERS.mid;
const T_SEC = V1.V1_TIERS.secret;
const D_INT = V1.V1_DOMAINS.internal;
const D_SEC = V1.V1_DOMAINS.secureLocal;
const D_PUB = V1.V1_DOMAINS.publicSafe;
const SQL = v1Schemas.sql;
const BOUNDED_TEXT_CHARS = 2_000_000;

function writeBoundedTextFile(v1Root: string) {
  const title = 'fictional-sample-log.txt';
  const locator = `files/${title}`;
  // Each 100-character record adds ten extra UTF-8 bytes.
  const source = Array.from({ length: 20_200 }, (_, index) =>
    `Sample ${index}. Échantillon fictif. Café, thé, été, forêt, déjà, Noël, façade.`.padEnd(
      100,
      '.',
    ),
  ).join('');
  writeFileSync(join(v1Root, locator), source);
  const item = {
    id: 'lf-bounded-text',
    domain: D_INT,
    tier: T_LOW,
    title,
    locator,
    mime: 'text/plain',
    sizeBytes: Buffer.byteLength(source),
    text: source.slice(0, BOUNDED_TEXT_CHARS),
  } satisfies ItemInput;
  return { item, sourceChars: source.length };
}

type SchemaKey = Exclude<keyof typeof v1Schemas, 'pragma' | 'sql'>;
function ddl(key: SchemaKey): string {
  const vars: Record<string, string> = {
    ALL_TIERS: V1.sqlIn(V1.V1_ALL_TIERS),
    ALL_DOMAINS: V1.sqlIn(V1.V1_ALL_DOMAINS),
    SNIFFER_TIERS: V1.sqlIn([V1.V1_SNIFFER_TIERS.low, V1.V1_SNIFFER_TIERS.high]),
    WINDOW_TIERS: V1.sqlIn(V1.V1_WINDOW_TIERS),
  };
  const body = v1Schemas[key].join(' ').replace(/\{\{([A-Z_]+)\}\}/g, (_, k: string) => vars[k]!);
  return `${v1Schemas.pragma} ${body}`;
}

export interface SourceLevelCounts {
  low: number;
  mid: number;
  secret: number;
  tombstoned: number;
}

const closeClean = (db: Database): void => {
  db.exec('PRAGMA optimize;');
  db.close(false);
};
const openDdl = (path: string, key: SchemaKey): Database => {
  const db = new Database(path, { create: true });
  db.exec(ddl(key));
  return db;
};
const withDb = (path: string, key: SchemaKey, fn: (db: Database) => void): void => {
  const db = openDdl(path, key);
  fn(db);
  closeClean(db);
};

function openStore(p: string, modelId: string, ts: string, extra?: [string, string]): Database {
  const db = openDdl(p, 'store');
  const s = db.query(SQL.insSync);
  s.run('run-1', 'v1_live', ts, ts);
  if (extra) s.run(extra[0], extra[1], ts, ts);
  db.query(SQL.insModel).run(modelId, V1_FORMAT.vectorDim, `local:${modelId}`, ts);
  return db;
}

const mkStmts = (db: Database) => ({
  item: db.query(SQL.insItem),
  chunk: db.query(SQL.insChunk),
  emb: db.query(SQL.insEmb),
  dig: db.query(SQL.insDig),
});

export function writeV1DataRoot(opts: {
  v1Root: string;
  rng: SeededRng;
  scale: W.ArchiveScale;
  canaries: readonly W.CanaryEntry[];
  speechProgram: string;
  workDir: string;
  embedModelId?: string;
}) {
  const { v1Root, rng, scale, canaries } = opts;
  const embedModelId = opts.embedModelId ?? V1_FORMAT.defaultEmbedModel;
  const ts = isoOffset(0);
  const canaryBySource = new Map<string, W.CanaryEntry[]>();
  for (const c of canaries) {
    canaryBySource.set(c.source, [...(canaryBySource.get(c.source) ?? []), c]);
  }
  const { photos, pdfText, xlsxRows, emailAssets } = writeStaticAssets(v1Root, ts);
  const boundedTextFile = writeBoundedTextFile(v1Root);
  const bulkVecs = Array.from(
    { length: 16 }, // number-ok: 16 clusters
    (_, i) => buildVectorPair(`bulk-cluster-${i}`),
  );
  const registryAccounts: Array<Record<string, unknown>> = [];
  const perSource: Record<string, number> = {};
  const perSourceLevels: Record<string, SourceLevelCounts> = {};
  const itemTextsRaw: Record<string, string> = {};
  let totalItems = 0;
  let xSummary!: W.XBookmarkSummary;
  let chatSummary!: W.ChatAskSummary;
  let emailSummary!: W.EmailAskSummary;
  const folderByKey = new Map(W.X_FOLDERS.map((f) => [`x-folder:${f.id}`, f.name]));

  for (const spec of W.V1_SOURCES) {
    const families = spec.archiveFamilies ?? [null];
    const storesDir = join(v1Root, 'sources', spec.sourceId, '1', 'stores');
    mkdirSync(storesDir, { recursive: true });
    const corpusIds: string[] = [];
    perSourceLevels[spec.sourceId] = { low: 0, mid: 0, secret: 0, tombstoned: 0 };

    for (let fIdx = 0; fIdx < families.length; fIdx++) {
      const fam = families[fIdx]!;
      const pfx = fam ? `${fam}.` : '';
      const effFam = fam ?? spec.family;
      const extraRun: [string, string] | undefined =
        spec.sourceId === 'x.bookmarks' ? ['run-x-archive', 'x_bookmarks_archive'] : undefined;
      const intDb = openStore(join(storesDir, `${pfx}${D_INT}.sqlite`), embedModelId, ts, extraRun);
      const secPath = join(storesDir, `${pfx}${D_SEC}.sqlite`);
      const secDb = openStore(secPath, embedModelId, ts, extraRun);
      const pubDb = spec.hasPublic
        ? openStore(join(storesDir, `${pfx}${D_PUB}.sqlite`), embedModelId, ts)
        : null;
      corpusIds.push(`${spec.sourceId}:${pfx}${D_INT}`, `${spec.sourceId}:${pfx}${D_SEC}`);
      if (pubDb) corpusIds.push(`${spec.sourceId}:${pfx}${D_PUB}`);
      const base = secPath.slice(0, -'.sqlite'.length);
      const ledgerDb = openDdl(`${base}.tier-ledger.sqlite`, 'ledger');
      const snifferDb = openDdl(`${base}.tier-sniffer.sqlite`, 'sniffer');
      const secretsDb = openDdl(`${base}.secret-locations.sqlite`, 'secrets');

      const stmts: Record<V1.V1Domain, ReturnType<typeof mkStmts> | null> = {
        [D_INT]: mkStmts(intDb),
        [D_SEC]: mkStmts(secDb),
        [D_PUB]: pubDb ? mkStmts(pubDb) : null,
      };
      const insLedger = ledgerDb.query(SQL.insLedger);
      const insCopy = ledgerDb.query(SQL.insCopy);
      const insOver = ledgerDb.query(SQL.insOver);
      const insSniff = snifferDb.query(SQL.insSniff);
      const insWin = snifferDb.query(
        SQL.insWin.replace('{{SNIFFER_MODEL}}', FIXTURE_CFG.snifferModelId),
      );
      const insSec = secretsDb.query(SQL.insSec);
      const xTracked: Array<{ id: string; fetchedMin: number; folderName?: string }> = [];
      const parentCache = new Map<string, ItemInput>();

      const insertItem = (
        stmt: ReturnType<typeof mkStmts>['item'],
        it: ItemInput,
        conv: string,
        loc: string,
        authTs: string,
        fetchTs: string,
        hash: string,
        secCopy = false,
      ) =>
        Number(
          stmt.run(
            ...[
              spec.provider,
              effFam,
              'acct-1',
              it.id,
              secCopy ? null : (it.threadId ?? null),
              conv,
              `${spec.provider}:${it.id}${secCopy ? ':sec' : ''}`,
              it.title,
              secCopy ? it.title : (it.searchText ?? `${spec.sourceId} ${it.title}`),
              loc,
              it.mime ?? 'text/plain',
              authTs,
              authTs,
              fetchTs,
              ts,
              hash,
              V1.V1_TRUST[secCopy ? D_SEC : it.domain],
              secCopy ? 0 : (it.tombstoned ?? 0),
              !secCopy && it.tombstoned ? ts : null,
              secCopy ? 'run-1' : (it.syncRunId ?? 'run-1'),
              it.senderId ?? null,
              it.senderLabel ?? null,
              it.senderIsOwner ?? null,
              !secCopy && it.reactions ? JSON.stringify(it.reactions) : null,
              !secCopy && it.folderKeys ? JSON.stringify(it.folderKeys) : null,
              !secCopy && it.parentId ? `${spec.provider}:${it.parentId}` : null,
              secCopy ? null : (it.deferredLocator ?? null),
              !secCopy && it.deferredLocator ? 1 : null,
              secCopy ? null : (it.sizeBytes ?? null),
              !secCopy && it.labels ? JSON.stringify(it.labels) : null,
            ],
          ).lastInsertRowid,
        );

      const writeOne = (rawIt: ItemInput, fastIdx?: number, isBulk = false) => {
        const par = rawIt.parentId ? parentCache.get(rawIt.parentId) : undefined;
        const it: ItemInput = { ...rawIt };
        if (par) {
          for (const k of [
            'conv',
            'threadId',
            'senderId',
            'senderLabel',
            'senderIsOwner',
            'labels',
            'folderKeys',
            'authoredMin',
          ] as const) {
            if (it[k] === undefined) (it as unknown as Record<string, unknown>)[k] = par[k];
          }
        }
        parentCache.set(it.id, it);
        const dbSt = stmts[it.domain]!;
        const conv = it.conv ?? `${spec.provider}-conv-0`;
        const fMin = it.fetchedMin ?? it.authoredMin ?? -60; // number-ok: default offset
        const authTs = isoOffset(it.authoredMin ?? -60); // number-ok: default offset
        const fetchTs = isoOffset(fMin);
        const hash = sha256Hex(it.text);
        const loc = it.locator ?? `/${spec.provider}/${it.id}`;
        const itemPk = insertItem(dbSt.item, it, conv, loc, authTs, fetchTs, hash);
        const trimmed = it.text.trim();
        const subj = subjectKey(spec.provider, 'acct-1', conv, it.id);
        for (let off = 0, ci = 0; off < trimmed.length; off += V1_FORMAT.chunkChars, ci++) {
          const slice = trimmed.slice(off, off + V1_FORMAT.chunkChars);
          const cHash = sha256Hex(slice);
          const chunkPk = Number(
            dbSt.chunk.run(
              itemPk,
              ci,
              slice,
              cHash,
              cHash,
              ts,
              ci === 0 ? (it.mediaPath ?? null) : null,
              ci === 0 ? (it.mediaSha256 ?? null) : null,
            ).lastInsertRowid,
          );
          if (it.tier !== T_SEC) {
            const vp =
              fastIdx !== undefined
                ? bulkVecs[fastIdx % bulkVecs.length]!
                : buildVectorPair(`${spec.sourceId}:${it.id}:${ci}`);
            dbSt.emb.run(chunkPk, embedModelId, itemPk, cHash, vp.f32, ts);
            dbSt.dig.run(chunkPk, embedModelId, itemPk, 'acct-1', vp.digest);
          }
          if (it.windows === 'all' || it.windows === 'partial') {
            const wc = Math.ceil(slice.length / V1_FORMAT.windowChars);
            const limit = it.windows === 'all' ? wc : Math.max(0, wc - 1);
            for (let w = 0; w < limit; w++) insWin.run(subj, cHash, `m-${w}`, w, T_LOW);
          }
        }
        totalItems++;
        perSource[spec.sourceId] = (perSource[spec.sourceId] ?? 0) + 1;
        const lv = perSourceLevels[spec.sourceId]!;
        if (it.tombstoned) {
          lv.tombstoned++;
          return;
        }
        const key4 = [spec.provider, 'acct-1', conv, it.id] as const;
        if (it.tier === T_SEC) {
          lv.secret++;
          insSec.run(...key4, loc, it.title, hash, ts);
        } else if (it.tier === T_MID) lv.mid++;
        else lv.low++;
        if (it.tier !== T_SEC && trimmed.length > 0 && (!isBulk || scale === 'small')) {
          itemTextsRaw[`${spec.sourceId}:${it.id}`] = trimmed;
        }
        if (spec.sourceId === 'x.bookmarks' && it.tier !== T_SEC) {
          xTracked.push({
            id: `x.bookmarks:${it.id}`,
            fetchedMin: fMin,
            folderName: it.folderKeys?.[0] ? folderByKey.get(it.folderKeys[0]) : undefined,
          });
        }
        const dec = it.decidedBy ?? 'sniffer';
        const reasons = JSON.stringify(it.reasons ?? [`content:${it.tier}`]);
        const hasBody = trimmed.length > 0 ? 1 : 0;
        const pend = it.contentPending ?? 0;
        insLedger.run(
          ...key4,
          effFam,
          it.tier,
          it.tier,
          dec,
          reasons,
          it.domain,
          V1.V1_TRUST[it.domain],
          hasBody,
          pend,
          ts,
        );
        insCopy.run(...key4, `${spec.sourceId}:${pfx}${it.domain}`, it.domain, 'current', ts);
        if (dec === 'sniffer') {
          const sniffTier = it.tier === T_MID ? V1.V1_SNIFFER_TIERS.high : V1.V1_SNIFFER_TIERS.low;
          insSniff.run(
            sha256Hex(`${subj}:excerpt`),
            FIXTURE_CFG.snifferModelId,
            sniffTier,
            ts,
            hash,
            subj,
          );
        }
        if (it.overrideTier) {
          insOver.run(...key4, JSON.stringify({ kind: 'tier', tier: it.overrideTier }), ts);
        }
        if (it.alsoInSecure || it.supersededInSecure) {
          insertItem(stmts[D_SEC]!.item, it, conv, loc, authTs, fetchTs, hash, true);
          const state = it.alsoInSecure ? 'current' : 'superseded';
          insCopy.run(...key4, `${spec.sourceId}:${pfx}${D_SEC}`, D_SEC, state, ts);
        }
      };

      const allDbs = [intDb, secDb, pubDb, ledgerDb, snifferDb, secretsDb];
      for (const db of allDbs) db?.exec('BEGIN');
      let xPlanted: ReturnType<typeof plantXBookmarks> | null = null;
      if (fIdx === 0) {
        for (const it of migCasesFor(rng, spec.provider)) writeOne(it);
        for (const c of canaryBySource.get(spec.sourceId) ?? []) {
          const isSecret = c.level === 30; // number-ok: Secret level 30
          writeOne({
            id: c.provider_item_id,
            domain: D_SEC,
            tier: isSecret ? T_SEC : T_MID,
            title: isSecret ? 'Vault credential stub' : 'Confidential studio note',
            text: isSecret
              ? `${W.PLANTED_FACTS.secretOnlyFact} ${c.token}`
              : `Confidential record for Meridian audit. Marker ${c.token}.`,
            decidedBy: isSecret ? 'secret_detector' : 'sniffer',
            senderId: W.PEOPLE[1]!.email,
            senderLabel: W.PEOPLE[1]!.name,
          });
        }
        if (spec.sourceId === 'x.bookmarks') {
          xPlanted = plantXBookmarks(rng, writeOne);
        } else {
          const planted = plantSourceItems(spec, writeOne, photos, pdfText, xlsxRows, emailAssets);
          if (planted.chat) chatSummary = planted.chat;
          if (planted.email) emailSummary = planted.email;
        }
        if (spec.sourceId === 'dropbox.files') {
          for (const ph of photos) {
            (ph.verdict === 'sensitive' ? secDb : intDb)
              .query(SQL.insMedia)
              .run(ph.sha256, ph.verdict, FIXTURE_CFG.photoJudgeId, ts, ts);
          }
        }
      }

      const bulkCount = Math.floor(
        (scale === 'full' ? spec.fullBulk : spec.smallBulk) / families.length,
      );
      for (let b = 0; b < bulkCount; b++) {
        const p = W.PEOPLE[1 + (b % 6)]!; // number-ok: 6 non-owner people
        const isX = spec.sourceId === 'x.bookmarks';
        const isSec = !isX && b % 11 === 0; // number-ok: stride
        const xF = isX && b % 5 < 3 ? W.X_FOLDERS[b % 3] : undefined; // number-ok: folder mix
        const xId = `92000000000000${String(b).padStart(4, '0')}`; // number-ok: ID pad
        const domain = isSec ? D_SEC : spec.hasPublic && b % 17 === 0 ? D_PUB : D_INT; // number-ok: stride
        writeOne(
          {
            id: isX ? xId : `bulk-${effFam}-${b}`,
            domain,
            tier: isSec ? T_MID : T_LOW,
            conv: isX ? 'x-bookmarks' : `${spec.provider}-conv-${b % 12}`, // number-ok: stride
            title: isX ? `@${p.xHandle} on X` : `${spec.sourceId} item ${b}`,
            locator: isX ? `${FIXTURE_CFG.postBaseUrl}/${xId}` : undefined,
            text: `Routine ${spec.provider} note ${b} from ${p.name} on topic ${b % 16} workshop planning.`, // number-ok: stride
            senderId: isX ? `xu-${p.id}` : (p.email ?? p.waJid ?? p.xHandle),
            senderLabel: isX ? `@${p.xHandle}` : p.name,
            senderIsOwner: isX ? 0 : b % 4 === 0 ? 1 : 0, // number-ok: stride
            folderKeys: xF ? [`x-folder:${xF.id}`] : undefined,
            searchText: isX
              ? `X bookmark @${p.xHandle} ${p.name}${xF ? ` ${xF.name} x-folder:${xF.id}` : ''}`
              : undefined,
            authoredMin: -(1000 + b * 7), // number-ok: offsets
          },
          b,
          true,
        );
      }

      if (spec.sourceId === 'local.files') writeOne(boundedTextFile.item);

      if (spec.sourceId === 'x.bookmarks' && xPlanted) {
        xTracked.sort((a, b) => b.fetchedMin - a.fetchedMin || b.id.localeCompare(a.id));
        const folderCounts: Record<string, number> = Object.fromEntries(
          W.X_FOLDERS.map((f) => [f.name, 0]),
        );
        for (const r of xTracked) {
          if (r.folderName) folderCounts[r.folderName] = (folderCounts[r.folderName] ?? 0) + 1;
        }
        xSummary = {
          ...xPlanted,
          totalActive: xTracked.length,
          totalFolderMemberships: Object.values(folderCounts).reduce((a, b) => a + b, 0),
          folderCounts,
          newest20Ids: xTracked.slice(0, 20).map((r) => r.id), // number-ok: top 20
          folder0Newest20Ids: xTracked
            .filter((r) => r.folderName === W.X_FOLDERS[0]!.name)
            .slice(0, 20) // number-ok: top 20
            .map((r) => r.id),
        };
      }
      for (const db of allDbs) {
        if (!db) continue;
        db.exec('COMMIT');
        closeClean(db);
      }
    }
    registryAccounts.push({
      source_id: spec.sourceId,
      slot: '1',
      state: 'active',
      layout: 'folder',
      corpus_ids: corpusIds,
      created_at: ts,
    });
  }

  writeFileSync(
    join(v1Root, 'registry.json'),
    JSON.stringify({ schema: 2, accounts: registryAccounts }, null, 2) + '\n',
  );
  writeExtractionDb(v1Root, ts, boundedTextFile);
  writeAuxDbsAndSpools(v1Root, ts, xSummary, opts.speechProgram, opts.workDir);
  const itemTexts = Object.fromEntries(
    Object.keys(itemTextsRaw)
      .sort()
      .map((k) => [k, itemTextsRaw[k]!]),
  );
  return { totalItems, perSource, perSourceLevels, itemTexts, xSummary, chatSummary, emailSummary };
}

function writeExtractionDb(
  v1Root: string,
  ts: string,
  { item, sourceChars }: ReturnType<typeof writeBoundedTextFile>,
): void {
  withDb(join(v1Root, 'file-extraction-jobs.sqlite'), 'extraction', (db) => {
    const lfCorpus = `local.files:${D_INT}`;
    db.query(SQL.insExtJob).run(lfCorpus, ts, ts, lfCorpus, ts, ts);
    db.query(SQL.insExtArt).run(lfCorpus, W.PLANTED_FACTS.scanFact.length, ts);
    const ref = {
      job_id: 'job-3',
      corpus_id: lfCorpus,
      local_item_id: `local_files:${item.id}`,
      extractor_kind: 'local_text',
      extractor_version: '2026-05-22',
    };
    insertFixtureRows(db, {
      extraction_jobs: [
        {
          ...ref,
          provider: 'local_files',
          account_scope: 'acct-1',
          approved_scope_key: 'local:files',
          provider_item_id: item.id,
          name: item.title,
          mime_type: item.mime,
          size_bytes: item.sizeBytes,
          policy_decision: 'index_allowed',
          status: 'indexed',
          attempts: 1,
          created_at: ts,
          updated_at: ts,
        },
      ],
      extraction_artifacts: [
        {
          ...ref,
          artifact_index: 0,
          artifact_kind: 'document',
          structural_ref_json: JSON.stringify({
            kind: 'whole_file',
            artifact: 'text',
            sourceChars,
            truncationReason: 'max_bounded_text_chars',
          }),
          warnings_json: JSON.stringify(['bounded_text_truncated']),
          chars: item.text.length,
          derived_at: ts,
        },
      ],
    });
  });
}

function writeAuxDbsAndSpools(
  v1Root: string,
  ts: string,
  xSummary: W.XBookmarkSummary,
  speechProgram: string,
  workDir: string,
): void {
  const waCorpus = `["${V1.V1_WA_SOURCE}:${D_INT}"]`;
  withDb(join(v1Root, 'people-index.sqlite'), 'people', (db) => {
    db.query("INSERT INTO people_meta VALUES ('schema_version','2')").run();
    const insId = db.query('INSERT INTO people_identities VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    const insPerson = db.query('INSERT INTO people_persons VALUES (?,?,?,1,10,\'["exact"]\')');
    const insCard = db.query('INSERT INTO people_contact_cards VALUES (?,?,?,?)');
    for (const p of W.PEOPLE.filter((x) => x.isExchanged)) {
      const own = p.isOwner ? 1 : 0;
      insPerson.run(p.id, p.name, own);
      const add = (
        src: string,
        key: string,
        disp: string,
        aliases: string[],
        names: string[],
        cnt: number,
        corpus: string,
        kind: string,
      ) => {
        insId.run(
          `sender:${src}:${key}`,
          src,
          key,
          disp,
          JSON.stringify(aliases),
          JSON.stringify(names),
          own,
          cnt,
          p.id,
          corpus,
          kind,
        );
      };
      if (p.waJid) {
        const waAliases = p.waLid ? [p.waJid, p.waLid] : [p.waJid];
        add('whatsapp', p.waJid, p.name, waAliases, [p.name], 5, waCorpus, 'phone'); // number-ok: count
      }
      if (p.email) {
        add('gmail', p.email, p.name, [p.email], [p.name], 4, `["gmail.email:${D_INT}"]`, 'email'); // number-ok: count
      }
      if (p.xHandle) {
        const xu = `xu-${p.id}`;
        const h = `@${p.xHandle}`;
        add('x', xu, h, [xu, h], [p.name, h], 6, `["x.bookmarks:${D_INT}"]`, 'handle'); // number-ok: count
      }
      if (p.phone || p.email) {
        insCard.run(`card-${p.id}`, p.name, JSON.stringify([p.phone, p.email].filter(Boolean)), ts);
      }
    }
    const [p1, p2, , , p5, p6] = W.PEOPLE.slice(1);
    db.query(SQL.insCorr).run(
      `sender:whatsapp:${p5!.waJid}`,
      `sender:whatsapp:${p6!.waJid}`,
      ts,
      waCorpus,
      `sender:whatsapp:${p2!.waLid}`,
      `sender:gmail:${p2!.email}`,
      ts,
      `["${V1.V1_WA_SOURCE}:${D_INT}","gmail.email:${D_INT}"]`,
      `sender:whatsapp:${p1!.waJid}`,
      p1!.name,
      ts,
      waCorpus,
    );
  });
  withDb(join(v1Root, 'x-bookmarks-api-usage.sqlite'), 'xUsage', (db) => {
    const tot = xSummary.totalActive;
    const xUse = "INSERT INTO x_api_usage_days VALUES ('acct-1','2026-12-08',4,?,?,?,?,?)";
    db.query(xUse).run(tot, tot, tot * 1000, ts, ts); // number-ok: microusd
    const xLive = "INSERT INTO x_bookmarks_live_state VALUES ('acct-1',?,?,?,?,?,?,?)";
    db.query(xLive).run(
      xSummary.apiSamples.fresh.id,
      ts,
      ts,
      ts,
      tot,
      W.X_FOLDERS.length,
      xSummary.totalFolderMemberships,
    );
  });
  const rawX = join(v1Root, 'sources', 'x.bookmarks', '1', 'raw');
  mkdirSync(rawX, { recursive: true });
  withDb(join(rawX, 'x-reconcile.sqlite'), 'xReconcile', (db) => {
    const { totalActive, totalFolderMemberships } = xSummary;
    db.query(SQL.insXSnap).run(ts, ts, totalActive, W.X_FOLDERS.length, totalFolderMemberships);
    const insF = db.query("INSERT INTO x_reconcile_completed_folders VALUES ('acct-1',?,?,?)");
    W.X_FOLDERS.forEach((f, idx) => insF.run(f.id, f.name, idx));
  });
  writeArchiveSpools(v1Root, ts, speechProgram, workDir);
}

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

function insertFixtureRows(db: Database, rows: FixtureRows<FixtureSchema>): void {
  db.transaction(() => {
    for (const [table, records] of Object.entries(rows)) {
      for (const row of records) {
        const cols = Object.keys(row);
        const sql = `INSERT INTO ${identifier(table)} (${cols.map(identifier).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
        db.query(sql).run(...Object.values(row));
      }
    }
  })();
}

function fixtureWriter<S extends FixtureSchema>(schema: S) {
  return (path: string, rows: FixtureRows<S>): string => {
    mkdirSync(dirname(path), { recursive: true });
    const create = !existsSync(path);
    const db = new Database(path, { create });
    try {
      if (create) db.exec(ddl(schema));
      insertFixtureRows(db, rows);
    } finally {
      db.close(false);
    }
    return path;
  };
}

export const writeV1Store = fixtureWriter('store');
export const writeV1Ledger = fixtureWriter('ledger');
export const writeV1Sniffer = fixtureWriter('sniffer');
export const writeV1SecretLocations = fixtureWriter('secrets');
export const writeV1Extraction = fixtureWriter('extraction');
export const writeV1People = fixtureWriter('people');
export const writeV1XReconcile = fixtureWriter('xReconcile');

export function writeV1WalSnapshot(
  path: string,
  checkpointed: FixtureRows<'store'>,
  pending: FixtureRows<'store'>,
): { dbPath: string; walPath: string } {
  const walPath = `${path}-wal`;
  if ([path, walPath, `${path}-shm`].some(existsSync)) {
    throw new Error(`Fixture WAL destination already exists: ${path}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  const stage = openOwnedDir({
    parent: dirname(path),
    name: '.olympus-wal-stage',
    owner: '@olympus/proving-ground',
  });
  const staging = stage.makeLeaf('wal');
  const source = join(staging, 'store.sqlite');
  try {
    writeV1Store(source, checkpointed);
    const db = new Database(source);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      insertFixtureRows(db, pending);
      copyFileSync(source, path);
      copyFileSync(`${source}-wal`, walPath);
    } finally {
      db.close(false);
    }
  } finally {
    stage.removeLeafFiles(staging, ['store.sqlite', 'store.sqlite-wal', 'store.sqlite-shm']);
  }
  return { dbPath: path, walPath };
}

type OwnerConfig =
  | 'tier-rules.json'
  | 'privacy.json'
  | 'mail-source-scopes.json'
  | 'chat-floors.json';

export function writeV1OwnerConfig(
  directory: string,
  name: OwnerConfig,
  document: Readonly<Record<string, unknown>>,
): string {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, name);
  writeFileSync(path, JSON.stringify(document, null, 2) + '\n');
  return path;
}

export function writeV1Root(path: string, linkTo?: string): string {
  if (linkTo === undefined) mkdirSync(path, { recursive: true });
  else {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(linkTo, path, 'dir');
  }
  return path;
}

export function writeV1NamedFile(
  path: string,
  data: string | Uint8Array = 'synthetic fixture\n',
): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { flag: 'wx' });
  return path;
}

/** Readback for fixture tests. SQL and the SQLite driver stay in this module. */
export function readV1FixtureRows(path: string, table: FixtureTables[FixtureSchema]): FixtureRow[] {
  let db: Database;
  if (existsSync(`${path}-wal`)) {
    db = new Database(path, { readonly: true });
  } else {
    try {
      db = new Database(`${pathToFileURL(path).href}?immutable=1`, { readonly: true });
    } catch (err) {
      if ((err as { code?: string })?.code !== 'SQLITE_CANTOPEN') throw err;
      // Linux bun:sqlite builds without SQLITE_OPEN_URI; open rollback-mode fixture directly.
      db = new Database(path, { readonly: true });
    }
  }
  try {
    return db.query<FixtureRow, []>(`SELECT * FROM ${identifier(table)}`).all();
  } finally {
    db.close(false);
  }
}
