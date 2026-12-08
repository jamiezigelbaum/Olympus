/**
 * Bun Worker thread reader for Test 11 (continuous list + FTS5 search during rule raise).
 * Uses shared atomic phase (0=baseline, 1=during_tx, 2=post_tx, 3=stop) so no
 * cross-thread clock origin drift can misclassify queries.
 */
import { Database } from 'bun:sqlite';

const selfWorker = globalThis as unknown as {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage: (msg: unknown) => void;
};

selfWorker.onmessage = (ev: MessageEvent) => {
  const { dbPath, phaseSignal } = ev.data as { dbPath: string; phaseSignal: SharedArrayBuffer };
  const phase = new Int32Array(phaseSignal);
  const db = new Database(dbPath, { readonly: true });
  db.exec('PRAGMA busy_timeout = 5000;');
  const listStmt = db.query('SELECT id, title, saved_at FROM items WHERE tier = 0 ORDER BY saved_at DESC LIMIT 20');
  const ftsStmt = db.query(
    'SELECT f.item_id FROM chunks_fts f JOIN items i ON i.id = f.item_id WHERE chunks_fts MATCH ? AND i.tier = 0 LIMIT 20',
  );
  const terms = ['milestone', 'schedule', 'budget', 'database', 'review'];

  const baseList: number[] = [];
  const baseFts: number[] = [];
  const duringList: number[] = [];
  const duringFts: number[] = [];
  let maxDuring = 0;
  let busyErrors = 0;
  let iter = 0;

  while (true) {
    const pBefore = Atomics.load(phase, 0);
    if (pBefore >= 3) break;
    const t0 = performance.now();
    const isList = iter % 2 === 0;
    try {
      if (isList) listStmt.all();
      else ftsStmt.all(terms[iter % terms.length]!);
      const dt = performance.now() - t0;
      const pAfter = Atomics.load(phase, 0);
      if (pBefore === 0 && pAfter === 0) {
        if (isList) baseList.push(dt);
        else baseFts.push(dt);
      } else if (pBefore === 1 || pAfter === 1) {
        if (isList) duringList.push(dt);
        else duringFts.push(dt);
        if (dt > maxDuring) maxDuring = dt;
      }
    } catch {
      busyErrors++;
    }
    iter++;
  }
  db.close();
  selfWorker.postMessage({ baseList, baseFts, duringList, duringFts, maxDuring, busyErrors });
};
