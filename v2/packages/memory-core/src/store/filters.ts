// Parameterized SQL filter builder for ItemFilter and safe FTS5 query formatters.

import { LEVEL_SECRET, type DisambiguationCandidate, type ItemFilter } from '../types.ts';
import type { SqlParam } from './driver.ts';

export interface BuiltFilter {
  readonly clauses: string[];
  readonly params: SqlParam[];
}
export const escapeLike = (raw: string): string => raw.replace(/[\\%_]/g, '\\$&');
export const placeholders = (n: number): string => new Array<string>(n).fill('?').join(', ');

export function buildFtsQuery(raw: string, mode: 'and' | 'or' = 'and'): string | null {
  const matches = raw.match(/[\p{L}\p{N}_]+(\*)?/gu);
  if (!matches?.length) return null;
  const parts = matches
    .map((t) =>
      t.endsWith('*')
        ? t.length > 1
          ? `"${t.slice(0, -1).replace(/"/g, '""')}"*`
          : ''
        : `"${t.replace(/"/g, '""')}"`,
    )
    .filter(Boolean);
  return parts.length ? parts.join(mode === 'or' ? ' OR ' : ' ') : null;
}

export const buildTrigramQuery = (raw: string): string | null => {
  const t = raw.trim();
  return t.length > 2 ? `"${t.replace(/"/g, '""')}"` : null;
};

export function pushInFilter(
  clauses: string[],
  params: SqlParam[],
  col: string,
  val: string | readonly string[] | undefined,
): void {
  if (val === undefined) return;
  const list = Array.isArray(val) ? val : [val];
  if (list.length === 0) clauses.push('1 = 0');
  else if (list.length === 1) {
    clauses.push(`${col} = ?`);
    params.push(list[0]!);
  } else {
    clauses.push(`${col} IN (${placeholders(list.length)})`);
    params.push(...list);
  }
}

export function whereEq(pairs: readonly (readonly [string, SqlParam | undefined])[]): {
  readonly where: string;
  readonly params: SqlParam[];
} {
  const c: string[] = [];
  const p: SqlParam[] = [];
  for (const [col, val] of pairs) {
    if (val !== undefined) {
      c.push(`${col} = ?`);
      p.push(val);
    }
  }
  return { where: c.length ? `WHERE ${c.join(' AND ')}` : '', params: p };
}

export interface SqlPredicate {
  readonly clause: string;
  readonly params: readonly SqlParam[];
}

export function folderMatchPredicate(folder: string, alias = 'fld'): SqlPredicate {
  return {
    clause: `(${alias}.id = ? OR LOWER(${alias}.name) = LOWER(?) OR LOWER(COALESCE(${alias}.path, '')) = LOWER(?))`,
    params: [folder, folder, folder],
  };
}

/**
 * Matches items in the target folder OR any descendant folder — walking both
 * explicit `parent_folder_id` trees and slash-delimited path hierarchies
 * (e.g. `/2 Areas/Work` -> `/2 Areas/Work/Planning/...`) within the same account.
 * Uses exact binary range bounds (`>= prefix/' AND < prefix'0'`) on the indexed
 * `LOWER(COALESCE(NULLIF(path, ''), name))` expression to avoid LIKE wildcard bugs
 * (such as `_inbox`) and sibling prefix collisions (`/Work` vs `/Work2`).
 */
function folderSubtreeItemPredicate(folder: string, itemAlias: string): SqlPredicate {
  const rootPred = folderMatchPredicate(folder, 'fld');
  const normExpr = (a: string): string => `LOWER(COALESCE(NULLIF(${a}.path, ''), ${a}.name))`;
  return {
    clause:
      `${itemAlias}.id IN (` +
      `WITH RECURSIVE root_f(id, account_id, pfx, pfx_hi) AS MATERIALIZED (` +
      `SELECT fld.id, fld.account_id, ` +
      `CASE WHEN COALESCE(NULLIF(fld.path, ''), fld.name) LIKE '/%' ` +
      `THEN LOWER(rtrim(COALESCE(NULLIF(fld.path, ''), fld.name), '/')) || '/' ELSE NULL END, ` +
      `CASE WHEN COALESCE(NULLIF(fld.path, ''), fld.name) LIKE '/%' ` +
      `THEN LOWER(rtrim(COALESCE(NULLIF(fld.path, ''), fld.name), '/')) || '0' ELSE NULL END ` +
      `FROM folders fld WHERE ${rootPred.clause}), ` +
      `folder_sub(id) AS (` +
      `SELECT id FROM root_f ` +
      `UNION ` +
      `SELECT c.id FROM root_f r CROSS JOIN folders c ` +
      `WHERE c.account_id = r.account_id AND r.pfx IS NOT NULL ` +
      `AND ${normExpr('c')} >= r.pfx AND ${normExpr('c')} < r.pfx_hi ` +
      `UNION ` +
      `SELECT c.id FROM folder_sub s CROSS JOIN folders c ON c.parent_folder_id = s.id) ` +
      `SELECT ifd.item_id FROM folder_sub fs CROSS JOIN item_folders ifd ON ifd.folder_id = fs.id)`,
    params: rootPred.params,
  };
}

