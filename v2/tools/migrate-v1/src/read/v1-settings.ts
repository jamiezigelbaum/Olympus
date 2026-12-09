// Wall 6: closed v1 settings shapes (from v1-archive writers), single whole-copy validator,
// byte-equality conflict detection, and 3-outcome entry reader (no type tests outside checker).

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
import {
  V1_LEDGER_TIER_MAP,
  V1_LEGACY_WHATSAPP_SOURCE_ID,
  V1_LEVEL_PLACE_BY_ID,
  type V1LevelPlaceId,
} from './v1-levels.ts';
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
export interface V1SettingsEntryCount {
  read: number;
  yielded: number;
  noLevel: number;
}
export interface V1EntryOutcomeCount extends V1SettingsEntryCount {
  notUnderstood: number;
}
export interface V1IgnoredSettingsCopy {
  readonly path: string;
  readonly entries: number;
  readonly levelRaises: number;
  readonly protectiveEntriesApplied: number;
}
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
export type V1SettingsFileKind =
  | 'tier_rules'
  | 'privacy_profile'
  | 'mail_source_scopes'
  | 'chat_floors'
  | 'file_source_scopes'
  | 'ingestion_exclusions';
type SettingsPayload =
  | { kind: 'rule'; rule: MigratedOwnerRule; raisesLevel: boolean }
  | { kind: 'scope'; scope: V1FolderScopeSelection }
  | { kind: 'exclusion'; exclusion: V1IngestionExclusionRule };
export type V1SettingsEntryOutcome =
  | { outcome: 'applied' | 'applied_protective'; payload: SettingsPayload }
  | { outcome: 'not_applied'; carriesLevel: boolean };

export const V1_SETTINGS_PLACES = Object.freeze(
  (
    [
      ['tier_rules', 'tier-rules.json'],
      ['privacy_profile', 'privacy.json'],
      ['mail_source_scopes', 'mail-source-scopes.json'],
      ['chat_floors', 'chat-floors.json'],
      ['file_source_scopes', 'file-source-scopes.json'],
      ['ingestion_exclusions', 'sources/ingestion-exclusions.json'],
    ] as const
  ).map(([kind, relPath]) => Object.freeze({ kind, relPath })),
);
const MATCH_TO_TARGET: Readonly<Record<V1RuleMatchKind, OwnerRuleTargetKind>> = {
  pathPrefix: 'folder',
  folderKey: 'folder',
  chat: 'conversation',
  label: 'label',
  sender: 'person',
  source: 'source',
  item: 'item',
};
const SYNC_MODE_MAP: Readonly<Record<string, SyncMode>> = {
  metadata_only: 'names_only',
  on_demand: 'names_only',
  ingest: 'full',
  exclude: 'skip',
};
const formatPair = (raw: string, real: string): string =>
  raw === real ? real : `${raw} (${real})`;
export const normalizeScopePath = (k: string): string => k.trim().replace(/\/+$/, '').toLowerCase();

// Declarative closed shapes (from v1-archive writers) and sole shape checker.
// Optional fields in `obj({...})` end with `?` (e.g. `'source?': S`).
type StopCode =
  | 'not a document'
  | 'wrong type'
  | 'unknown field'
  | 'unknown value'
  | 'missing field'
  | 'no_member';
type Shape =
  | { readonly t: 'str'; readonly empty?: true; readonly re?: RegExp }
  | { readonly t: 'bool' }
  | { readonly t: 'int' }
  | { readonly t: 'enum'; readonly vals: readonly (string | number)[] }
  | { readonly t: 'arr'; readonly item: Shape }
  | {
      readonly t: 'obj';
      readonly f: Readonly<Record<string, Shape>>;
      readonly nonEmpty?: true;
      readonly needCrit?: true;
    }
  | {
      readonly t: 'oneOf';
      readonly keys: readonly string[];
      readonly val: Shape;
      readonly kv?: true;
    }
  | { readonly t: 'tagged'; readonly tag: string; readonly v: Readonly<Record<string, Shape>> }
  | { readonly t: 'branch'; readonly key: string; readonly then: Shape; readonly other: Shape };

