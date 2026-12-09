// Wall 6: multi-location v1 settings discovery, byte-equality conflict detection,
// ignored-copy reporting, and entry-level outcome counting with strict validation.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type Level,
  type OwnerRuleTargetKind,
  type SyncMode,
  type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import { V1_LEVEL_PLACE_BY_ID, type V1LevelPlaceId } from './v1-levels.ts';
import { findV1SourceSpec } from './v1-sources.ts';
import {
  readV1FileBytes,
  resolveV1PathInRoots,
  type V1ReadContext,
  type V1ResolvedRoots,
} from './v1-sql.ts';

export type V1RuleMatchKind =
  | 'pathPrefix'
  | 'folderKey'
  | 'chat'
  | 'label'
  | 'sender'
  | 'source'
  | 'item';
export type V1RulePlace = Extract<
  V1LevelPlaceId,
  'owner_tier_rule' | 'privacy_profile_rule' | 'source_scope_rule' | 'tier_override'
>;
export interface MigratedOwnerRule {
  readonly id: string;
  readonly source: string | null;
  readonly strength: 'prior' | 'force';
  readonly place: V1RulePlace;
  readonly match: { readonly kind: V1RuleMatchKind; readonly value: string };
  readonly ruleInput: UpsertOwnerRuleInput;
}
export interface V1OwnerRulesOptions {
  readonly ownerConfigDir: string | null;
  readonly homeConfigRoots: readonly string[];
}
export interface V1EntryOutcomeCount {
  read: number;
  yielded: number;
  noLevel: number;
  notUnderstood: number;
}
export type V1IgnoredSettingsCopy =
  | {
      readonly path: string;
      readonly entries: number;
      readonly levelRaises: number;
      readonly protectiveEntriesApplied: number;
    }
  | { readonly path: string; readonly readable: false };

export interface V1FolderScopeSelection {
  readonly sourceId: string | null;
  readonly provider: string | null;
  readonly rawKey: string;
  readonly normKey: string;
  readonly syncMode: SyncMode;
  readonly fromUnchosenCopy?: boolean;
}
export interface V1IngestionExclusionRule {
  readonly sources: readonly string[];
  readonly providers: readonly string[];
  readonly pathPrefixes: readonly { readonly raw: string; readonly norm: string }[];
  readonly folderIds: readonly string[];
  readonly syncMode: SyncMode;
}
export interface V1FolderModeSettings {
  readonly fileSourceScopes: readonly V1FolderScopeSelection[];
  readonly ingestionExclusions: readonly V1IngestionExclusionRule[];
}
export interface V1LoadedSettings {
  readonly ownerRules: readonly MigratedOwnerRule[];
  readonly folderModeSettings: V1FolderModeSettings;
  readonly settingsEntryCounts: Record<string, V1EntryOutcomeCount>;
  readonly ignoredSettingsCopies: readonly V1IgnoredSettingsCopy[];
}

export type V1SettingsFileKind =
  | 'tier_rules'
  | 'privacy_profile'
  | 'mail_source_scopes'
  | 'chat_floors'
  | 'file_source_scopes'
  | 'ingestion_exclusions';

interface SettingsPlaceSpec {
  readonly kind: V1SettingsFileKind;
  readonly relPath: string;
  readonly carriesLevels: boolean;
}

/** Declarative table of every v1 settings file and whether its entries carry privacy levels. */
export const V1_SETTINGS_PLACES: readonly SettingsPlaceSpec[] = Object.freeze([
  Object.freeze({ kind: 'tier_rules', relPath: 'tier-rules.json', carriesLevels: true }),
  Object.freeze({ kind: 'privacy_profile', relPath: 'privacy.json', carriesLevels: true }),
  Object.freeze({
    kind: 'mail_source_scopes',
    relPath: 'mail-source-scopes.json',
    carriesLevels: true,
  }),
  Object.freeze({ kind: 'chat_floors', relPath: 'chat-floors.json', carriesLevels: true }),
  Object.freeze({
    kind: 'file_source_scopes',
    relPath: 'file-source-scopes.json',
    carriesLevels: false,
  }),
  Object.freeze({
    kind: 'ingestion_exclusions',
    relPath: 'sources/ingestion-exclusions.json',
    carriesLevels: false,
  }),
]);

const MATCH_TO_TARGET: Readonly<Record<V1RuleMatchKind, OwnerRuleTargetKind>> = {
  pathPrefix: 'folder',
  folderKey: 'folder',
  chat: 'conversation',
  label: 'label',
  sender: 'person',
  source: 'source',
  item: 'item',
};