const MAX_CONV_QUERY_TOKENS = 8; // number-ok: bounded token-match clauses
const MAX_PERSON_QUERY_TOKENS = 6; // number-ok: bounded person display-name word tokens

function foldedWordsExpr(colExpr: string): string {
  // Normalize common punctuation into spaces so word-boundary LIKE ('% token %')
  // matches "Vd. Jayadā Stadelmann" -> "jayada" and "Daniel Polo Zamorano" -> "daniel"+"polo"
  // without false positives like "dan" matching "jordan".
  return `(' ' || replace(replace(replace(replace(replace(replace(replace(fold_text(${colExpr}), '.', ' '), '-', ' '), '_', ' '), ',', ' '), '/', ' '), '(', ' '), ')', ' ') || ' ')`;
}

function personDisplayMatchPredicate(colExpr: string, rawQuery: string): SqlPredicate {
  const folded = foldSearchText(rawQuery.trim());
  const tokens = [
    ...new Set((folded.match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2)),
  ].slice(0, MAX_PERSON_QUERY_TOKENS);
  if (tokens.length === 0 || folded.includes('@') || /^\+?\d[\d\s\-()]+$/.test(folded)) {
    return {
      clause: `fold_text(${colExpr}) = ?`,
      params: [folded],
    };
  }
  const wordsExpr = foldedWordsExpr(colExpr);
  const tokenSql = tokens.map(() => `${wordsExpr} LIKE ? ESCAPE '\\'`).join(' AND ');
  return {
    clause: `(fold_text(${colExpr}) = ? OR (${tokenSql}))`,
    params: [folded, ...tokens.map((t) => `% ${escapeLike(t)} %`)],
  };
}

const ORDINAL_PAIRS: readonly (readonly [string, string])[] = [
  ['first', '1st'],
  ['second', '2nd'],
  ['third', '3rd'],
  ['fourth', '4th'],
  ['fifth', '5th'],
  ['sixth', '6th'],
  ['seventh', '7th'],
  ['eighth', '8th'],
  ['ninth', '9th'],
  ['tenth', '10th'],
  ['eleventh', '11th'],
  ['twelfth', '12th'],
  ['thirteenth', '13th'],
  ['fourteenth', '14th'],
  ['fifteenth', '15th'],
  ['sixteenth', '16th'],
  ['seventeenth', '17th'],
  ['eighteenth', '18th'],
  ['nineteenth', '19th'],
  ['twentieth', '20th'],
];

const ORDINAL_SWAP: ReadonlyMap<string, string> = new Map(
  ORDINAL_PAIRS.flatMap(([word, num]) => [
    [word, num],
    [num, word],
  ]),
);

function swapOrdinalToken(tok: string): string {
  return ORDINAL_SWAP.get(tok) ?? tok;
}

function buildConversationQueryVariants(rawQuery: string): readonly string[] {
  const folded = foldSearchText(rawQuery.trim());
  if (!folded) return [];
  const swapped = folded.split(/\s+/).map(swapOrdinalToken).join(' ');
  return swapped !== folded ? [folded, swapped] : [folded];
}

