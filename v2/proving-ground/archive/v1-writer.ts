/**
 * Writes a read-only-compatible Olympus v1 data root for all ten v1 sources
 * in v1's exact layout and SQLite schemas (V1_DATA_LAYOUT.md & v1-archive).
 */
import { Database } from 'bun:sqlite';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FIXTURE_CFG,
  V1_FORMAT,
  buildVectorPair,
  isoOffset,
  sha256Hex,
  subjectKey,
} from './formats.ts';
import {
  migCasesFor,
  plantSourceItems,
  plantXBookmarks,
  writeStaticAssets,
  type ItemInput,
} from './plant.ts';
import { writeArchiveSpools } from './spools.ts';
import type { FixtureRow, FixtureRows, FixtureSchema, FixtureTables } from './v1-fixture-rows.ts';
import type { SeededRng } from './util.ts';
import {
  V1_ALL_DOMAINS,
  V1_ALL_TIERS,
  V1_DOMAINS,
  V1_SNIFFER_TIERS,
  V1_TIERS,
  V1_TRUST,
  V1_WA_SOURCE,
  V1_WINDOW_TIERS,
  sqlIn,
  type V1Domain,
} from './v1-names.ts';
import v1Schemas from './v1-schemas.json' with { type: 'json' };
import {
  PEOPLE,
  PLANTED_FACTS,
  V1_SOURCES,
  X_FOLDERS,
  type ArchiveScale,
  type CanaryEntry,
  type ChatAskSummary,
  type EmailAskSummary,
  type XBookmarkSummary,
} from './world.ts';

const T_LOW = V1_TIERS.low;
const T_MID = V1_TIERS.mid;
const T_SEC = V1_TIERS.secret;
const D_INT = V1_DOMAINS.internal;
const D_SEC = V1_DOMAINS.secureLocal;
const D_PUB = V1_DOMAINS.publicSafe;
const SQL = v1Schemas.sql;

