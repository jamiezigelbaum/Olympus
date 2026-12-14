// Owner-rule target mapping and idempotent writes (Plan 12 step 2, Audit item 8).
// Maps v1 rule targets (source, folder, label, conversation, person, item) to 2.0 Store IDs
// while upholding the level-floor wall (never lowers an item below its v1 level).

import {
  isStrongIdentityKind,
  LEVEL_SECURE,
  type Folder,
  type Identity,
  type IdentityKey,
  type NormalizedConversation,
  type Store,
  type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import type { MigratedFolder, MigratedOwnerRule, MigratedSourceBatch } from '../read/index.ts';
import { normalizeScopePath } from '../read/v1-settings.ts';
import { deterministicId, mapV1SourceName, normalizeV1Identity } from './people.ts';

const lo = (s: string) => s.trim().toLowerCase();
const under = (p: string, pfx: string) => !pfx || p === pfx || p.startsWith(`${pfx}/`);

function ruleMatchesBatchSource(
  rule: MigratedOwnerRule,
  batch: Pick<MigratedSourceBatch, 'source' | 'v1_source_id'>,
): boolean {
  if (rule.source === null) return true;
  const src = lo(rule.source);
  return mapV1SourceName(src) === batch.source || src === lo(batch.v1_source_id);
}

function selectHighestTierByTarget(
  inputs: readonly UpsertOwnerRuleInput[],
): readonly UpsertOwnerRuleInput[] {
  const byTarget = new Map<string, UpsertOwnerRuleInput>();
  for (const inp of inputs) {
    const key = `${inp.target_kind}\0${inp.target_id}\0${inp.rule_kind}`;
    const prev = byTarget.get(key);
    if (!prev || (inp.tier ?? -1) >= (prev.tier ?? -1)) byTarget.set(key, inp);
  }
  return [...byTarget.values()];
}

export async function writeOwnerRuleIfNeeded(
  store: Store,
  inp: UpsertOwnerRuleInput,
): Promise<number> {
  const { rules } = await store.listOwnerRules(
    { target_kind: inp.target_kind, target_id: inp.target_id, rule_kind: inp.rule_kind },
    { limit: 1 },
  );
  const cur = rules[0];
  if (cur) {
    if (cur.tier !== null && inp.tier !== null && inp.tier !== undefined && cur.tier > inp.tier) {
      return 0;
    }
    if (
      cur.tier === (inp.tier ?? null) &&
      cur.value_json === (inp.value_json ?? '{}') &&
      cur.source_origin === inp.source_origin
    ) {
      return 0;
    }
  }
  await store.upsertOwnerRule(inp);
  return 1;
}

function mappedRule(rule: MigratedOwnerRule, targetId: string): UpsertOwnerRuleInput {
  const { target_kind, rule_kind } = rule.ruleInput;
  return {
    ...rule.ruleInput,
    id: deterministicId('rule', target_kind, targetId, rule_kind),
    target_id: targetId,
  };
}

export async function writeStaticOwnerRules(
  store: Store,
  ownerRules: readonly MigratedOwnerRule[],
): Promise<number> {
  const inputs: UpsertOwnerRuleInput[] = [];
  for (const rule of ownerRules) {
    if (rule.match.kind !== 'source') continue;
    inputs.push(mappedRule(rule, mapV1SourceName(rule.match.value)));
  }
  let writes = 0;
  for (const inp of selectHighestTierByTarget(inputs)) {
    writes += await writeOwnerRuleIfNeeded(store, inp);
  }
  return writes;
}

function folderMatchesRule(
  folder: Pick<MigratedFolder, 'external_id' | 'name' | 'path'>,
  rule: MigratedOwnerRule,
): boolean {
  const val = rule.match.value;
  if (rule.match.kind === 'pathPrefix') {
    const pfx = normalizeScopePath(val);
    const candidate = normalizeScopePath(folder.path ?? folder.external_id);
    return under(candidate, pfx);
  }
  if (rule.match.kind === 'folderKey' || rule.match.kind === 'label') {
    const target = lo(val);
    return (
      lo(folder.external_id) === target ||
      lo(folder.name) === target ||
      (folder.path !== undefined && folder.path !== null && lo(folder.path) === target)
    );
  }
  return false;
}

export async function writeFolderOwnerRules(
  store: Store,
  ownerRules: readonly MigratedOwnerRule[],
  batch: Pick<MigratedSourceBatch, 'source' | 'v1_source_id'>,
  folder: Pick<MigratedFolder, 'external_id' | 'name' | 'path'>,
  folderId: string,
  minTier?: number,
): Promise<number> {
  const inputs: UpsertOwnerRuleInput[] = [];
  for (const rule of ownerRules) {
    if (!ruleMatchesBatchSource(rule, batch)) continue;
    if (!folderMatchesRule(folder, rule)) continue;
    if (minTier !== undefined && (rule.ruleInput.tier ?? -1) < minTier) continue;
    inputs.push(mappedRule(rule, folderId));
  }
  let writes = 0;
  for (const inp of selectHighestTierByTarget(inputs)) {
    writes += await writeOwnerRuleIfNeeded(store, inp);
  }
  return writes;
}

export async function writeConversationOwnerRules(
  store: Store,
  ownerRules: readonly MigratedOwnerRule[],
  batch: Pick<MigratedSourceBatch, 'source' | 'v1_source_id'>,
  conv: Pick<NormalizedConversation, 'external_id' | 'alias_external_ids'>,
  convId: string,
  minTier?: number,
): Promise<number> {
  const keys = [conv.external_id, ...(conv.alias_external_ids ?? [])].map(lo);
  const inputs: UpsertOwnerRuleInput[] = [];
  for (const rule of ownerRules) {
    if (rule.match.kind !== 'chat') continue;
    if (!ruleMatchesBatchSource(rule, batch)) continue;
    if (minTier !== undefined && (rule.ruleInput.tier ?? -1) < minTier) continue;
    if (keys.includes(lo(rule.match.value))) inputs.push(mappedRule(rule, convId));
  }
  let writes = 0;
  for (const inp of selectHighestTierByTarget(inputs)) {
    writes += await writeOwnerRuleIfNeeded(store, inp);
  }
  return writes;
}

function identityMatchesSenderRule(
  identity: Pick<Identity, 'kind' | 'value_norm' | 'source'>,
  rule: MigratedOwnerRule,
): boolean {
  if (rule.match.kind !== 'sender') return false;
  if (rule.source !== null && mapV1SourceName(rule.source) !== identity.source) {
    if (!isStrongIdentityKind(identity.kind)) return false;
  }
  const val = lo(rule.match.value);
  if (val.startsWith('@') && val.includes('.')) {
    if (identity.kind !== 'email') return false;
    const dom = val.slice(1);
    const idDom = identity.value_norm.split('@')[1] ?? '';
    return idDom === dom || idDom.endsWith(`.${dom}`);
  }
  const key: IdentityKey | null = normalizeV1Identity(rule.match.value, rule.source ?? '');
  if (!key) return false;
  if (key.kind !== identity.kind || key.value_norm !== identity.value_norm) return false;
  return isStrongIdentityKind(key.kind) || key.source === identity.source;
}

export async function writePersonOwnerRulesForIdentity(
  store: Store,
  ownerRules: readonly MigratedOwnerRule[],
  identity: Pick<Identity, 'person_id' | 'kind' | 'value_norm' | 'source'>,
  minTier?: number,
): Promise<number> {
  const inputs: UpsertOwnerRuleInput[] = [];
  for (const rule of ownerRules) {
    if (!identityMatchesSenderRule(identity, rule)) continue;
    if (minTier !== undefined && (rule.ruleInput.tier ?? -1) < minTier) continue;
    inputs.push(mappedRule(rule, identity.person_id));
  }
  let writes = 0;
  for (const inp of selectHighestTierByTarget(inputs)) {
    writes += await writeOwnerRuleIfNeeded(store, inp);
  }
  return writes;
}

export async function writeItemOwnerRules(
  store: Store,
  ownerRules: readonly MigratedOwnerRule[],
  batch: Pick<MigratedSourceBatch, 'source' | 'v1_source_id'>,
  externalId: string,
  itemId: string,
  minExpectedLevel: number,
  isSecret: boolean,
): Promise<number> {
  if (isSecret) return 0;
  const inputs: UpsertOwnerRuleInput[] = [];
  for (const rule of ownerRules) {
    if (rule.match.kind !== 'item') continue;
    if (!ruleMatchesBatchSource(rule, batch)) continue;
    if (rule.match.value !== externalId) continue;
    if (
      rule.ruleInput.tier !== null &&
      rule.ruleInput.tier !== undefined &&
      rule.ruleInput.tier < minExpectedLevel
    ) {
      continue;
    }
    inputs.push(mappedRule(rule, itemId));
  }
  let writes = 0;
  for (const inp of selectHighestTierByTarget(inputs)) {
    writes += await writeOwnerRuleIfNeeded(store, inp);
  }
  return writes;
}

export function orderBatchFolders(folders: readonly MigratedFolder[]): readonly MigratedFolder[] {
  const indexByExt = new Map<string, number>();
  for (let i = 0; i < folders.length; i += 1) indexByExt.set(folders[i]!.external_id, i);
  const visited = new Set<number>();
  const visiting = new Set<number>();
  const ordered: MigratedFolder[] = [];
  const visit = (i: number): void => {
    if (visited.has(i) || visiting.has(i)) return;
    visiting.add(i);
    const parentExt = folders[i]!.parent_external_id;
    const parentIdx = parentExt ? indexByExt.get(parentExt) : undefined;
    if (parentIdx !== undefined) visit(parentIdx);
    visiting.delete(i);
    visited.add(i);
    ordered.push(folders[i]!);
  };
  for (let i = 0; i < folders.length; i += 1) visit(i);
  return ordered;
}

const isForeignKeyError = (err: unknown): boolean =>
  /FOREIGN KEY constraint failed|SQLITE_CONSTRAINT_FOREIGNKEY/i.test(String(err));

export async function upsertFolderWithAncestry(
  store: Store,
  ownerRules: readonly MigratedOwnerRule[],
  accountId: string,
  batch: Pick<MigratedSourceBatch, 'source' | 'v1_source_id'>,
  folder: MigratedFolder,
  folderIds: Map<string, string>,
  seenFolderIds?: Set<string>,
  accountExisted = false,
): Promise<number> {
  let writes = 0;
  const grouping = folder.grouping_kind ?? 'folder';
  const parentExt = folder.parent_external_id ?? null;
  const parentId = parentExt
    ? (folderIds.get(parentExt) ?? deterministicId('fld', accountId, grouping, parentExt))
    : undefined;
  const targetId = deterministicId('fld', accountId, grouping, folder.external_id);
  const input = {
    id: targetId,
    account_id: accountId,
    external_id: folder.external_id,
    grouping_kind: grouping,
    name: folder.name,
    ...(parentId !== undefined ? { parent_folder_id: parentId } : {}),
    ...(folder.path !== undefined ? { path: folder.path } : {}),
    ...(folder.sync_mode !== undefined ? { sync_mode: folder.sync_mode } : {}),
    ...(folder.metadata ? { metadata_json: JSON.stringify(folder.metadata) } : {}),
  };
  let row: Folder;
  try {
    row = await store.upsertFolder(input);
  } catch (err) {
    if (!parentExt || !parentId || !isForeignKeyError(err)) throw err;
    const stubExisted = accountExisted || Boolean(seenFolderIds?.has(parentId));
    const stubParent = await store.upsertFolder({
      id: parentId,
      account_id: accountId,
      external_id: parentExt,
      grouping_kind: grouping,
      name: parentExt,
    });
    seenFolderIds?.add(stubParent.id);
    folderIds.set(parentExt, stubParent.id);
    writes += 1;
    writes += await writeFolderOwnerRules(
      store,
      ownerRules,
      batch,
      { external_id: parentExt, name: parentExt },
      stubParent.id,
      stubExisted ? LEVEL_SECURE : undefined,
    );
    row = await store.upsertFolder({ ...input, parent_folder_id: stubParent.id });
  }
  const folderExisted = accountExisted || Boolean(seenFolderIds?.has(row.id));
  seenFolderIds?.add(row.id);
  folderIds.set(folder.external_id, row.id);
  writes += 1;
  writes += await writeFolderOwnerRules(
    store,
    ownerRules,
    batch,
    folder,
    row.id,
    folderExisted ? LEVEL_SECURE : undefined,
  );
  return writes;
}