export function conversationQueryPredicate(rawQuery: string, alias = 'cq'): SqlPredicate | null {
  const q = rawQuery.trim();
  if (!q) return null;
  const variants = buildConversationQueryVariants(q);
  if (variants.length === 0) return null;
  const branches: string[] = [];
  const params: SqlParam[] = [];
  for (const folded of variants) {
    branches.push(`fold_text(${alias}.title) LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLike(folded)}%`);
    const tri = buildTrigramQuery(folded);
    if (tri) {
      branches.push(
        `${alias}.id IN (SELECT ne.target_id FROM names_trigram_fts nf JOIN names_fts_entries ne ON ne.rowid = nf.rowid WHERE ne.entity_kind = 'conversation' AND names_trigram_fts MATCH ?)`,
      );
      params.push(tri);
    }
    const tokens = [
      ...new Set((folded.match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2)),
    ].slice(0, MAX_CONV_QUERY_TOKENS);
    if (tokens.length >= 2) {
      branches.push(
        `(${tokens.map(() => `fold_text(${alias}.title) LIKE ? ESCAPE '\\'`).join(' AND ')})`,
      );
      for (const tok of tokens) params.push(`%${escapeLike(tok)}%`);
    }
  }
  return {
    clause: branches.length === 1 ? branches[0]! : `(${branches.join(' OR ')})`,
    params,
  };
}

type ContainerTarget = 'item' | 'account';

function buildContainerFilterSql(
  target: ContainerTarget,
  filter?: ItemFilter,
  alias = target === 'item' ? 'i' : 'a',
): BuiltFilter {
  const clauses: string[] = [];
  const params: SqlParam[] = [];
  if (!filter) return { clauses, params };

  pushInFilter(clauses, params, `${alias}.source`, filter.source);

  if (filter.account_id !== undefined) {
    clauses.push(`${target === 'item' ? `${alias}.account_id` : `${alias}.id`} = ?`);
    params.push(filter.account_id);
  }

  if (filter.conversation_id !== undefined) {
    clauses.push(
      target === 'item'
        ? `${alias}.conversation_id = ?`
        : `EXISTS (SELECT 1 FROM conversations cq WHERE cq.account_id = ${alias}.id AND cq.id = ?)`,
    );
    params.push(filter.conversation_id);
  }

  if (filter.conversation_query !== undefined) {
    const pred = conversationQueryPredicate(filter.conversation_query, 'cq');
    if (pred) {
      if (target === 'item') {
        clauses.push(
          `${alias}.conversation_id IN (SELECT cq.id FROM conversations cq WHERE ${pred.clause})`,
        );
      } else {
        clauses.push(
          `EXISTS (SELECT 1 FROM conversations cq WHERE cq.account_id = ${alias}.id AND ${pred.clause})`,
        );
      }
      params.push(...pred.params);
    }
  }

  if (filter.folder !== undefined) {
    if (target === 'item') {
      const pred = folderSubtreeItemPredicate(filter.folder, alias);
      clauses.push(pred.clause);
      params.push(...pred.params);
    } else {
      const pred = folderMatchPredicate(filter.folder, 'fld');
      clauses.push(
        `EXISTS (SELECT 1 FROM folders fld WHERE fld.account_id = ${alias}.id AND ${pred.clause})`,
      );
      params.push(...pred.params);
    }
  }

  if (filter.parent_item_id !== undefined) {
    clauses.push(
      target === 'item'
        ? `${alias}.parent_item_id = ?`
        : `EXISTS (SELECT 1 FROM items pi WHERE pi.account_id = ${alias}.id AND pi.status = 'live' AND pi.tier != ? AND pi.id = ?)`,
    );
    if (target === 'item') params.push(filter.parent_item_id);
    else params.push(LEVEL_SECRET, filter.parent_item_id);
  }

  if (filter.top_level_only === true) {
    clauses.push(
      target === 'item'
        ? `+${alias}.parent_item_id IS NULL`
        : `EXISTS (SELECT 1 FROM items pi WHERE pi.account_id = ${alias}.id AND pi.status = 'live' AND pi.tier != ? AND pi.parent_item_id IS NULL)`,
    );
    if (target === 'account') params.push(LEVEL_SECRET);
  }

  return { clauses, params };
}

export function buildAccountReachFilterSql(filter?: ItemFilter, alias = 'a'): BuiltFilter {
  return buildContainerFilterSql('account', filter, alias);
}