type SchemaKey = Exclude<keyof typeof v1Schemas, 'pragma' | 'sql'>;
function ddl(key: SchemaKey): string {
  const vars: Record<string, string> = {
    ALL_TIERS: sqlIn(V1_ALL_TIERS),
    ALL_DOMAINS: sqlIn(V1_ALL_DOMAINS),
    SNIFFER_TIERS: sqlIn([V1_SNIFFER_TIERS.low, V1_SNIFFER_TIERS.high]),
    WINDOW_TIERS: sqlIn(V1_WINDOW_TIERS),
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

function closeClean(db: Database): void {
  db.exec('PRAGMA optimize;');
  db.close(false);
}

function withDb(path: string, schema: string, fn: (db: Database) => void): void {
  const db = new Database(path, { create: true });
  db.exec(schema);
  fn(db);
  closeClean(db);
}

function openStore(p: string, modelId: string, ts: string, extra?: [string, string]): Database {
  const db = new Database(p, { create: true });
  db.exec(ddl('store'));
  const s = db.query(SQL.insSync);
  s.run('run-1', 'v1_live', ts, ts);
  if (extra) {
    s.run(extra[0], extra[1], ts, ts);
  }
  db.query(SQL.insModel).run(modelId, V1_FORMAT.vectorDim, `local:${modelId}`, ts);
  return db;
}

function mkStmts(db: Database) {
  return {
    item: db.query(SQL.insItem),
    chunk: db.query(SQL.insChunk),
    emb: db.query(SQL.insEmb),
    dig: db.query(SQL.insDig),
  };
}

export function writeV1DataRoot(opts: {
  v1Root: string;
  rng: SeededRng;
  scale: ArchiveScale;
  canaries: readonly CanaryEntry[];
  embedModelId?: string;
}) {
  const { v1Root, rng, scale, canaries } = opts;
  const embedModelId = opts.embedModelId ?? V1_FORMAT.defaultEmbedModel;
  const ts = isoOffset(0);
  const canaryBySource = new Map<string, CanaryEntry[]>();
  for (const c of canaries) {
    canaryBySource.set(c.source, [...(canaryBySource.get(c.source) ?? []), c]);
  }
  const { photos, pdfText, xlsxRows, emailAssets } = writeStaticAssets(v1Root, ts);
  const bulkVecs = Array.from(
    { length: 16 }, // number-ok: 16 clusters
    (_, i) => buildVectorPair(`bulk-cluster-${i}`),
  );
  const registryAccounts: Array<Record<string, unknown>> = [];
  const perSource: Record<string, number> = {};
  const perSourceLevels: Record<string, SourceLevelCounts> = {};
  const itemTextsRaw: Record<string, string> = {};
  let totalItems = 0;
  let xSummary!: XBookmarkSummary;
  let chatSummary!: ChatAskSummary;
  let emailSummary!: EmailAskSummary;
  const folderByKey = new Map(X_FOLDERS.map((f) => [`x-folder:${f.id}`, f.name]));

  for (const spec of V1_SOURCES) {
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
      if (pubDb) {
        corpusIds.push(`${spec.sourceId}:${pfx}${D_PUB}`);
      }
      const base = secPath.slice(0, -'.sqlite'.length);
      const ledgerDb = new Database(`${base}.tier-ledger.sqlite`, { create: true });
      ledgerDb.exec(ddl('ledger'));
      const snifferDb = new Database(`${base}.tier-sniffer.sqlite`, { create: true });
      snifferDb.exec(ddl('sniffer'));
      const secretsDb = new Database(`${base}.secret-locations.sqlite`, { create: true });
      secretsDb.exec(ddl('secrets'));

      const stmts: Record<V1Domain, ReturnType<typeof mkStmts> | null> = {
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

      const writeOne = (rawIt: ItemInput, fastIdx?: number, isBulk = false) => {
        const par = rawIt.parentId ? parentCache.get(rawIt.parentId) : undefined;
        const it: ItemInput = par
          ? {
              ...rawIt,
              conv: rawIt.conv ?? par.conv,
              threadId: rawIt.threadId ?? par.threadId,
              senderId: rawIt.senderId ?? par.senderId,
              senderLabel: rawIt.senderLabel ?? par.senderLabel,
              senderIsOwner: rawIt.senderIsOwner ?? par.senderIsOwner,
              labels: rawIt.labels ?? par.labels,
              folderKeys: rawIt.folderKeys ?? par.folderKeys,
              authoredMin: rawIt.authoredMin ?? par.authoredMin,
            }
          : rawIt;
        parentCache.set(it.id, it);
        const dbSt = stmts[it.domain]!;
        const conv = it.conv ?? `${spec.provider}-conv-0`;
        const fMin = it.fetchedMin ?? it.authoredMin ?? -60; // number-ok: default offset
        const authTs = isoOffset(it.authoredMin ?? -60); // number-ok: default offset
        const fetchTs = isoOffset(fMin);
        const hash = sha256Hex(it.text);
        const loc = it.locator ?? `/${spec.provider}/${it.id}`;
        const itemPk = Number(
          dbSt.item.run(
            spec.provider,
            effFam,
            'acct-1',
            it.id,
            it.threadId ?? null,
            conv,
            `${spec.provider}:${it.id}`,
            it.title,
            it.searchText ?? `${spec.sourceId} ${it.title}`,
            loc,
            it.mime ?? 'text/plain',
            authTs,
            authTs,
            fetchTs,
            ts,
            hash,
            V1_TRUST[it.domain],
            it.tombstoned ?? 0,
            it.tombstoned ? ts : null,
            it.syncRunId ?? 'run-1',
            it.senderId ?? null,
            it.senderLabel ?? null,
            it.senderIsOwner ?? null,
            it.reactions ? JSON.stringify(it.reactions) : null,
            it.folderKeys ? JSON.stringify(it.folderKeys) : null,
            it.parentId ? `${spec.provider}:${it.parentId}` : null,
            it.deferredLocator ?? null,
            it.deferredLocator ? 1 : null,
            it.sizeBytes ?? null,
            it.labels ? JSON.stringify(it.labels) : null,
          ).lastInsertRowid,
        );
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
            for (let w = 0; w < limit; w++) {
              insWin.run(subj, cHash, `m-${w}`, w, T_LOW);
            }
          }
        }
        totalItems++;
        perSource[spec.sourceId] = (perSource[spec.sourceId] ?? 0) + 1;
        const lv = perSourceLevels[spec.sourceId]!;
        if (it.tombstoned) {
          lv.tombstoned++;
          return;
        }
        if (it.tier === T_SEC) {
          lv.secret++;
          insSec.run(spec.provider, 'acct-1', conv, it.id, loc, it.title, hash, ts);
        } else if (it.tier === T_MID) {
          lv.mid++;
        } else {
          lv.low++;
        }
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
        insLedger.run(
          spec.provider,
          'acct-1',
          conv,
          it.id,
          effFam,
          it.tier,
          it.tier,
          it.decidedBy ?? 'sniffer',
          JSON.stringify(it.reasons ?? [`content:${it.tier}`]),
          it.domain,
          V1_TRUST[it.domain],
          trimmed.length > 0 ? 1 : 0,
          it.contentPending ?? 0,
          ts,
        );
        insCopy.run(
          spec.provider,
          'acct-1',
          conv,
          it.id,
          `${spec.sourceId}:${pfx}${it.domain}`,
          it.domain,
          'current',
          ts,
        );
        if (it.decidedBy === 'sniffer' || !it.decidedBy) {
          insSniff.run(
            sha256Hex(`${subj}:excerpt`),
            FIXTURE_CFG.snifferModelId,
            it.tier === T_MID ? V1_SNIFFER_TIERS.high : V1_SNIFFER_TIERS.low,
            ts,
            hash,
            subj,
          );
        }
        if (it.overrideTier) {
          insOver.run(
            spec.provider,
            'acct-1',
            conv,
            it.id,
            JSON.stringify({ kind: 'tier', tier: it.overrideTier }),
            ts,
          );
        }
        if (it.alsoInSecure || it.supersededInSecure) {
          stmts[D_SEC]!.item.run(
            spec.provider,
            effFam,
            'acct-1',
            it.id,
            null,
            conv,
            `${spec.provider}:${it.id}:sec`,
            it.title,
            it.title,
            loc,
            it.mime ?? 'text/plain',
            authTs,
            authTs,
            fetchTs,
            ts,
            hash,
            V1_TRUST[D_SEC],
            0,
            null,
            'run-1',
            it.senderId ?? null,
            it.senderLabel ?? null,
            it.senderIsOwner ?? null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
          );
          insCopy.run(
            spec.provider,
            'acct-1',
            conv,
            it.id,
            `${spec.sourceId}:${pfx}${D_SEC}`,
            D_SEC,
            it.alsoInSecure ? 'current' : 'superseded',
            ts,
          );
        }
      };

      const allDbs = [intDb, secDb, pubDb, ledgerDb, snifferDb, secretsDb];
      for (const db of allDbs) {
        db?.exec('BEGIN');
      }
      let xPlanted: ReturnType<typeof plantXBookmarks> | null = null;
      if (fIdx === 0) {
        for (const it of migCasesFor(rng, spec.provider)) {
          writeOne(it);
        }
        for (const c of canaryBySource.get(spec.sourceId) ?? []) {
          const isSecret = c.level === 30; // number-ok: Secret level 30
          writeOne({
            id: c.provider_item_id,
            domain: D_SEC,
            tier: isSecret ? T_SEC : T_MID,
            title: isSecret ? 'Vault credential stub' : 'Confidential studio note',
            text: isSecret
              ? `${PLANTED_FACTS.secretOnlyFact} ${c.token}`
              : `Confidential record for Meridian audit. Marker ${c.token}.`,
            decidedBy: isSecret ? 'secret_detector' : 'sniffer',
            senderId: PEOPLE[1]!.email,
            senderLabel: PEOPLE[1]!.name,
          });
        }
        if (spec.sourceId === 'x.bookmarks') {
          xPlanted = plantXBookmarks(rng, writeOne);
        } else {
          const planted = plantSourceItems(spec, writeOne, photos, pdfText, xlsxRows, emailAssets);
          if (planted.chat) {
            chatSummary = planted.chat;
          }
          if (planted.email) {
            emailSummary = planted.email;
          }
        }
        if (spec.sourceId === 'dropbox.files') {
          for (const ph of photos) {
            const targetDb = ph.verdict === 'sensitive' ? secDb : intDb;
            targetDb
              .query(SQL.insMedia)
              .run(ph.sha256, ph.verdict, FIXTURE_CFG.photoJudgeId, ts, ts);
          }
        }
      }

      const bulkCount = Math.floor(
        (scale === 'full' ? spec.fullBulk : spec.smallBulk) / families.length,
      );
      for (let b = 0; b < bulkCount; b++) {
        const p = PEOPLE[1 + (b % 6)]!; // number-ok: 6 non-owner people
        const isX = spec.sourceId === 'x.bookmarks';
        const isSec = !isX && b % 11 === 0; // number-ok: stride
        const xF = isX && b % 5 < 3 ? X_FOLDERS[b % 3] : undefined; // number-ok: folder mix
        const xId = `92000000000000${String(b).padStart(4, '0')}`; // number-ok: ID pad
        const domain = isSec
          ? D_SEC
          : spec.hasPublic && b % 17 === 0 // number-ok: stride
            ? D_PUB
            : D_INT;
        writeOne(
          {
            id: isX ? xId : `bulk-${effFam}-${b}`,
            domain,
            tier: isSec ? T_MID : T_LOW,
            conv: isX ? 'x-bookmarks' : `${spec.provider}-conv-${b % 12}`, // number-ok: stride
            title: isX ? `@${p.xHandle} on X` : `${spec.sourceId} item ${b}`,
            locator: isX ? `${FIXTURE_CFG.postBaseUrl}/${xId}` : undefined,
            text:
              `Routine ${spec.provider} note ${b} from ${p.name} on topic ` +
              `${b % 16} workshop planning.`, // number-ok: stride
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

      if (spec.sourceId === 'x.bookmarks' && xPlanted) {
        xTracked.sort((a, b) => b.fetchedMin - a.fetchedMin || b.id.localeCompare(a.id));
        const folderCounts: Record<string, number> = Object.fromEntries(
          X_FOLDERS.map((f) => [f.name, 0]),
        );
        for (const r of xTracked) {
          if (r.folderName) {
            folderCounts[r.folderName] = (folderCounts[r.folderName] ?? 0) + 1;
          }
        }
        xSummary = {
          ...xPlanted,
          totalActive: xTracked.length,
          totalFolderMemberships: Object.values(folderCounts).reduce((a, b) => a + b, 0),
          folderCounts,
          newest20Ids: xTracked.slice(0, 20).map((r) => r.id), // number-ok: top 20
          folder0Newest20Ids: xTracked
            .filter((r) => r.folderName === X_FOLDERS[0]!.name)
            .slice(0, 20) // number-ok: top 20
            .map((r) => r.id),
        };
      }
      for (const db of allDbs) {
        db?.exec('COMMIT');
        if (db) {
          closeClean(db);
        }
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
  writeAuxDbsAndSpools(v1Root, ts, xSummary);
  const itemTexts = Object.fromEntries(
    Object.keys(itemTextsRaw)
      .sort()
      .map((k) => [k, itemTextsRaw[k]!]),
  );
  return { totalItems, perSource, perSourceLevels, itemTexts, xSummary, chatSummary, emailSummary };
}

function writeAuxDbsAndSpools(v1Root: string, ts: string, xSummary: XBookmarkSummary): void {
  const waCorpus = `["${V1_WA_SOURCE}:${D_INT}"]`;
  withDb(join(v1Root, 'people-index.sqlite'), ddl('people'), (db) => {
    db.query("INSERT INTO people_meta VALUES ('schema_version','2')").run();
    const insId = db.query('INSERT INTO people_identities VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (const p of PEOPLE.filter((x) => x.isExchanged)) {
      const own = p.isOwner ? 1 : 0;
      db.query('INSERT INTO people_persons VALUES (?,?,?,1,10,\'["exact"]\')').run(
        p.id,
        p.name,
        own,
      );
      if (p.waJid) {
        insId.run(
          `sender:whatsapp:${p.waJid}`,
          'whatsapp',
          p.waJid,
          p.name,
          JSON.stringify([p.waJid, ...(p.waLid ? [p.waLid] : [])]),
          JSON.stringify([p.name]),
          own,
          5,
          p.id,
          waCorpus,
          'phone', // number-ok: count
        );
      }
      if (p.email) {
        insId.run(
          `sender:gmail:${p.email}`,
          'gmail',
          p.email,
          p.name,
          JSON.stringify([p.email]),
          JSON.stringify([p.name]),
          own,
          4,
          p.id,
          `["gmail.email:${D_INT}"]`, // number-ok: count
          'email',
        );
      }
      if (p.xHandle) {
        insId.run(
          `sender:x:xu-${p.id}`,
          'x',
          `xu-${p.id}`,
          `@${p.xHandle}`,
          JSON.stringify([`xu-${p.id}`, `@${p.xHandle}`]),
          JSON.stringify([p.name, `@${p.xHandle}`]),
          own,
          6,
          p.id, // number-ok: count
          `["x.bookmarks:${D_INT}"]`,
          'handle',
        );
      }
      if (p.phone || p.email) {
        db.query('INSERT INTO people_contact_cards VALUES (?,?,?,?)').run(
          `card-${p.id}`,
          p.name,
          JSON.stringify([p.phone, p.email].filter(Boolean)),
          ts,
        );
      }
    }
    db.query(SQL.insCorr).run(
      `sender:whatsapp:${PEOPLE[5]!.waJid}`,
      `sender:whatsapp:${PEOPLE[6]!.waJid}`,
      ts,
      waCorpus,
      `sender:whatsapp:${PEOPLE[2]!.waLid}`,
      `sender:gmail:${PEOPLE[2]!.email}`,
      ts,
      `["${V1_WA_SOURCE}:${D_INT}","gmail.email:${D_INT}"]`,
      `sender:whatsapp:${PEOPLE[1]!.waJid}`,
      PEOPLE[1]!.name,
      ts,
      waCorpus,
    );
  });
  withDb(join(v1Root, 'file-extraction-jobs.sqlite'), ddl('extraction'), (db) => {
    const lfCorpus = `local.files:${D_INT}`;
    db.query(SQL.insExtJob).run(lfCorpus, ts, ts, lfCorpus, ts, ts);
    db.query(SQL.insExtArt).run(lfCorpus, PLANTED_FACTS.scanFact.length, ts);
  });
  withDb(join(v1Root, 'x-bookmarks-api-usage.sqlite'), ddl('xUsage'), (db) => {
    db.query("INSERT INTO x_api_usage_days VALUES ('acct-1','2026-12-08',4,?,?,?,?,?)").run(
      xSummary.totalActive,
      xSummary.totalActive,
      xSummary.totalActive * 1000, // number-ok: microusd
      ts,
      ts,
    );
    db.query("INSERT INTO x_bookmarks_live_state VALUES ('acct-1',?,?,?,?,?,?,?)").run(
      xSummary.apiSamples.fresh.id,
      ts,
      ts,
      ts,
      xSummary.totalActive,
      X_FOLDERS.length,
      xSummary.totalFolderMemberships,
    );
  });
  const rawX = join(v1Root, 'sources', 'x.bookmarks', '1', 'raw');
  mkdirSync(rawX, { recursive: true });
  withDb(join(rawX, 'x-reconcile.sqlite'), ddl('xReconcile'), (db) => {
    db.query(SQL.insXSnap).run(
      ts,
      ts,
      xSummary.totalActive,
      X_FOLDERS.length,
      xSummary.totalFolderMemberships,
    );
    X_FOLDERS.forEach((f, idx) => {
      db.query("INSERT INTO x_reconcile_completed_folders VALUES ('acct-1',?,?,?)").run(
        f.id,
        f.name,
        idx,
      );
    });
  });
  writeArchiveSpools(v1Root, ts);
}

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

function insertFixtureRows(db: Database, rows: FixtureRows<FixtureSchema>): void {
  db.transaction(() => {
    for (const [table, records] of Object.entries(rows)) {
      for (const row of records) {
        const columns = Object.keys(row).map(identifier).join(', ');
        const placeholders = Object.keys(row)
          .map(() => '?')
          .join(', ');
        db.query(`INSERT INTO ${identifier(table)} (${columns}) VALUES (${placeholders})`).run(
          ...Object.values(row),
        );
      }
    }
  })();
}

function fixtureWriter<S extends FixtureSchema>(
  schema: S,
  prepare?: (db: Database, rows: FixtureRows<S>) => void,
) {
  return (path: string, rows: FixtureRows<S>): string => {
    mkdirSync(dirname(path), { recursive: true });
    const create = !existsSync(path);
    const db = new Database(path, { create });
    try {
      if (create) db.exec(ddl(schema));
      prepare?.(db, rows);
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
export const writeV1Extraction = fixtureWriter('extraction', (db, rows) => {
  // Preview-bearing archives use the optional column the reader's OCR join recognizes.
  if (!rows.extraction_artifacts?.some((row) => Object.hasOwn(row, 'text_preview'))) return;
  const columns = db.query('PRAGMA table_info(extraction_artifacts)').all() as { name: string }[];
  if (!columns.some(({ name }) => name === 'text_preview')) {
    db.exec('ALTER TABLE extraction_artifacts ADD COLUMN text_preview TEXT');
  }
});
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
  const staging = mkdtempSync(join(dirname(path), '.fixture-wal-'));
  try {
    const source = writeV1Store(join(staging, 'store.sqlite'), checkpointed);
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
    rmSync(staging, { recursive: true, force: true });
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
  if (linkTo === undefined) {
    mkdirSync(path, { recursive: true });
  } else {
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
  const uri = existsSync(`${path}-wal`) ? path : `${pathToFileURL(path).href}?immutable=1`;
  const db = new Database(uri, { readonly: true });
  try {
    return db.query<FixtureRow, []>(`SELECT * FROM ${identifier(table)}`).all();
  } finally {
    db.close(false);
  }
}