const MAIL_SENDER_RE = /^(?:[^\s@"()]+)?@[a-z0-9.-]+\.[a-z]{2,}$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v));

export const normalizeScopePath = (k: string): string => k.trim().replace(/\/+$/, '').toLowerCase();

function formatPair(rawPath: string, realPath: string): string {
  return rawPath === realPath ? realPath : `${rawPath} (${realPath})`;
}

export interface RuleSpec {
  readonly id: string;
  readonly src: string | null;
  readonly str?: 'prior' | 'force';
  readonly place: V1RulePlace;
  readonly kind: V1RuleMatchKind;
  readonly val: string;
  readonly tier: Level;
  readonly extra?: Record<string, unknown>;
}

export function makeMigratedOwnerRule(s: RuleSpec): MigratedOwnerRule {
  const strength = s.str ?? 'force';
  const match = { kind: s.kind, value: s.val };
  const meta = {
    strength,
    v1_match_kind: s.kind,
    ...(s.src ? { v1_source: s.src } : {}),
    ...(s.place === 'owner_tier_rule' ? {} : { place: s.place }),
    ...s.extra,
  };
  return {
    id: s.id,
    source: s.src,
    strength,
    place: s.place,
    match,
    ruleInput: {
      id: s.id,
      target_kind: MATCH_TO_TARGET[s.kind],
      target_id: s.val,
      rule_kind: 'tier',
      tier: s.tier,
      source_origin: 'migrator',
      value_json: JSON.stringify(meta),
    },
  };
}

function parseRuleMatch(raw: unknown): MigratedOwnerRule['match'] | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.kind === 'string' &&
    typeof raw.value === 'string' &&
    raw.value.trim() &&
    Object.hasOwn(MATCH_TO_TARGET, raw.kind)
  ) {
    return { kind: raw.kind as V1RuleMatchKind, value: raw.value.trim() };
  }
  for (const kind of Object.keys(MATCH_TO_TARGET) as V1RuleMatchKind[]) {
    if (typeof raw[kind] === 'string' && raw[kind].trim()) return { kind, value: raw[kind].trim() };
  }
  return null;
}

function mapV1DispositionToSyncMode(state: unknown): SyncMode | null {
  if (state === 'metadata_only' || state === 'on_demand' || state === 'names_only')
    return 'names_only';
  if (state === 'ingest' || state === 'full') return 'full';
  if (state === 'exclude' || state === 'skip') return 'skip';
  return null;
}

function mapExclusionMode(mode: unknown): SyncMode | null {
  if (mode === 'metadata_only' || mode === 'on_demand') return 'names_only';
  if (mode === 'exclude') return 'skip';
  return null;
}

interface DiscoveredCopy {
  readonly rawPath: string;
  readonly realPath: string;
  readonly bytes: Buffer;
}

function collectCandidateDirs(
  resolved: V1ResolvedRoots,
  opts: V1OwnerRulesOptions,
): readonly string[] {
  return [
    ...(opts.ownerConfigDir ? [opts.ownerConfigDir] : []),
    join(resolved.primaryRoot, 'olympus-config'),
    resolved.primaryRoot,
    ...resolved.configRoots,
    ...opts.homeConfigRoots,
  ];
}

function discoverSettingsCopies(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  relPath: string,
  opts: V1OwnerRulesOptions,
): readonly DiscoveredCopy[] {
  const byReal = new Map<string, DiscoveredCopy>();
  for (const dir of collectCandidateDirs(resolved, opts)) {
    const rawPath = join(dir, relPath);
    resolveV1PathInRoots(rawPath, ctx.places.readRoots);
    if (!existsSync(rawPath)) continue;
    const realPath = resolveV1PathInRoots(rawPath, ctx.places.readRoots);
    if (byReal.has(realPath)) continue;
    const bytes = readV1FileBytes(rawPath, ctx);
    byReal.set(realPath, { rawPath, realPath, bytes });
  }
  return [...byReal.values()];
}

interface ParsedSettingsOutcome {
  readonly rules: MigratedOwnerRule[];
  readonly fileSourceScopes: V1FolderScopeSelection[];
  readonly ingestionExclusions: V1IngestionExclusionRule[];
  readonly counts: V1EntryOutcomeCount;
  readonly levelRaises: number;
}