const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildItemFilterSql(filter?: ItemFilter, alias = 'i'): BuiltFilter {
  const { clauses, params } = buildContainerFilterSql('item', filter, alias);
  if (!filter) return { clauses, params };

  if (filter.person !== undefined) {
    const p = filter.person.trim();
    if (EXACT_UUID_RE.test(p)) {
      clauses.push(
        `${alias}.id IN (` +
          `SELECT ip.item_id FROM item_people ip WHERE ip.person_id = ? ` +
          `UNION ` +
          `SELECT i2.id FROM identities sid CROSS JOIN items i2 ON i2.sender_identity_id = sid.id ` +
          `WHERE sid.person_id = ? AND i2.status = 'live' AND i2.tier != ?` +
          `)`,
      );
      params.push(p, p, LEVEL_SECRET);
    } else {
      const pFolded = foldSearchText(p);
      const perName = personDisplayMatchPredicate('per.display_name', filter.person);
      const pidName = personDisplayMatchPredicate("COALESCE(pid.display_name, '')", filter.person);
      clauses.push(
        `${alias}.id IN (` +
          `WITH matched_p(id) AS MATERIALIZED (` +
          `SELECT per.id FROM people per WHERE per.id = ? OR ${perName.clause} ` +
          `UNION ` +
          `SELECT pid.person_id FROM identities pid JOIN people sp ON sp.id = pid.person_id ` +
          `WHERE ${pidName.clause} OR fold_text(pid.value_norm) = ?` +
          `), matched_sid(id) AS MATERIALIZED (` +
          `SELECT sid.id FROM matched_p mp CROSS JOIN identities sid ON sid.person_id = mp.id` +
          `) ` +
          `SELECT ip.item_id FROM matched_p mp CROSS JOIN item_people ip ON ip.person_id = mp.id ` +
          `UNION ` +
          `SELECT i2.id FROM matched_sid ms CROSS JOIN items i2 ON i2.sender_identity_id = ms.id ` +
          `WHERE i2.status = 'live' AND i2.tier != ?` +
          `)`,
      );
      params.push(filter.person, ...perName.params, ...pidName.params, pFolded, LEVEL_SECRET);
    }
  }
  if (filter.author !== undefined) {
    const a = filter.author;
    const aFolded = foldSearchText(a.trim());
    const perName = personDisplayMatchPredicate('per.display_name', a);
    const pidName = personDisplayMatchPredicate("COALESCE(pid.display_name, '')", a);
    const spName = personDisplayMatchPredicate('sp.display_name', a);
    const sidName = personDisplayMatchPredicate("COALESCE(sid.display_name, '')", a);
    clauses.push(
      `${alias}.id IN (` +
        `WITH matched_p(id) AS MATERIALIZED (` +
        `SELECT per.id FROM people per WHERE per.id = ? OR ${perName.clause} ` +
        `UNION ` +
        `SELECT pid.person_id FROM identities pid JOIN people sp ON sp.id = pid.person_id ` +
        `WHERE ${pidName.clause} OR fold_text(pid.value_norm) = ?` +
        `), matched_sid(id) AS MATERIALIZED (` +
        `SELECT sid.id FROM identities sid JOIN people sp ON sp.id = sid.person_id ` +
        `WHERE sid.id = ? OR sp.id = ? OR ${spName.clause} ` +
        `OR ${sidName.clause} OR fold_text(sid.value_norm) = ?` +
        `) ` +
        `SELECT i2.id FROM matched_sid ms CROSS JOIN items i2 ON i2.sender_identity_id = ms.id ` +
        `WHERE i2.status = 'live' AND i2.tier != ? ` +
        `UNION ` +
        `SELECT ip.item_id FROM matched_p mp CROSS JOIN item_people ip ON ip.person_id = mp.id ` +
        `WHERE ip.role = 'sender'` +
        `)`,
    );
    params.push(
      a,
      ...perName.params,
      ...pidName.params,
      aFolded,
      a,
      a,
      ...spName.params,
      ...sidName.params,
      aFolded,
      LEVEL_SECRET,
    );
  }
  if (filter.from_me !== undefined) {
    clauses.push(`${alias}.is_from_me = ?`);
    params.push(filter.from_me ? 1 : 0);
  }
  if (filter.has_attachment !== undefined) {
    const ex = `EXISTS (SELECT 1 FROM items ch WHERE ch.parent_item_id = ${alias}.id AND ch.status = 'live' AND ch.tier != ?)`;
    clauses.push(filter.has_attachment ? ex : `NOT ${ex}`);
    params.push(LEVEL_SECRET);
  }
  pushInFilter(clauses, params, `${alias}.media_kind`, filter.media_kind);

  const dateCol =
    filter.date_field === 'saved_at'
      ? `${alias}.saved_at`
      : `COALESCE(${alias}.authored_at, ${alias}.saved_at)`;
  if (filter.after !== undefined) {
    clauses.push(`${dateCol} >= ?`);
    params.push(filter.after);
  }
  if (filter.before !== undefined) {
    clauses.push(`${dateCol} <= ?`);
    params.push(filter.before);
  }
  return { clauses, params };
}

