/**
 * Node + better-sqlite3 + sqlite-vec metadata-filtered KNN runner for Test 2a.
 *
 * Reads a JSON request from stdin:
 *   { f32File, count, dim, bucketsFile, queries: [{ qIdx, vecB64, filter, truthIds }] }
 * Loads vectors into a temporary SQLite vec0 virtual table with integer `bucket`
 * metadata column, runs metadata-filtered KNN (`WHERE bucket < X AND embedding MATCH ? AND k = 20`),
 * and writes recall@20, p50/p95/p99 ms, index bytes, and peak RSS to stdout.
 */
import { createRequire } from 'node:module';
import { closeSync, openSync, readFileSync, readSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[idx] * 10000) / 10000;
}

function peakRssMb() {
  const ruMb = process.resourceUsage().maxRSS / 1024;
  const curMb = process.memoryUsage().rss / (1024 * 1024);
  return Math.round(Math.max(ruMb, curMb) * 100) / 100;
}

function main() {
  const req = JSON.parse(readFileSync(0, 'utf8'));
  let Database;
  let sqliteVec;
  try {
    Database = require('better-sqlite3');
    sqliteVec = require('sqlite-vec');
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, reasonCode: 'extension_load_failed' }));
    process.exit(0);
  }

  const dbPath = join(tmpdir(), `m0-2a-vec-${process.pid}-${Date.now()}.sqlite`);
  let db;
  try {
    db = new Database(dbPath);
    sqliteVec.load(db);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = OFF');
    db.exec(`CREATE VIRTUAL TABLE vec_items USING vec0(
      id INTEGER PRIMARY KEY,
      bucket INTEGER,
      embedding float[${req.dim}] distance_metric=cosine
    );`);

    const rawBuckets = readFileSync(req.bucketsFile);
    const buckets = new Uint16Array(
      rawBuckets.buffer.slice(rawBuckets.byteOffset, rawBuckets.byteOffset + rawBuckets.byteLength),
    );
    const fd = openSync(req.f32File, 'r');
    const rowBytes = req.dim * 4;
    const chunkRows = 4096;
    const buf = Buffer.allocUnsafe(chunkRows * rowBytes);
    const insert = db.prepare('INSERT INTO vec_items (id, bucket, embedding) VALUES (?, ?, ?)');
    const insertTx = db.transaction((startId, n) => {
      for (let i = 0; i < n; i++) {
        const id = startId + i;
        const vecSlice = Buffer.from(buf.subarray(i * rowBytes, (i + 1) * rowBytes));
        insert.run(BigInt(id), BigInt(buckets[id]), vecSlice);
      }
    });

    let loaded = 0;
    while (loaded < req.count) {
      const toRead = Math.min(chunkRows, req.count - loaded);
      const bytesRead = readSync(fd, buf, 0, toRead * rowBytes, loaded * rowBytes);
      const actualRows = Math.floor(bytesRead / rowBytes);
      if (actualRows <= 0) break;
      insertTx(loaded, actualRows);
      loaded += actualRows;
    }
    closeSync(fd);

    const indexBytes = statSync(dbPath).size;
    const filterClauses = {
      '0.1pct': { sql: 'WHERE bucket = 0 AND embedding MATCH ? AND k = 20', countSql: 'SELECT COUNT(*) AS c FROM vec_items WHERE bucket = 0' },
      '1pct': { sql: 'WHERE bucket < 10 AND embedding MATCH ? AND k = 20', countSql: 'SELECT COUNT(*) AS c FROM vec_items WHERE bucket < 10' },
      '10pct': { sql: 'WHERE bucket < 100 AND embedding MATCH ? AND k = 20', countSql: 'SELECT COUNT(*) AS c FROM vec_items WHERE bucket < 100' },
      '100pct': { sql: 'WHERE embedding MATCH ? AND k = 20', countSql: 'SELECT COUNT(*) AS c FROM vec_items' },
    };

    const byFilter = {};
    for (const [filterName, def] of Object.entries(filterClauses)) {
      const stmt = db.prepare(`SELECT id FROM vec_items ${def.sql}`);
      const qList = req.queriesByFilter[filterName] || [];
      const times = [];
      const recalls = [];
      let candCount = 0;
      if (filterName === '0.1pct') candCount = req.filterCounts['0.1pct'];
      else if (filterName === '1pct') candCount = req.filterCounts['1pct'];
      else if (filterName === '10pct') candCount = req.filterCounts['10pct'];
      else candCount = req.filterCounts['100pct'];

      for (const q of qList) {
        const qBuf = Buffer.from(q.vecB64, 'base64');
        const t0 = nowMs();
        const rows = stmt.all(qBuf);
        times.push(nowMs() - t0);
        const truth = new Set(q.truthIds);
        const denom = Math.max(1, Math.min(20, truth.size));
        let hits = 0;
        for (const r of rows) {
          if (truth.has(Number(r.id))) hits++;
        }
        recalls.push(hits / denom);
      }

      const meanRecall = recalls.length ? recalls.reduce((a, b) => a + b, 0) / recalls.length : null;
      const minRecall = recalls.length ? Math.min(...recalls) : null;
      byFilter[filterName] = {
        candidateCount: candCount,
        queryCount: qList.length,
        recallMean: meanRecall !== null ? Math.round(meanRecall * 1e6) / 1e6 : null,
        recallMin: minRecall !== null ? Math.round(minRecall * 1e6) / 1e6 : null,
        p50Ms: percentile(times, 50),
        p95Ms: percentile(times, 95),
        p99Ms: percentile(times, 99),
        rssMb: peakRssMb(),
        indexBytes,
      };
    }

    process.stdout.write(JSON.stringify({ ok: true, byFilter }));
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, reasonCode: 'extension_load_failed', detail: String(err).slice(0, 120) }));
  } finally {
    try { db?.close(); } catch {}
    for (const suffix of ['', '-wal', '-shm']) {
      try { unlinkSync(`${dbPath}${suffix}`); } catch {}
    }
  }
}

main();
