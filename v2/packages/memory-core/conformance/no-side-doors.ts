// Shared frozen-interface ("no side doors") assertion for Store, Verbs, and Queue conformance suites
// (L0 Amendment 6). Verifies that an implementation exposes strictly its frozen contract method list
// across own properties and prototype chain up to Object.prototype, and holds no database handle,
// vector index, or extra function on any property.

import { expect } from '../../../testkit.ts';
import type { Queue } from '../src/contracts/queue.ts';
import type { Store } from '../src/contracts/store.ts';
import type { Verbs } from '../src/contracts/verbs.ts';

const STORE_METHOD_MAP: Record<keyof Store, true> = {
  // Lifecycle
  close: true,
  settleJournal: true,
  placeOriginal: true,
  // Single write path
  upsertItem: true,
  recordJudgeVerdict: true,
  recordExtractResult: true,
  importSettledItem: true,
  inspectImportedItems: true,
  replaceChunks: true,
  rescreenItem: true,
  // Scoped reads
  getItem: true,
  explainItemLevel: true,
  getItems: true,
  listItems: true,
  listConversations: true,
  listFolders: true,
  countItems: true,
  getConversationWindow: true,
  getChunksForItem: true,
  searchFts: true,
  searchVectors: true,
  searchTitles: true,
  countSearchMatches: true,
  searchNames: true,
  getReplyEdges: true,
  getItemAttachments: true,
  getCoverageStats: true,
  getCoverageStatsForItems: true,
  // Accounts, conversations, folders, people
  upsertAccount: true,
  getAccount: true,
  listAccounts: true,
  updateAccountHealth: true,
  upsertConversation: true,
  findConversation: true,
  upsertFolder: true,
  applyFolderMembers: true,
  upsertPerson: true,
  upsertIdentity: true,
  findIdentity: true,
  joinPeople: true,
  getPersonWithIdentities: true,
  findPeopleByQuery: true,
  ensureOwnerPerson: true,
  addPeopleExclusion: true,
  listPeopleExclusions: true,
  // Owner rules
  applyOwnerRuleChange: true,
  checkOwnerRuleChange: true,
  upsertOwnerRule: true,
  deleteOwnerRule: true,
  undoOwnerRuleChange: true,
  listOwnerRules: true,
  // Derived queue
  getActiveIndexVersion: true,
  setActiveIndexVersion: true,
  nextPendingWork: true,
  recordWorkFailure: true,
  clearWorkFailure: true,
  listWorkFailures: true,
  // Undo ledger
  recordChange: true,
  getChange: true,
  getLatestUndoableChange: true,
  markChangeUndone: true,
  listChanges: true,
  // Spending ledger
  recordSpending: true,
  getDailySpending: true,
  listSpending: true,
};

const VERBS_METHOD_MAP: Record<keyof Verbs, true> = {
  list: true,
  read: true,
  search: true,
  answer: true,
  resolveNames: true,
};

const QUEUE_METHOD_MAP: Record<keyof Queue, true> = {
  start: true,
  stop: true,
  requestFreshness: true,
  status: true,
  withConnector: true,
  withPendingConnector: true,
};

export const STORE_CONTRACT_METHODS: readonly string[] = Object.freeze(
  Object.keys(STORE_METHOD_MAP),
);
export const VERBS_CONTRACT_METHODS: readonly string[] = Object.freeze(
  Object.keys(VERBS_METHOD_MAP),
);
export const QUEUE_CONTRACT_METHODS: readonly string[] = Object.freeze(
  Object.keys(QUEUE_METHOD_MAP),
);

const DB_CTOR_RE = /(?:^|[^a-z])(database|sqlite|statement)/i;
const VECTOR_CTOR_RE = /vector.*index/i;

function ctorNameOf(obj: object): string {
  const ctor = (obj as { constructor?: unknown }).constructor;
  return typeof ctor === 'function' && typeof ctor.name === 'string' ? ctor.name : '';
}

function hasFn(obj: object, prop: string): boolean {
  try {
    return typeof (obj as Record<string, unknown>)[prop] === 'function';
  } catch {
    return false;
  }
}

function isDatabaseHandle(obj: object): boolean {
  if (DB_CTOR_RE.test(ctorNameOf(obj))) return true;
  if (hasFn(obj, 'prepare') || hasFn(obj, 'exec') || hasFn(obj, 'pragma')) return true;
  if (hasFn(obj, 'backup') || hasFn(obj, 'serialize') || hasFn(obj, 'loadExtension')) return true;
  if (hasFn(obj, 'query') && hasFn(obj, 'run')) return true;
  if (hasFn(obj, 'transaction') && hasFn(obj, 'close')) return true;
  return false;
}