export function hasItemLevelFilter(f?: ItemFilter): boolean {
  return (
    f !== undefined &&
    (f.conversation_id !== undefined ||
      Boolean(f.conversation_query?.trim()) ||
      f.person !== undefined ||
      f.author !== undefined ||
      f.from_me !== undefined ||
      f.parent_item_id !== undefined ||
      f.top_level_only === true ||
      f.has_attachment !== undefined ||
      f.media_kind !== undefined ||
      f.after !== undefined ||
      f.before !== undefined)
  );
}

export function foldSearchText(raw: string): string {
  return raw.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

export function extractSearchWords(raw: string): string[] {
  const matches = foldSearchText(raw).match(/[\p{L}\p{N}_]+/gu);
  return matches ? [...new Set(matches)] : [];
}

export interface SearchMatchParts {
  readonly filterSql: BuiltFilter;
  readonly ftsExpr: string | null;
  readonly titleSql: string | null;
  readonly titleParams: readonly SqlParam[];
  readonly titleTrigramExpr: string | null;
  readonly folderSql: string | null;
  readonly folderWordSql: string | null;
  readonly folderParams: readonly SqlParam[];
  readonly titleOrFolderSql: string | null;
  readonly titleOrFolderParams: readonly SqlParam[];
}

/** Single match builder shared by `searchFts`, `searchTitles`, and `countSearchMatches` (A26). */
export function buildSearchMatchParts(
  query: string,
  filter?: ItemFilter,
  alias = 'i',
): SearchMatchParts {
  const filterSql = buildItemFilterSql(filter, alias);
  const ftsExpr = buildFtsQuery(query);
  const words = extractSearchWords(query);
  if (words.length === 0) {
    return {
      filterSql,
      ftsExpr,
      titleSql: null,
      titleParams: [],
      titleTrigramExpr: null,
      folderSql: null,
      folderWordSql: null,
      folderParams: [],
      titleOrFolderSql: null,
      titleOrFolderParams: [],
    };
  }
  const titleSql = `(${alias}.title IS NOT NULL AND ${words.map(() => `INSTR(fold_text(${alias}.title), ?) > 0`).join(' AND ')})`;
  const titleParams: SqlParam[] = [...words];
  const triWords = words.filter((w) => w.length >= 3 && /^[a-z0-9_]+$/.test(w));
  const titleTrigramExpr =
    triWords.length > 0 ? triWords.map((w) => `"${w.replace(/"/g, '""')}"`).join(' ') : null;
  const folderWordSql = words
    .map(
      () =>
        "(INSTR(fold_text(fld.name), ?) > 0 OR INSTR(fold_text(COALESCE(fld.path, '')), ?) > 0)",
    )
    .join(' AND ');
  const folderSql = `EXISTS (SELECT 1 FROM item_folders ifd JOIN folders fld ON fld.id = ifd.folder_id WHERE ifd.item_id = ${alias}.id AND ${folderWordSql})`;
  const folderParams: SqlParam[] = words.flatMap((w) => [w, w]);
  return {
    filterSql,
    ftsExpr,
    titleSql,
    titleParams,
    titleTrigramExpr,
    folderSql,
    folderWordSql,
    folderParams,
    titleOrFolderSql: `(${titleSql} OR ${folderSql})`,
    titleOrFolderParams: [...titleParams, ...folderParams],
  };
}

export function expandSearchNameKinds(
  kinds?: readonly DisambiguationCandidate['kind'][],
): string[] | undefined {
  if (kinds === undefined) return undefined;
  const out: string[] = [];
  for (const k of kinds) {
    if (k === 'person') {
      if (!out.includes('person')) out.push('person');
      if (!out.includes('identity')) out.push('identity');
    } else if (!out.includes(k)) {
      out.push(k);
    }
  }
  return out;
}
