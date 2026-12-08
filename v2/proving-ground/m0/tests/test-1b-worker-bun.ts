/**
 * Bun worker for Test 1b — works as BOTH a Web/Bun Worker thread AND a stdio child process.
 *
 * Exercises the exact R37 Bun failure modes:
 *  - Opens and closes SQLite connections repeatedly under concurrent writes.
 *  - Verifies SHA-256 checksum on every read row (`body_hash === sha256(body_text)`).
 *  - Executes FTS5 queries alongside point reads.
 *  - Echoes every request ID (`reqId`) so the coordinator detects any lost reply or stall.
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

interface WorkRequest {
  reqId: number;
  dbPath: string;
  targetItemId: string;
  ftsTerm: string;
  reopenEvery: boolean;
}

interface WorkReply {
  reqId: number;
  ok: boolean;
  corrupt: boolean;
  openedNew: boolean;
  readMs: number;
}

let cachedDb: Database | null = null;
let cachedPath = '';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function handleReq(req: WorkRequest): WorkReply {
  const t0 = performance.now();
  let openedNew = false;
  let db: Database | null = null;
  let shouldClose = false;
  try {
    if (req.reopenEvery || !cachedDb || cachedPath !== req.dbPath) {
      if (cachedDb && cachedPath !== req.dbPath) {
        try { cachedDb.close(); } catch {}
        cachedDb = null;
      }
      db = new Database(req.dbPath, { readonly: true });
      db.exec('PRAGMA busy_timeout = 5000;');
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

    const row = db
      .query(`SELECT body_text, body_hash FROM items WHERE id = ?`)
      .get(req.targetItemId) as { body_text: string | null; body_hash: string | null } | null;

    let corrupt = false;
    if (row && row.body_text !== null && row.body_hash !== null) {
      if (sha256(row.body_text) !== row.body_hash) corrupt = true;
    }

    // Exercise FTS5 alongside point lookup
    db.query(`SELECT item_id FROM chunks_fts WHERE chunks_fts MATCH ? LIMIT 5`).all(req.ftsTerm);

    return { reqId: req.reqId, ok: true, corrupt, openedNew, readMs: performance.now() - t0 };
  } catch {
    return { reqId: req.reqId, ok: false, corrupt: false, openedNew, readMs: performance.now() - t0 };
  } finally {
    if (shouldClose && db) {
      try { db.close(); } catch {}
    }
  }
}

if (process.argv.includes('--child-process')) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as WorkRequest | { cmd: 'shutdown' };
    if ('cmd' in msg && msg.cmd === 'shutdown') {
      if (cachedDb) try { cachedDb.close(); } catch {}
      process.exit(0);
    }
    const reply = handleReq(msg as WorkRequest);
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  });
} else {
  // Bun Worker thread mode
  const selfWorker = globalThis as unknown as {
    onmessage: ((ev: MessageEvent) => void) | null;
    postMessage: (msg: unknown) => void;
  };
  selfWorker.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as WorkRequest | { cmd: 'shutdown' };
    if ('cmd' in msg && msg.cmd === 'shutdown') {
      if (cachedDb) try { cachedDb.close(); } catch {}
      return;
    }
    selfWorker.postMessage(handleReq(msg as WorkRequest));
  };
}
