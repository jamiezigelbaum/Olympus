// Paged conversation-key traversal and single-row SQL verdict folding for v1 sniffer sidecars.
// Eighth step: every conversation key for an item is visited by bounded pages (Rule 8) and folded
// into the item's most restrictive level; never sampled by MIN/MAX.

import type { Level } from '@olympus/memory-core';
import { V1_SNIFFER_VERDICT_MAP, V1_WINDOW_VERDICT_MAP, sqlLevelCaseExpr } from './v1-levels.ts';
import { v1SubjectKey, type SnifferFact, type StoreCopy, type WindowFact } from './v1-records.ts';
import { V1_READ_PAGE_SIZE, columnExists, tableExists, type V1ReadOnlyDb } from './v1-sql.ts';

export type ConvKeySource = {
  readonly db: V1ReadOnlyDb;
  readonly from: string;
  readonly col: string;
};

type VerdictSpec = {
  readonly from: string;
  readonly col: string;
  readonly expr: { readonly claimSql: string; readonly knownSql: string };
  readonly hasHash: boolean;
  readonly allowNull: boolean;
};

export type SnifferHandle = {
  readonly db: V1ReadOnlyDb;
  readonly sniff: VerdictSpec | null;
  readonly win: VerdictSpec | null;
};

type VerdictAcc = {
  curMax: Level | null;
  curKnown: boolean;
  hasCur: boolean;
  oldMax: Level | null;
};

const ITEM_W = 'provider = ? AND account_scope = ? AND provider_item_id = ?';
const WIN_SQL =
  'SELECT 1 FROM chunk_window_verdicts WHERE subject_key = ? AND content_hash = ? AND window_index = ? LIMIT 1';
const SNIFFER_EXPR = sqlLevelCaseExpr(V1_SNIFFER_VERDICT_MAP, 'tier');
const WIN_SPEC: VerdictSpec = {
  from: 'FROM chunk_window_verdicts',
  col: 'subject_key',
  expr: sqlLevelCaseExpr(V1_WINDOW_VERDICT_MAP, 'tier'),
  hasHash: true,
  allowNull: false,
};

const hasRows = (db: V1ReadOnlyDb, tbl: string, w = '') =>
  tableExists(db, tbl) && Boolean(db.get(`SELECT 1 FROM ${tbl}${w ? ` WHERE ${w}` : ''} LIMIT 1`));
const maxLvl = (a: Level | null, b: number | null | undefined): Level | null =>
  b == null ? a : a === null || b > a ? (b as Level) : a;
const ph = (n: number) => Array(n).fill('?').join(',');
const newAcc = (): VerdictAcc => ({ curMax: null, curKnown: true, hasCur: false, oldMax: null });

export function openSnifferHandles(
  paths: readonly string[],
  openDb: (path: string) => V1ReadOnlyDb,
): SnifferHandle[] {
  return paths.map((p) => {
    const db = openDb(p);
    const hasS =
      tableExists(db, 'sniffer_verdicts') &&
      columnExists(db, 'sniffer_verdicts', 'model_subject') &&
      hasRows(db, 'sniffer_verdicts', 'model_subject IS NOT NULL');
    const sniff: VerdictSpec | null = hasS
      ? {
          from: 'FROM sniffer_verdicts',
          col: 'model_subject',
          expr: SNIFFER_EXPR,
          hasHash: columnExists(db, 'sniffer_verdicts', 'content_hash'),
          allowNull: true,
        }
      : null;
    return { db, sniff, win: hasRows(db, 'chunk_window_verdicts') ? WIN_SPEC : null };
  });
}

export const hasWindowVerdictInSniffers = (
  sniffers: readonly SnifferHandle[],
  subj: string,
  hash: string,
  idx: number,
): boolean => sniffers.some((h) => h.win && Boolean(h.db.get(WIN_SQL, subj, hash, idx)));

function* streamDistinctConvKeys(
  src: ConvKeySource,
  kp: readonly [string, string, string],
): Generator<string[], void, void> {
  const { db, from, col } = src;
  const firstSql = `SELECT DISTINCT ${col} AS ck ${from} WHERE ${ITEM_W} AND ${col} IS NOT NULL ORDER BY ${col} ASC LIMIT ?`;
  const nextSql = `SELECT DISTINCT ${col} AS ck ${from} WHERE ${ITEM_W} AND ${col} IS NOT NULL AND ${col} > ? ORDER BY ${col} ASC LIMIT ?`;
  let last: string | null = null;
  for (;;) {
    const rows: { ck: string }[] =
      last === null
        ? db.all<{ ck: string }>(firstSql, ...kp, V1_READ_PAGE_SIZE)
        : db.all<{ ck: string }>(nextSql, ...kp, last, V1_READ_PAGE_SIZE);
    if (rows.length === 0) break;
    last = rows[rows.length - 1]!.ck;
    yield rows.map((r) => r.ck);
    if (rows.length < V1_READ_PAGE_SIZE) break;
  }
}