function isVectorIndexHandle(obj: object): boolean {
  if (VECTOR_CTOR_RE.test(ctorNameOf(obj))) return true;
  if (
    hasFn(obj, 'search') &&
    (hasFn(obj, 'upsert') ||
      hasFn(obj, 'deleteByItemIds') ||
      hasFn(obj, 'deleteByChunkIds') ||
      hasFn(obj, 'stats') ||
      hasFn(obj, 'clear'))
  ) {
    return true;
  }
  return false;
}

function isBuiltinDataObject(obj: object): boolean {
  return (
    obj instanceof Date ||
    obj instanceof RegExp ||
    obj instanceof ArrayBuffer ||
    ArrayBuffer.isView(obj) ||
    obj instanceof Map ||
    obj instanceof Set ||
    obj instanceof Error
  );
}

function detectForbiddenHandle(
  value: unknown,
  depth = 0,
  visited = new WeakSet<object>(),
): string | null {
  if (value === null || typeof value !== 'object') return null;
  const obj = value as object;
  if (visited.has(obj)) return null;
  visited.add(obj);

  if (isDatabaseHandle(obj)) return 'database handle';
  if (isVectorIndexHandle(obj)) return 'vector index';

  if (depth >= 2 || isBuiltinDataObject(obj)) return null;

  for (const key of Object.getOwnPropertyNames(obj)) {
    let nested: unknown;
    try {
      nested = (obj as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    const reason = detectForbiddenHandle(nested, depth + 1, visited);
    if (reason !== null) return `nested ${reason} via .${key}`;
  }
  return null;
}

export function collectSideDoorIssues(
  target: unknown,
  expectedMethods: readonly string[],
  label: string,
): readonly string[] {
  if (target === null || typeof target !== 'object') {
    return [
      `${label}: expected object under test, got ${target === null ? 'null' : typeof target}`,
    ];
  }

  const expectedSet = new Set(expectedMethods);
  const foundMethods = new Set<string>();
  const issues: string[] = [];
  const seenKeys = new Set<string | symbol>();

  let cur: object | null = target as object;
  while (cur !== null && cur !== Object.prototype) {
    const isOwn = cur === target;
    for (const key of Object.getOwnPropertyNames(cur)) {
      if (!isOwn && key === 'constructor') continue;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const desc = Object.getOwnPropertyDescriptor(cur, key);
      let value: unknown;
      try {
        value = (target as Record<string, unknown>)[key];
      } catch (err) {
        issues.push(`${label}: property "${key}" threw on read (${String(err)})`);
        continue;
      }

      if (typeof value === 'function') {
        if (expectedSet.has(key)) {
          foundMethods.add(key);
        } else {
          issues.push(`${label}: unexpected method/function "${key}" outside frozen contract`);
        }
        continue;
      }

      if (expectedSet.has(key)) {
        issues.push(`${label}: contract method "${key}" is not a function (got ${typeof value})`);
        continue;
      }

      if (desc && typeof desc.set === 'function') {
        issues.push(`${label}: unexpected setter property "${key}" outside frozen contract`);
        continue;
      }

      const handleReason = detectForbiddenHandle(value);
      if (handleReason !== null) {
        issues.push(`${label}: property "${key}" exposes ${handleReason}`);
      }
    }

    for (const sym of Object.getOwnPropertySymbols(cur)) {
      if (sym === Symbol.toStringTag) continue;
      if (seenKeys.has(sym)) continue;
      seenKeys.add(sym);
      const symLabel = String(sym);
      let value: unknown;
      try {
        value = (target as Record<symbol, unknown>)[sym];
      } catch (err) {
        issues.push(`${label}: symbol property ${symLabel} threw on read (${String(err)})`);
        continue;
      }
      if (typeof value === 'function') {
        issues.push(`${label}: unexpected symbol function ${symLabel} outside frozen contract`);
      } else {
        const handleReason = detectForbiddenHandle(value);
        if (handleReason !== null) {
          issues.push(`${label}: symbol property ${symLabel} exposes ${handleReason}`);
        }
      }
    }

    cur = Object.getPrototypeOf(cur) as object | null;
  }

  for (const expected of expectedMethods) {
    if (!foundMethods.has(expected)) {
      issues.push(`${label}: missing frozen contract method "${expected}"`);
    }
  }

  return issues;
}

export function assertNoSideDoors(
  target: unknown,
  expectedMethods: readonly string[],
  label: string,
): void {
  const issues = collectSideDoorIssues(target, expectedMethods, label);
  expect(issues).toEqual([]);
}