function parseSettingsDocument(
  spec: SettingsPlaceSpec,
  copy: DiscoveredCopy,
  strict: boolean,
): ParsedSettingsOutcome | null {
  let doc: unknown;
  try {
    doc = JSON.parse(copy.bytes.toString('utf8'));
  } catch {
    if (!strict) return null;
    throw new Error(`v1_settings_invalid: cannot parse ${formatPair(copy.rawPath, copy.realPath)}`);
  }
  if (!isPlainObject(doc)) {
    if (!strict) return null;
    throw new Error(
      `v1_settings_invalid: root of ${formatPair(copy.rawPath, copy.realPath)} must be a JSON object`,
    );
  }

  const counts: V1EntryOutcomeCount = { read: 0, yielded: 0, noLevel: 0, notUnderstood: 0 };
  const rules: MigratedOwnerRule[] = [];
  const fileSourceScopes: V1FolderScopeSelection[] = [];
  const ingestionExclusions: V1IngestionExclusionRule[] = [];
  let levelRaises = 0;

  function failEntry(index: number): never {
    counts.notUnderstood += 1;
    throw new Error(
      `v1_settings_entry_invalid: ${formatPair(copy.rawPath, copy.realPath)} entry at index ${index} is not understood`,
    );
  }
  function failDoc(): never {
    throw new Error(
      `v1_settings_invalid: unexpected structure in ${formatPair(copy.rawPath, copy.realPath)}`,
    );
  }
  const addRule = (rs: RuleSpec): void => {
    counts.yielded += 1;
    if (rs.tier > LEVEL_PRIVATE) levelRaises += 1;
    rules.push(makeMigratedOwnerRule(rs));
  };

  try {
    if (spec.kind === 'tier_rules') {
      if (doc.rules !== undefined && !Array.isArray(doc.rules)) failDoc();
      const list = (doc.rules as unknown[] | undefined) ?? [];
      for (let i = 0; i < list.length; i += 1) {
        counts.read += 1;
        const r = list[i];
        if (!isPlainObject(r)) failEntry(i);
        const m = parseRuleMatch(r.match);
        const badStrength =
          r.strength !== undefined && r.strength !== 'prior' && r.strength !== 'force';
        if (
          typeof r.id !== 'string' ||
          !r.id.trim() ||
          typeof r.tier !== 'string' ||
          !r.tier.trim() ||
          !m ||
          badStrength
        ) {
          failEntry(i);
        }
        const tier = V1_LEVEL_PLACE_BY_ID.owner_tier_rule.mapRaw(r.tier).claim;
        addRule({
          id: r.id,
          src: typeof r.source === 'string' ? r.source : null,
          str: r.strength === 'force' ? 'force' : 'prior',
          place: 'owner_tier_rule',
          kind: m.kind,
          val: m.value,
          tier,
        });
      }
    } else if (spec.kind === 'privacy_profile') {
      if (doc.rules !== undefined && !Array.isArray(doc.rules)) failDoc();
      const list = (doc.rules as unknown[] | undefined) ?? [];
      for (let i = 0; i < list.length; i += 1) {
        counts.read += 1;
        const r = list[i];
        if (!isPlainObject(r) || typeof r.kind !== 'string') failEntry(i);
        const val =
          (typeof r.key === 'string' && r.key.trim()) ||
          (typeof r.value === 'string' && r.value.trim()) ||
          '';
        if (!val) failEntry(i);
        const src =
          typeof r.source_id === 'string'
            ? (findV1SourceSpec(r.source_id)?.v1Provider ?? r.source_id)
            : null;
        const kind: V1RuleMatchKind | null =
          r.kind === 'folder'
            ? src === 'dropbox'
              ? 'pathPrefix'
              : 'folderKey'
            : r.kind === 'chat' || r.kind === 'label' || r.kind === 'sender'
              ? r.kind
              : null;
        if (!kind) failEntry(i);
        addRule({
          id: `privacy-${src ?? 'any'}-${kind}-${i}`,
          src,
          place: 'privacy_profile_rule',
          kind,
          val,
          tier: LEVEL_SECURE,
        });
      }
    } else if (spec.kind === 'chat_floors') {
      if (doc.floors !== undefined && !Array.isArray(doc.floors)) failDoc();
      const list = (doc.floors as unknown[] | undefined) ?? [];
      for (let i = 0; i < list.length; i += 1) {
        counts.read += 1;
        const f = list[i];
        if (
          !isPlainObject(f) ||
          typeof f.chat !== 'string' ||
          !f.chat.trim() ||
          typeof f.tier !== 'string' ||
          !f.tier.trim()
        ) {
          failEntry(i);
        }
        const src = typeof f.source === 'string' ? f.source : null;
        const tier = V1_LEVEL_PLACE_BY_ID.source_scope_rule.mapRaw(f.tier).claim;
        addRule({
          id: `v1-chat-floor-${src ?? 'any'}-${i}`,
          src,
          place: 'source_scope_rule',
          kind: 'chat',
          val: f.chat.trim(),
          tier,
        });
      }
    } else if (spec.kind === 'mail_source_scopes') {
      let mailIdx = 0;
      const scopeLists: unknown[][] = [];
      const collectScope = (scopeObj: unknown) => {
        if (!isPlainObject(scopeObj)) failDoc();
        if (scopeObj.always_private_senders !== undefined) {
          if (!Array.isArray(scopeObj.always_private_senders)) failDoc();
          scopeLists.push(scopeObj.always_private_senders);
        }
      };
      if (doc.mail_scope !== undefined) collectScope(doc.mail_scope);
      if (doc.carried_owner_rules !== undefined) collectScope(doc.carried_owner_rules);
      if (doc.approvals !== undefined) {
        const vals = Array.isArray(doc.approvals)
          ? doc.approvals
          : isPlainObject(doc.approvals)
            ? Object.values(doc.approvals)
            : failDoc();
        for (const app of vals) {
          if (!isPlainObject(app)) failDoc();
          if (app.mail_scope !== undefined) collectScope(app.mail_scope);
        }
      }
      for (const senders of scopeLists) {
        for (let i = 0; i < senders.length; i += 1) {
          counts.read += 1;
          const raw = senders[i];
          const sender = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
          if (!sender || !MAIL_SENDER_RE.test(sender)) failEntry(i);
          addRule({
            id: `v1-mail-scope-sender-${mailIdx++}`,
            src: 'gmail',
            place: 'source_scope_rule',
            kind: 'sender',
            val: sender,
            tier: LEVEL_SECURE,
          });
        }
      }
    } else if (spec.kind === 'file_source_scopes') {
      const readSelection = (
        sel: unknown,
        index: number,
        sourceId: string | null,
        active: boolean,
      ) => {
        counts.read += 1;
        if (!isPlainObject(sel) || typeof sel.key !== 'string' || !sel.key.trim()) failEntry(index);
        const syncMode = mapV1DispositionToSyncMode(sel.state);
        if (!syncMode) failEntry(index);
        counts.noLevel += 1;
        if (!active) return;
        const effectiveSourceId =
          sourceId ?? (typeof sel.source_id === 'string' ? sel.source_id : null);
        const foundSpec = effectiveSourceId ? findV1SourceSpec(effectiveSourceId) : undefined;
        fileSourceScopes.push({
          sourceId: effectiveSourceId?.toLowerCase() ?? null,
          provider: foundSpec?.v1Provider.toLowerCase() ?? effectiveSourceId?.toLowerCase() ?? null,
          rawKey: sel.key.trim(),
          normKey: normalizeScopePath(sel.key),
          syncMode,
        });
      };
      if (doc.approvals !== undefined) {
        if (!Array.isArray(doc.approvals)) failDoc();
        for (let a = 0; a < doc.approvals.length; a += 1) {
          const app = doc.approvals[a];
          if (!isPlainObject(app)) failEntry(a);
          const approved = app.status === undefined || app.status === 'approved';
          const sid = typeof app.source_id === 'string' ? app.source_id : null;
          if (app.selections !== undefined) {
            if (!Array.isArray(app.selections)) failDoc();
            for (let i = 0; i < app.selections.length; i += 1) {
              readSelection(app.selections[i], i, sid, approved);
            }
          }
        }
      }
      if (doc.selections !== undefined) {
        if (!Array.isArray(doc.selections)) failDoc();
        for (let i = 0; i < doc.selections.length; i += 1) {
          readSelection(doc.selections[i], i, null, true);
        }
      }
    } else if (spec.kind === 'ingestion_exclusions') {
      if (doc.rules !== undefined && !Array.isArray(doc.rules)) failDoc();
      const list = (doc.rules as unknown[] | undefined) ?? [];
      for (let i = 0; i < list.length; i += 1) {
        counts.read += 1;
        const r = list[i];
        if (!isPlainObject(r)) failEntry(i);
        const syncMode = mapExclusionMode(r.mode);
        if (!syncMode) failEntry(i);
        const rawSources = r.sources === undefined ? [] : r.sources;
        const rawPrefixes = r.path_prefixes === undefined ? [] : r.path_prefixes;
        const rawFolders = r.folder_ids === undefined ? [] : r.folder_ids;
        if (
          !Array.isArray(rawSources) ||
          !Array.isArray(rawPrefixes) ||
          !Array.isArray(rawFolders)
        ) {
          failEntry(i);
        }
        const sources: string[] = [];
        const providers: string[] = [];
        for (const s of rawSources) {
          if (typeof s !== 'string' || !s.trim()) failEntry(i);
          const norm = s.trim().toLowerCase();
          sources.push(norm);
          const foundSpec = findV1SourceSpec(s.trim());
          providers.push(foundSpec?.v1Provider.toLowerCase() ?? norm);
        }
        const pathPrefixes: { readonly raw: string; readonly norm: string }[] = [];
        for (const p of rawPrefixes) {
          if (typeof p !== 'string' || !p.trim()) failEntry(i);
          pathPrefixes.push({ raw: p.trim(), norm: normalizeScopePath(p) });
        }
        const folderIds: string[] = [];
        for (const f of rawFolders) {
          if (typeof f !== 'string' || !f.trim()) failEntry(i);
          folderIds.push(f.trim().toLowerCase());
        }
        counts.noLevel += 1;
        ingestionExclusions.push({ sources, providers, pathPrefixes, folderIds, syncMode });
      }
    }
  } catch (err) {
    if (!strict) return null;
    throw err;
  }

  return { rules, fileSourceScopes, ingestionExclusions, counts, levelRaises };
}