const S: Shape = { t: 'str' };
const B: Shape = { t: 'bool' };
const I: Shape = { t: 'int' };
const SND: Shape = { t: 'str', re: /^(?:[^\s@"()]+)?@[a-z0-9.-]+\.[a-z]{2,}$/i };
const en = (...vals: (string | number)[]): Shape => ({ t: 'enum', vals });
const arr = (item: Shape): Shape => ({ t: 'arr', item });
const obj = (
  f: Readonly<Record<string, Shape>>,
  x?: { readonly nonEmpty?: true; readonly needCrit?: true },
): Shape => ({ t: 'obj', f, ...x });

const V1 = en(1);
const TIER = en(...Object.keys(V1_LEDGER_TIER_MAP));
const MATCH_KEYS = ['pathPrefix', 'folderKey', 'label', 'sender', 'chat', 'source'] as const;
const ID_NAME = obj({ id: S, name: S });
const APPR = {
  account_generation: S,
  'grant_generation?': S,
  revision: S,
  status: en('approved'),
  approved_at: S,
};
const tierRule = (kv?: true): Shape =>
  obj({
    id: S,
    'source?': S,
    match: { t: 'oneOf', keys: MATCH_KEYS, val: S, kv },
    tier: TIER,
    strength: en('prior', 'force'),
  });
const fileSel = obj({
  key: S,
  state: en('ingest', 'metadata_only', 'on_demand', 'exclude'),
  'ancestorKeys?': arr(S),
});
const exclMedia = obj(
  { extensions: arr(S), mime_prefixes: arr(S), 'min_bytes?': I, 'max_bytes?': I },
  { nonEmpty: true },
);
const exclRule = (optLists: boolean): Shape =>
  obj(
    {
      id: S,
      mode: en('exclude', 'metadata_only', 'on_demand'),
      [optLists ? 'sources?' : 'sources']: arr(S),
      [optLists ? 'path_prefixes?' : 'path_prefixes']: arr(S),
      [optLists ? 'folder_ids?' : 'folder_ids']: arr(ID_NAME),
      'media?': exclMedia,
      reason: S,
    },
    { needCrit: true },
  );
const privRule = (kind: string, srcs: readonly string[], req: Record<string, Shape>): Shape =>
  obj({ kind: en(kind), source_id: en(...srcs), ...req, 'display?': S });

const SETTINGS_SHAPES: Readonly<Record<V1SettingsFileKind, Shape>> = {
  // v1-archive: src/workers/classification/tier-rules.ts
  tier_rules: obj({ schemaVersion: V1, rules: arr(tierRule()) }),
  // v1-archive: src/workers/classification/privacy-profile.ts
  privacy_profile: obj({
    schemaVersion: V1,
    'description?': { t: 'str', empty: true },
    'updatedAt?': S,
    rules: arr({
      t: 'tagged',
      tag: 'kind',
      v: {
        folder: privRule('folder', ['dropbox.files', 'google_drive.docs', 'evernote.notes'], {
          key: S,
        }),
        label: privRule('label', ['gmail.email'], { key: S, value: S }),
        sender: privRule('sender', ['gmail.email'], { value: SND }),
        chat: privRule('chat', ['telegram.messages', V1_LEGACY_WHATSAPP_SOURCE_ID], { key: S }),
      },
    }),
  }),
  // LH fixture writer shape for chat-floors.json
  chat_floors: obj({ floors: arr(obj({ chat: S, tier: TIER, 'source?': S })) }),
  // v1-archive: src/core/mail-source-scope.ts
  mail_source_scopes: {
    t: 'branch',
    key: 'mail_scope',
    then: obj({ mail_scope: obj({ always_private_senders: arr(SND) }) }),
    other: obj({
      version: V1,
      approvals: arr(
        obj({
          source_id: en('gmail.email'),
          ...APPR,
          mail_scope: obj({
            window: en('6m', '1y', '2y', '5y', 'all'),
            'content_after?': S,
            skipped_categories: arr(en('primary', 'social', 'promotions', 'updates', 'forums')),
            skipped_labels: arr(ID_NAME),
            always_private_senders: arr(SND),
            skip_senders: arr(SND),
          }),
          owner_tier_rules: arr(tierRule(true)),
        }),
      ),
      'carried_owner_rules?': obj({
        source_id: en('gmail.email'),
        always_private_senders: arr(SND),
      }),
    }),
  },
  // v1-archive: src/core/source-scope-approval.ts
  file_source_scopes: obj({
    version: V1,
    approvals: arr(
      obj({
        source_id: S,
        ...APPR,
        whole_account: B,
        selections: arr(fileSel),
        'replaced_revision?': S,
        'previous_permissions?': obj({ wholeAccount: B, selections: arr(fileSel) }),
      }),
    ),
  }),
  // v1-archive: src/workers/source-dispositions.ts
  ingestion_exclusions: obj({
    schemaVersion: V1,
    rules: arr(exclRule(true)),
    'previous_read_rules?': obj({ schemaVersion: V1, rules: arr(exclRule(false)) }),
  }),
};

const joinPlace = (base: string, seg: string | number): string =>
  typeof seg === 'number'
    ? `${base === '$' ? '' : base}[${seg}]`
    : base === '$'
      ? seg
      : `${base}.${seg}`;

/** Sole code that tests the types and structure of any settings document. */
function checkShape(
  val: unknown,
  shape: Shape,
  place: string,
): { place: string; code: StopCode } | null {
  const err = (code: StopCode, p = place) => ({ place: p, code });
  const isPlain = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  if (shape.t === 'str') {
    if (typeof val !== 'string' || (!shape.empty && !val.trim())) return err('wrong type');
    return shape.re && !shape.re.test(val.trim()) ? err('unknown value') : null;
  }
  if (shape.t === 'bool') return typeof val === 'boolean' ? null : err('wrong type');
  if (shape.t === 'int')
    return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? null : err('wrong type');
  if (shape.t === 'enum') {
    if (typeof val !== typeof shape.vals[0]) return err('wrong type');
    return shape.vals.includes(val as string | number) ? null : err('unknown value');
  }
  if (shape.t === 'arr') {
    if (!Array.isArray(val)) return err('wrong type');
    for (let i = 0; i < val.length; i += 1) {
      const e = checkShape(val[i], shape.item, joinPlace(place, i));
      if (e) return e;
    }
    return null;
  }
  if (!isPlain(val)) return err(place === '$' ? 'not a document' : 'wrong type');
  if (shape.t === 'branch')
    return checkShape(val, Object.hasOwn(val, shape.key) ? shape.then : shape.other, place);
  if (shape.t === 'tagged') {
    const tp = joinPlace(place, shape.tag);
    if (!Object.hasOwn(val, shape.tag)) return err('missing field', tp);
    const tv = val[shape.tag];
    if (typeof tv !== 'string') return err('wrong type', tp);
    return Object.hasOwn(shape.v, tv)
      ? checkShape(val, shape.v[tv]!, place)
      : err('unknown value', tp);
  }
  const keys = Object.keys(val);
  if (shape.t === 'oneOf') {
    if (shape.kv && (Object.hasOwn(val, 'kind') || Object.hasOwn(val, 'value')))
      return checkShape(val, obj({ kind: en(...shape.keys), value: shape.val }), place);
    if (keys.length === 0) return err('no_member');
    if (keys.some((k) => !shape.keys.includes(k))) return err('unknown field');
    if (keys.length !== 1) return err('wrong type');
    return checkShape(val[keys[0]!], shape.val, joinPlace(place, keys[0]!));
  }
  if (shape.nonEmpty && keys.length === 0) return err('no_member');
  const allowed = new Set(Object.keys(shape.f).map((k) => (k.endsWith('?') ? k.slice(0, -1) : k)));
  if (keys.some((k) => !allowed.has(k))) return err('unknown field');
  for (const [rawK, sub] of Object.entries(shape.f)) {
    const opt = rawK.endsWith('?');
    const k = opt ? rawK.slice(0, -1) : rawK;
    if (val[k] === undefined) {
      if (!opt) return err('missing field', joinPlace(place, k));
      continue;
    }
    const e = checkShape(val[k], sub, joinPlace(place, k));
    if (e) return e;
  }
  if (
    shape.needCrit &&
    !(Array.isArray(val.path_prefixes) && val.path_prefixes.length > 0) &&
    !(Array.isArray(val.folder_ids) && val.folder_ids.length > 0) &&
    val.media === undefined
  ) {
    return err('no_member', joinPlace(place, 'media'));
  }
  return null;
}

type DiscoveredCopy = { rawPath: string; realPath: string; bytes: Buffer };
type ValidatedEntry = {
  kind: V1SettingsFileKind;
  raw: Record<string, unknown>;
  index: number;
  sourceId?: string;
};

function validateCopy(kind: V1SettingsFileKind, copy: DiscoveredCopy): unknown {
  const stop = (place: string, code: StopCode): never => {
    throw new Error(
      `v1_settings_shape_invalid: ${formatPair(copy.rawPath, copy.realPath)} (${kind}) at ${place}: ${code}`,
    );
  };
  let doc: unknown;
  try {
    doc = JSON.parse(copy.bytes.toString('utf8'));
  } catch {
    stop('$', 'not a document');
  }
  const fail = checkShape(doc, SETTINGS_SHAPES[kind], '$');
  if (fail) stop(fail.place, fail.code);
  return doc;
}

function extractValidatedEntries(kind: V1SettingsFileKind, doc: unknown): ValidatedEntry[] {
  const d = doc as Record<string, unknown>;
  if (kind === 'chat_floors')
    return (d.floors as Record<string, unknown>[]).map((raw, index) => ({ kind, raw, index }));
  if (kind === 'file_source_scopes')
    return (d.approvals as { source_id: string; selections: Record<string, unknown>[] }[]).flatMap(
      (a) => a.selections.map((raw, index) => ({ kind, raw, index, sourceId: a.source_id })),
    );
  if (kind === 'mail_source_scopes') {
    const m = d as {
      mail_scope?: { always_private_senders: string[] };
      carried_owner_rules?: { always_private_senders: string[] };
      approvals?: { mail_scope: { always_private_senders: string[] } }[];
    };
    return [
      ...(m.mail_scope?.always_private_senders ?? []),
      ...(m.carried_owner_rules?.always_private_senders ?? []),
      ...(m.approvals ?? []).flatMap((a) => a.mail_scope.always_private_senders),
    ].map((sender, index) => ({ kind, raw: { sender }, index }));
  }
  return (d.rules as Record<string, unknown>[]).map((raw, index) => ({ kind, raw, index }));
}

export function makeMigratedOwnerRule(s: {
  id: string;
  src: string | null;
  str?: 'prior' | 'force';
  place: V1RulePlace;
  kind: V1RuleMatchKind;
  val: string;
  tier: Level;
  extra?: Record<string, unknown>;
}): MigratedOwnerRule {
  const strength = s.str ?? 'force';
  return {
    id: s.id,
    source: s.src,
    strength,
    place: s.place,
    match: { kind: s.kind, value: s.val },
    ruleInput: {
      id: s.id,
      target_kind: MATCH_TO_TARGET[s.kind],
      target_id: s.val,
      rule_kind: 'tier',
      tier: s.tier,
      source_origin: 'migrator',
      value_json: JSON.stringify({
        strength,
        v1_match_kind: s.kind,
        ...(s.src ? { v1_source: s.src } : {}),
        ...(s.place === 'owner_tier_rule' ? {} : { place: s.place }),
        ...s.extra,
      }),
    },
  };
}

function applyPayload(
  chosen: boolean,
  protective: boolean,
  payload: SettingsPayload,
  carriesLevel = false,
): V1SettingsEntryOutcome {
  if (chosen) return { outcome: 'applied', payload };
  return protective
    ? { outcome: 'applied_protective', payload }
    : { outcome: 'not_applied', carriesLevel };
}

/** Sole entry reader for validated settings entries (closed 3-outcome union, zero type checks). */
export function readV1SettingsEntry(
  entry: ValidatedEntry,
  chosen: boolean,
): V1SettingsEntryOutcome {
  const r = entry.raw;
  if (entry.kind === 'file_source_scopes') {
    const key = (r.key as string).trim();
    const syncMode = SYNC_MODE_MAP[r.state as string]!;
    const sid = entry.sourceId!.toLowerCase();
    const scope: V1FolderScopeSelection = {
      sourceId: sid,
      provider: findV1SourceSpec(entry.sourceId!)?.v1Provider.toLowerCase() ?? sid,
      rawKey: key,
      normKey: normalizeScopePath(key),
      syncMode,
      ...(chosen ? {} : { fromUnchosenCopy: true }),
    };
    return applyPayload(chosen, syncMode === 'names_only' || syncMode === 'skip', {
      kind: 'scope',
      scope,
    });
  }
  if (entry.kind === 'ingestion_exclusions') {
    const srcs = (r.sources as string[] | undefined) ?? [];
    return applyPayload(chosen, true, {
      kind: 'exclusion',
      exclusion: {
        sources: srcs.map((s) => s.toLowerCase()),
        providers: srcs.map(
          (s) => findV1SourceSpec(s)?.v1Provider.toLowerCase() ?? s.toLowerCase(),
        ),
        pathPrefixes: ((r.path_prefixes as string[] | undefined) ?? []).map((p) => ({
          raw: p,
          norm: normalizeScopePath(p),
        })),
        folderIds: ((r.folder_ids as { id: string }[] | undefined) ?? []).map((f) =>
          f.id.toLowerCase(),
        ),
        syncMode: SYNC_MODE_MAP[r.mode as string]!,
      },
    });
  }
  let spec: Parameters<typeof makeMigratedOwnerRule>[0];
  if (entry.kind === 'tier_rules') {
    const [mk, mv] = Object.entries(r.match as Record<string, string>)[0]!;
    spec = {
      id: r.id as string,
      src: (r.source as string | undefined) ?? null,
      str: r.strength as 'prior' | 'force',
      place: 'owner_tier_rule',
      kind: mk as V1RuleMatchKind,
      val: mv.trim(),
      tier: V1_LEVEL_PLACE_BY_ID.owner_tier_rule.mapRaw(r.tier as string).claim,
    };
  } else if (entry.kind === 'privacy_profile') {
    const src = findV1SourceSpec(r.source_id as string)?.v1Provider ?? (r.source_id as string);
    const k = r.kind as 'folder' | 'label' | 'sender' | 'chat';
    const mk: V1RuleMatchKind =
      k === 'folder' ? (src === 'dropbox' ? 'pathPrefix' : 'folderKey') : k;
    spec = {
      id: `privacy-${src}-${mk}-${entry.index}`,
      src,
      place: 'privacy_profile_rule',
      kind: mk,
      val: ((r.key as string | undefined) ?? (r.value as string)).trim(),
      tier: LEVEL_SECURE,
    };
  } else {
    const isMail = entry.kind === 'mail_source_scopes';
    const src = isMail ? 'gmail' : ((r.source as string | undefined) ?? null);
    spec = {
      id: isMail
        ? `v1-mail-scope-sender-${entry.index}`
        : `v1-chat-floor-${src ?? 'any'}-${entry.index}`,
      src,
      place: 'source_scope_rule',
      kind: isMail ? 'sender' : 'chat',
      val: isMail ? (r.sender as string).trim().toLowerCase() : (r.chat as string).trim(),
      tier: isMail
        ? LEVEL_SECURE
        : V1_LEVEL_PLACE_BY_ID.source_scope_rule.mapRaw(r.tier as string).claim,
    };
  }
  const rule = makeMigratedOwnerRule(spec);
  const raisesLevel = (rule.ruleInput.tier ?? LEVEL_PRIVATE) > LEVEL_PRIVATE;
  return applyPayload(chosen, raisesLevel, { kind: 'rule', rule, raisesLevel }, true);
}

function discoverSettingsCopies(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  relPath: string,
  opts: V1OwnerRulesOptions,
): readonly DiscoveredCopy[] {
  const dirs = [
    ...(opts.ownerConfigDir ? [opts.ownerConfigDir] : []),
    join(resolved.primaryRoot, 'olympus-config'),
    resolved.primaryRoot,
    ...resolved.configRoots,
    ...opts.homeConfigRoots,
  ];
  const byReal = new Map<string, DiscoveredCopy>();
  for (const dir of dirs) {
    const rawPath = join(dir, relPath);
    resolveV1PathInRoots(rawPath, ctx.places.readRoots);
    if (!existsSync(rawPath)) continue;
    const realPath = resolveV1PathInRoots(rawPath, ctx.places.readRoots);
    if (!byReal.has(realPath))
      byReal.set(realPath, { rawPath, realPath, bytes: readV1FileBytes(rawPath, ctx) });
  }
  return [...byReal.values()];
}

/** Validates every copy whole across all settings files before reading any entry (Wall 6). */
export function loadV1Settings(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  options: V1OwnerRulesOptions,
) {
  const chosenDir = options.ownerConfigDir ?? null;
  if (chosenDir !== null) resolveV1PathInRoots(chosenDir, ctx.places.readRoots);
  const discovered = V1_SETTINGS_PLACES.map(({ kind, relPath }) => {
    const copies = discoverSettingsCopies(resolved, ctx, relPath, options);
    const docs = new Map(copies.map((c) => [c.realPath, validateCopy(kind, c)]));
    return { kind, relPath, copies, docs };
  });

  const ownerRules: MigratedOwnerRule[] = [];
  const fileSourceScopes: V1FolderScopeSelection[] = [];
  const ingestionExclusions: V1IngestionExclusionRule[] = [];
  const settingsEntryCounts: Record<string, V1SettingsEntryCount> = {};
  const ignoredSettingsCopies: V1IgnoredSettingsCopy[] = [];

  const applyCopy = (
    kind: V1SettingsFileKind,
    copy: DiscoveredCopy,
    doc: unknown,
    chosen: boolean,
  ) => {
    const counts: V1SettingsEntryCount = { read: 0, yielded: 0, noLevel: 0 };
    let levelRaises = 0;
    let protectiveEntriesApplied = 0;
    for (const entry of extractValidatedEntries(kind, doc)) {
      counts.read += 1;
      const res = readV1SettingsEntry(entry, chosen);
      if (res.outcome === 'not_applied') {
        if (!res.carriesLevel) counts.noLevel += 1;
        continue;
      }
      if (res.outcome === 'applied_protective') protectiveEntriesApplied += 1;
      if (res.payload.kind === 'rule') {
        counts.yielded += 1;
        if (res.payload.raisesLevel) levelRaises += 1;
        ownerRules.push(res.payload.rule);
      } else {
        counts.noLevel += 1;
        if (res.payload.kind === 'scope') fileSourceScopes.push(res.payload.scope);
        else ingestionExclusions.push(res.payload.exclusion);
      }
    }
    settingsEntryCounts[copy.realPath] = counts;
    if (!chosen)
      ignoredSettingsCopies.push({
        path: copy.realPath,
        entries: counts.read,
        levelRaises,
        protectiveEntriesApplied,
      });
  };

  for (const { kind, relPath, copies, docs } of discovered) {
    if (copies.length === 0) continue;
    let active: DiscoveredCopy | null = null;
    let ignored: DiscoveredCopy[] = [];
    if (chosenDir === null) {
      const [first, ...rest] = copies;
      const conflict = rest.find((other) => !first!.bytes.equals(other.bytes));
      if (conflict)
        throw new Error(
          `v1_settings_conflict: conflicting copies of ${relPath} at ${formatPair(first!.rawPath, first!.realPath)} and ${formatPair(conflict.rawPath, conflict.realPath)}; select one via ownerConfigDir`,
        );
      active = first!;
    } else {
      const selRaw = join(chosenDir, relPath);
      const selReal = existsSync(selRaw)
        ? resolveV1PathInRoots(selRaw, ctx.places.readRoots)
        : null;
      active = selReal ? (copies.find((c) => c.realPath === selReal) ?? null) : null;
      ignored = copies.filter(
        (c) => c.realPath !== selReal && !(active && c.bytes.equals(active.bytes)),
      );
    }
    if (active) applyCopy(kind, active, docs.get(active.realPath), true);
    for (const copy of ignored) applyCopy(kind, copy, docs.get(copy.realPath), false);
  }

  return {
    ownerRules,
    folderModeSettings: { fileSourceScopes, ingestionExclusions },
    settingsEntryCounts,
    ignoredSettingsCopies,
  };
}
