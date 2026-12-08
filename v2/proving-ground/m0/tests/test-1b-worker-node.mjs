/**
 * Node worker for Test 1b — works as BOTH a worker_threads Worker AND a forked child_process.
 * Uses `better-sqlite3`.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isMainThread, parentPort } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

let cachedDb = null;
let cachedPath = '';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function handleReq(req) {
  const t0 = nowMs();
  let openedNew = false;
  let db = null;
  let shouldClose = false;
  try {
    if (req.reopenEvery || !cachedDb || cachedPath !== req.dbPath) {
      if (cachedDb && cachedPath !== req.dbPath) {
        try { cachedDb.close(); } catch {}
        cachedDb = null;
      }
      db = new Database(req.dbPath, { readonly: true, timeout: 5000 });
      openedNew = true;
      if (req.reopenEvery) {
        shouldClose = true;
      } else {
        cachedDb = db;
        cachedPath = req.dbPath;
      }
    } else {
      db = cachedDb;
    }

    const row = db.prepare('SELECT body_text, body_hash FROM items WHERE id = ?').get(req.targetItemId);
    let corrupt = false;
    if (row && row.body_text !== null && row.body_hash !== null) {
      if (sha256(row.body_text) !== row.body_hash) corrupt = true;
    }
    db.prepare('SELECT item_id FROM chunks_fts WHERE chunks_fts MATCH ? LIMIT 5').all(req.ftsTerm);
    return { reqId: req.reqId, ok: true, corrupt, openedNew, readMs: nowMs() - t0 };
  } catch {
    return { reqId: req.reqId, ok: false, corrupt: false, openedNew, readMs: nowMs() - t0 };
  } finally {
    if (shouldClose && db) {
      try { db.close(); } catch {}
    }
  }
}

if (!isMainThread && parentPort) {
  parentPort.on('message', (msg) => {
    if (msg && msg.cmd === 'shutdown') {
      if (cachedDb) try { cachedDb.close(); } catch {}
      process.exit(0);
    }
    parentPort.postMessage(handleReq(msg));
  });
} else {
  process.on('message', (msg) => {
    if (msg && msg.cmd === 'shutdown') {
      if (cachedDb) try { cachedDb.close(); } catch {}
      process.exit(0);
    }
    if (process.send) process.send(handleReq(msg));
  });
}