/** Loads every v1 settings file across all candidate locations with Wall 6 guarantees. */
export function loadV1Settings(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  options: V1OwnerRulesOptions,
): V1LoadedSettings {
  const ownerRules: MigratedOwnerRule[] = [];
  const fileSourceScopes: V1FolderScopeSelection[] = [];
  const ingestionExclusions: V1IngestionExclusionRule[] = [];
  const settingsEntryCounts: Record<string, V1EntryOutcomeCount> = {};
  const ignoredSettingsCopies: V1IgnoredSettingsCopy[] = [];

  const chosenDir = options.ownerConfigDir ?? null;
  if (chosenDir !== null) {
    resolveV1PathInRoots(chosenDir, ctx.places.readRoots);
  }

  for (const spec of V1_SETTINGS_PLACES) {
    const copies = discoverSettingsCopies(resolved, ctx, spec.relPath, options);
    if (copies.length === 0) continue;

    let active: DiscoveredCopy | null = null;
    let ignored: DiscoveredCopy[] = [];

    if (chosenDir === null) {
      const first = copies[0]!;
      for (let i = 1; i < copies.length; i += 1) {
        const other = copies[i]!;
        if (!first.bytes.equals(other.bytes)) {
          throw new Error(
            `v1_settings_conflict: conflicting copies of ${spec.relPath} at ${formatPair(first.rawPath, first.realPath)} and ${formatPair(other.rawPath, other.realPath)}; select one via ownerConfigDir`,
          );
        }
      }
      active = first;
    } else {
      const selectedRaw = join(chosenDir, spec.relPath);
      const selectedReal = existsSync(selectedRaw)
        ? resolveV1PathInRoots(selectedRaw, ctx.places.readRoots)
        : null;
      active = selectedReal ? (copies.find((c) => c.realPath === selectedReal) ?? null) : null;
      ignored = copies.filter(
        (c) => c.realPath !== selectedReal && !(active && c.bytes.equals(active.bytes)),
      );
    }

    if (active) {
      const parsed = parseSettingsDocument(spec, active, true)!;
      settingsEntryCounts[active.realPath] = parsed.counts;
      ownerRules.push(...parsed.rules);
      fileSourceScopes.push(...parsed.fileSourceScopes);
      ingestionExclusions.push(...parsed.ingestionExclusions);
    }

    for (const copy of ignored) {
      const summary = parseSettingsDocument(spec, copy, false);
      if (!summary) {
        ignoredSettingsCopies.push({ path: copy.realPath, readable: false });
      } else {
        const protectiveRules = summary.rules.filter(
          (r) => (r.ruleInput.tier ?? LEVEL_PRIVATE) > LEVEL_PRIVATE,
        );
        const protectiveScopes = summary.fileSourceScopes.filter(
          (s) => s.syncMode === 'names_only' || s.syncMode === 'skip',
        );
        const protectiveExclusions = summary.ingestionExclusions;
        ownerRules.push(...protectiveRules);
        for (const s of protectiveScopes) {
          fileSourceScopes.push({ ...s, fromUnchosenCopy: true });
        }
        ingestionExclusions.push(...protectiveExclusions);
        const protectiveEntriesApplied =
          protectiveRules.length + protectiveScopes.length + protectiveExclusions.length;
        ignoredSettingsCopies.push({
          path: copy.realPath,
          entries: summary.counts.read,
          levelRaises: summary.levelRaises,
          protectiveEntriesApplied,
        });
      }
    }
  }

  return {
    ownerRules,
    folderModeSettings: { fileSourceScopes, ingestionExclusions },
    settingsEntryCounts,
    ignoredSettingsCopies,
  };
}