/** Single-row SQL aggregate for either sniffer_verdicts or chunk_window_verdicts. */
function queryVerdictOneRow(
  db: V1ReadOnlyDb,
  sp: VerdictSpec,
  subjs: readonly string[],
  pSubj: string | null,
  hashes: readonly string[],
): WindowFact {
  const { from, col, expr, hasHash, allowNull } = sp;
  const effPrimary = pSubj !== null && subjs.includes(pSubj) ? pSubj : null;
  const agg = (w: string, ...p: unknown[]) =>
    db.get<{ cnt: number; mc: number | null; kn: number | null }>(
      `SELECT COUNT(*) AS cnt, MAX(${expr.claimSql}) AS mc, MIN(${expr.knownSql}) AS kn ${from} WHERE ${w}`,
      ...p,
    );
  if (!hasHash || hashes.length <= V1_READ_PAGE_SIZE) {
    let isCur = '0';
    const cp: unknown[] = [];
    if (effPrimary !== null) {
      if (!hasHash) [isCur, cp[0]] = [`${col} = ?`, effPrimary];
      else if (hashes.length > 0) {
        isCur = `(${col} = ? AND (${allowNull ? 'content_hash IS NULL OR ' : ''}content_hash IN (${ph(hashes.length)})))`;
        cp.push(effPrimary, ...hashes);
      } else if (allowNull) [isCur, cp[0]] = [`(${col} = ? AND content_hash IS NULL)`, effPrimary];
    }
    const sql =
      `SELECT MAX(CASE WHEN ${isCur} THEN ${expr.claimSql} END) AS cm, ` +
      `MIN(CASE WHEN ${isCur} THEN ${expr.knownSql} END) AS ck, ` +
      `MAX(CASE WHEN ${isCur} THEN NULL ELSE ${expr.claimSql} END) AS om ${from} WHERE ${col} IN (${ph(subjs.length)})`;
    const r = db.get<{ cm: number | null; ck: number | null; om: number | null }>(
      sql,
      ...cp,
      ...cp,
      ...cp,
      ...subjs,
    );
    return { curMax: maxLvl(null, r?.cm), curKnown: r?.ck === 1, oldMax: maxLvl(null, r?.om) };
  }
  const all = agg(`${col} IN (${ph(subjs.length)})`, ...subjs);
  if (!all?.cnt) return { curMax: null, curKnown: false, oldMax: null };
  let [curMax, curKnown, curCnt] = [null as Level | null, true, 0];
  const fold = (r: ReturnType<typeof agg>) => {
    if (!r?.cnt) return;
    curCnt += r.cnt;
    curMax = maxLvl(curMax, r.mc);
    if (r.kn !== 1) curKnown = false;
  };
  if (effPrimary !== null) {
    if (allowNull) fold(agg(`${col} = ? AND content_hash IS NULL`, effPrimary));
    for (let i = 0; i < hashes.length; i += V1_READ_PAGE_SIZE) {
      const s = hashes.slice(i, i + V1_READ_PAGE_SIZE);
      fold(agg(`${col} = ? AND content_hash IN (${ph(s.length)})`, effPrimary, ...s));
    }
  }
  return {
    curMax,
    curKnown: curCnt > 0 && curKnown,
    oldMax: curCnt < all.cnt ? maxLvl(null, all.mc) : null,
  };
}

function foldVerdict(acc: VerdictAcc, f: WindowFact): void {
  if (f.curMax !== null) {
    acc.curMax = maxLvl(acc.curMax, f.curMax);
    acc.hasCur = true;
    if (!f.curKnown) acc.curKnown = false;
  }
  acc.oldMax = maxLvl(acc.oldMax, f.oldMax);
}

/** Visits every conversation key across all item sources by bounded pages and folds verdicts. */
export function queryPagedVerdicts(
  sniffers: readonly SnifferHandle[],
  kp: readonly [string, string, string],
  copies: readonly StoreCopy[],
  convSources: readonly ConvKeySource[],
  pSubj: string | null,
  hashes: readonly string[],
): { readonly snifferFacts: readonly SnifferFact[]; readonly windowFacts: readonly WindowFact[] } {
  const snifferFacts: SnifferFact[] = [];
  const windowFacts: WindowFact[] = [];
  if (!sniffers.some((h) => h.sniff !== null || h.win !== null))
    return { snifferFacts, windowFacts };
  const sAcc = sniffers.map((h) => (h.sniff ? newAcc() : null));
  const wAcc = sniffers.map((h) => (h.win ? newAcc() : null));
  const page = new Set<string>();
  let sentPrimary = false;
  const flush = () => {
    if (!page.size) return;
    const subjs = [...page];
    page.clear();
    for (let i = 0; i < sniffers.length; i += 1) {
      const h = sniffers[i]!;
      if (h.sniff) foldVerdict(sAcc[i]!, queryVerdictOneRow(h.db, h.sniff, subjs, pSubj, hashes));
      if (h.win) foldVerdict(wAcc[i]!, queryVerdictOneRow(h.db, h.win, subjs, pSubj, hashes));
    }
  };
  const pushSubj = (subj: string) => {
    if (pSubj !== null && subj === pSubj) {
      if (sentPrimary) return;
      sentPrimary = true;
    }
    page.add(subj);
    if (page.size >= V1_READ_PAGE_SIZE) flush();
  };
  const pushConv = (ck: string) => pushSubj(v1SubjectKey(kp[0], kp[1], ck, kp[2]));
  if (pSubj !== null) pushSubj(pSubj);
  for (const c of copies) pushConv(c.row.conv);
  for (const src of convSources)
    for (const ckPage of streamDistinctConvKeys(src, kp)) for (const ck of ckPage) pushConv(ck);
  flush();
  for (const a of sAcc)
    if (a && (a.curMax !== null || a.oldMax !== null))
      snifferFacts.push({ curMax: a.curMax, oldMax: a.oldMax });
  for (const a of wAcc)
    if (a && (a.curMax !== null || a.oldMax !== null))
      windowFacts.push({ curMax: a.curMax, curKnown: a.hasCur && a.curKnown, oldMax: a.oldMax });
  return { snifferFacts, windowFacts };
}
