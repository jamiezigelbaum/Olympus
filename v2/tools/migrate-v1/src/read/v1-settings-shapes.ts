// Wall 6: closed v1 settings shapes with field roles (identity, selector, effect, note),
// sole whole-copy validator, shape-load table verification, and generic entry extractor.

import { V1_LEDGER_TIER_MAP, V1_LEGACY_WHATSAPP_SOURCE_ID } from './v1-levels.ts';

export type V1FieldRole = 'identity' | 'selector' | 'effect' | 'note';
export type V1SelectorGroup = 'all' | 'any';
export type V1SettingsFileKind =
  | 'tier_rules'
  | 'privacy_profile'
  | 'mail_source_scopes'
  | 'chat_floors'
  | 'file_source_scopes'
  | 'ingestion_exclusions'
  | 'whatsapp_capture_grant';
export type StopCode =
  | 'not a document'
  | 'wrong type'
  | 'unknown field'
  | 'unknown value'
  | 'missing field'
  | 'no_member';
export type SelAtom = {
  readonly kind: string;
  readonly value: unknown;
  readonly group: V1SelectorGroup;
};
export type EffAtom = { readonly kind: string; readonly value: unknown };
export type ExtractedEntry = {
  readonly fileKind: V1SettingsFileKind;
  readonly index: number;
  readonly identity: string | null;
  readonly selectors: readonly SelAtom[];
  readonly effects: readonly EffAtom[];
  readonly implicit?: true;
};
export type V1SettingsNoteField = {
  readonly fileKind: V1SettingsFileKind;
  readonly place: string;
  readonly note: string;
};

type FieldSpec = {
  shape: Shape;
  role: V1FieldRole;
  sk?: string;
  grp?: V1SelectorGroup;
  inherit?: true;
  ek?: string;
  emitWhen?: unknown;
  negSib?: true;
  emit?: readonly [string, string, unknown, boolean];
  note?: string;
};
type ObjShape = {
  t: 'obj';
  f: Readonly<Record<string, FieldSpec>>;
  nonEmpty?: true;
  reqAny?: readonly [readonly string[], string];
  entry?: true;
  fixSel?: readonly SelAtom[];
  fixEff?: readonly EffAtom[];
  imp?: readonly { selectors: readonly SelAtom[]; effects: readonly EffAtom[] }[];
};
export type Shape =
  | { t: 'str'; empty?: true; re?: RegExp }
  | { t: 'bool' }
  | { t: 'int' }
  | { t: 'enum'; vals: readonly (string | number | boolean)[] }
  | { t: 'arr'; item: Shape }
  | ObjShape
  | { t: 'oneOf'; keys: readonly string[]; val: Shape; kv?: readonly [string, string] }
  | { t: 'tagged'; tag: string; v: Readonly<Record<string, Shape>> }
  | { t: 'branch'; key: string; then: Shape; other: Shape };

const [S, B, I]: [Shape, Shape, Shape] = [{ t: 'str' }, { t: 'bool' }, { t: 'int' }];
const SND: Shape = { t: 'str', re: /^(?:[^\s@"()]+)?@[a-z0-9.-]+\.[a-z]{2,}$/i };
const en = (...vals: (string | number | boolean)[]): Shape => ({ t: 'enum', vals });
const arr = (item: Shape): Shape => ({ t: 'arr', item });
const obj = (f: Readonly<Record<string, FieldSpec>>, x?: Omit<ObjShape, 't' | 'f'>): ObjShape => ({
  t: 'obj',
  f,
  ...x,
});
const idF = (shape: Shape): FieldSpec => ({ shape, role: 'identity' });
const boxF = (shape: Shape): FieldSpec => ({ shape, role: 'effect' });
const nt = (shape: Shape, note: string): FieldSpec => ({ shape, role: 'note', note });
const selA = (kind: string, value: unknown, group: V1SelectorGroup = 'all'): SelAtom => ({
  kind,
  value,
  group,
});
const effA = (kind: string, value: unknown): EffAtom => ({ kind, value });
const selF = (sk: string, shape: Shape, grp: V1SelectorGroup = 'all', inherit?: true): FieldSpec =>
  inherit ? { shape, role: 'selector', sk, grp, inherit } : { shape, role: 'selector', sk, grp };
const effF = (ek: string, shape: Shape, emitWhen?: unknown, negSib?: true): FieldSpec => ({
  shape,
  role: 'effect',
  ek,
  ...(emitWhen !== undefined ? { emitWhen } : {}),
  ...(negSib ? { negSib } : {}),
});
const emitF = (shape: Shape, sk: string, ek: string, ev: unknown, many = false): FieldSpec => ({
  shape: many ? arr(shape) : shape,
  role: 'effect',
  emit: [sk, ek, ev, many],
});
const fName = (rk: string) => (rk.endsWith('?') ? rk.slice(0, -1) : rk);

function asNotes(sh: Shape, note: string, req?: readonly string[]): Shape {
  if (sh.t === 'arr') return arr(asNotes(sh.item, note, req));
  if (sh.t !== 'obj') return sh;
  const f: Record<string, FieldSpec> = {};
  for (const [rk, sp] of Object.entries(sh.f)) {
    f[req?.includes(fName(rk)) ? fName(rk) : rk] = nt(asNotes(sp.shape, note, req), note);
  }
  const extra: Omit<ObjShape, 't' | 'f'> = {
    ...(sh.nonEmpty ? { nonEmpty: true } : {}),
    ...(sh.reqAny ? { reqAny: sh.reqAny } : {}),
  };
  return obj(f, extra);
}

const V1 = en(1);
const GM = en('gmail.email');
const TIER = en(...Object.keys(V1_LEDGER_TIER_MAP));
const MATCH_KEYS = ['pathPrefix', 'folderKey', 'label', 'sender', 'chat', 'source'] as const;
const FSRC = ['dropbox.files', 'google_drive.docs', 'evernote.notes'] as const;
const CSRC = ['telegram.messages', V1_LEGACY_WHATSAPP_SOURCE_ID] as const;
const CATS = en('primary', 'social', 'promotions', 'updates', 'forums');
const WIN = en('6m', '1y', '2y', '5y', 'all');
const FST = en('ingest', 'metadata_only', 'on_demand', 'exclude');
const EMODE = en('exclude', 'metadata_only', 'on_demand');
const A_PRIV = emitF(SND, 'sender', 'mail_always_private_level', true, true);
const S_GM = selF('source_id', GM, 'all', true);
const APPR_META: Readonly<Record<string, FieldSpec>> = {
  account_generation: nt(S, 'v1 account reconnect generation token.'),
  'grant_generation?': nt(S, 'v1 OAuth grant generation token.'),
  revision: idF(S),
  status: nt(en('approved'), 'Closed approval status ("approved").'),
  approved_at: nt(S, 'ISO timestamp of scope approval.'),
};
const tierRule = (kv?: true): Shape => {
  const mShape: Shape = {
    t: 'oneOf',
    keys: MATCH_KEYS,
    val: S,
    ...(kv ? { kv: ['kind', 'value'] } : {}),
  };
  return obj(
    {
      id: idF(S),
      'source?': selF('provider', S),
      match: { shape: mShape, role: 'selector', grp: 'all' },
      tier: effF('owner_tier_level', TIER),
      strength: effF('rule_strength', en('prior', 'force')),
    },
    { entry: true },
  );
};
const fileSel = obj(
  {
    key: selF('file_scope_key', S),
    state: effF('file_scope_state', FST),
    'ancestorKeys?': nt(arr(S), 'UI parent folder breadcrumbs; unused by matcher.'),
  },
  { entry: true },
);
const folderRef = obj({
  id: selF('folderKey', S),
  name: nt(S, 'Folder display name; matched by id.'),
});
const mediaObj = obj(
  {
    extensions: selF('media_extensions', arr(S)),
    mime_prefixes: selF('media_mime_prefixes', arr(S)),
    'min_bytes?': selF('media_min_bytes', I),
    'max_bytes?': selF('media_max_bytes', I),
  },
  { nonEmpty: true },
);
const exclRule = obj(
  {
    id: idF(S),
    mode: effF('exclusion_mode', EMODE),
    'sources?': selF('exclusion_sources', arr(S), 'all'),
    'path_prefixes?': selF('exclusion_path_prefixes', arr(S), 'any'),
    'folder_ids?': selF('exclusion_folder_ids', arr(folderRef), 'any'),
    'media?': selF('media', mediaObj, 'any'),
    reason: nt(S, 'Human-readable rationale for the exclusion.'),
  },
  { entry: true, reqAny: [['path_prefixes', 'folder_ids', 'media'], 'media'] },
);
const privRule = (kind: string, srcs: readonly string[], x: Readonly<Record<string, FieldSpec>>) =>
  obj(
    {
      kind: idF(en(kind)),
      source_id: selF('source_id', en(...srcs)),
      ...x,
      'display?': nt(S, 'UI display label for a privacy rule.'),
    },
    { entry: true, fixEff: [effA('privacy_secure_level', true)] },
  );
const skipLbl = obj(
  { id: selF('label', S), name: nt(S, 'Gmail label display name; matched by id.') },
  { entry: true, fixEff: [effA('access_mode', 'skip')] },
);
const mailScopeShape = obj(
  {
    window: nt(WIN, 'UI lookback preset; content_after is evaluated.'),
    'content_after?': emitF(S, 'received_before', 'access_mode', 'names_only'),
    skipped_categories: emitF(CATS, 'mail_category', 'access_mode', 'skip', true),
    skipped_labels: boxF(arr(skipLbl)),
    always_private_senders: A_PRIV,
    skip_senders: emitF(SND, 'sender', 'access_mode', 'skip', true),
  },
  {
    imp: [
      {
        selectors: [selA('mail_system_denied', ['SPAM', 'TRASH'])],
        effects: [effA('access_mode', 'skip')],
      },
    ],
  },
);
const prevPerms = obj({
  wholeAccount: nt(B, 'Historical whole_account snapshot.'),
  selections: nt(
    arr(asNotes(fileSel, 'Historical previous_permissions field.')),
    'Historical selections snapshot.',
  ),
});
const prevExcl = obj({
  schemaVersion: nt(V1, 'Historical schemaVersion snapshot.'),
  rules: nt(
    arr(
      asNotes(exclRule, 'Historical previous_read_rules field.', [
        'sources',
        'path_prefixes',
        'folder_ids',
      ]),
    ),
    'Historical exclusion rules snapshot.',
  ),
});

const privRuleV: Readonly<Record<string, Shape>> = {
  folder: privRule('folder', FSRC, { key: selF('privacy_folder', S) }),
  label: privRule('label', ['gmail.email'], {
    key: selF('label', S),
    value: nt(S, 'Gmail label display name; matched by key.'),
  }),
  sender: privRule('sender', ['gmail.email'], { value: selF('sender', SND) }),
  chat: privRule('chat', CSRC, { key: selF('chat', S) }),
};
const chatFloor = obj(
  { chat: selF('chat', S), tier: effF('source_scope_level', TIER), 'source?': selF('provider', S) },
  { entry: true },
);
const mailAppr = obj({
  source_id: S_GM,
  ...APPR_META,
  mail_scope: boxF(mailScopeShape),
  owner_tier_rules: boxF(arr(tierRule(true))),
});
const fileAppr = obj({
  source_id: selF('source_id', S, 'all', true),
  ...APPR_META,
  whole_account: effF('file_scope_whole_account', B, false, true),
  selections: boxF(arr(fileSel)),
  'replaced_revision?': nt(S, 'Superseded approval revision id.'),
  'previous_permissions?': nt(prevPerms, 'Historical snapshot of prior file scope permissions.'),
});

const WA_SCOPE_ENTRY =
  '(?:kind:(?:dm|group|community)|(?!kind)[A-Za-z0-9._:-]{1,192}@[A-Za-z0-9.-]{1,63})';
const WA_SCOPE: Shape = {
  t: 'str',
  re: new RegExp(`^(?:\\*|${WA_SCOPE_ENTRY}(?:\\s*,\\s*${WA_SCOPE_ENTRY})*)$`),
};
const waSecretEnvItem = obj({
  env: nt(S, 'Secret environment variable name; never resolved.'),
  secretKey: nt(S, 'Secret key name; never resolved.'),
});
const waEnv = obj(
  {
    OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS: effF('whatsapp_capture_scope', WA_SCOPE),
    'OLYMPUS_WHATSAPP_STATE_DIR?': nt(S, 'Legacy WhatsApp bridge state directory env var.'),
    'OLYMPUS_WHATSAPP_QR_STDOUT?': nt(S, 'WhatsApp pairing QR stdout flag.'),
    'OLYMPUS_WHATSAPP_PAIR_TTY_QR?': nt(S, 'WhatsApp pairing TTY QR flag.'),
  },
  { entry: true },
);
const waProducer = obj({
  source: nt(en('whatsapp'), 'Producer source; matches top-level grant source.'),
  env: boxF(waEnv),
  secretEnvironment: nt(arr(waSecretEnvItem), 'Secret env key names only; never read or resolved.'),
});

export const SETTINGS_SHAPES: Readonly<Record<V1SettingsFileKind, Shape>> = {
  tier_rules: obj({
    schemaVersion: nt(V1, 'Format version of tier-rules.json.'),
    rules: boxF(arr(tierRule())),
  }),
  privacy_profile: obj({
    schemaVersion: nt(V1, 'Format version of privacy.json.'),
    'description?': nt({ t: 'str', empty: true }, 'Prose description of the privacy profile.'),
    'updatedAt?': nt(S, 'ISO timestamp when privacy.json was updated.'),
    rules: boxF(arr({ t: 'tagged', tag: 'kind', v: privRuleV })),
  }),
  chat_floors: obj({ floors: boxF(arr(chatFloor)) }),
  mail_source_scopes: {
    t: 'branch',
    key: 'mail_scope',
    then: obj({
      mail_scope: boxF(
        obj({ always_private_senders: A_PRIV }, { fixSel: [selA('source_id', 'gmail.email')] }),
      ),
    }),
    other: obj({
      version: nt(V1, 'Format version of mail-source-scopes.json.'),
      approvals: boxF(arr(mailAppr)),
      'carried_owner_rules?': boxF(obj({ source_id: S_GM, always_private_senders: A_PRIV })),
    }),
  },
  file_source_scopes: obj({
    version: nt(V1, 'Format version of file-source-scopes.json.'),
    approvals: boxF(arr(fileAppr)),
  }),
  ingestion_exclusions: obj({
    schemaVersion: nt(V1, 'Format version of sources/ingestion-exclusions.json.'),
    rules: boxF(arr(exclRule)),
    'previous_read_rules?': nt(prevExcl, 'Historical snapshot of prior exclusion rules.'),
  }),
  whatsapp_capture_grant: obj({
    version: nt(V1, 'Format version of messaging-capture.whatsapp.json.'),
    source: selF('provider', en('whatsapp'), 'all', true),
    handle: idF(S),
    'sessionPath?': nt(S, 'Legacy WhatsApp session path.'),
    'accountProof?': nt(S, 'Verified messaging account reference.'),
    'pairingPending?': nt(en(true), 'Pending re-pairing flag.'),
    producer: boxF(waProducer),
    grantedAt: nt(S, 'ISO timestamp when capture grant was written.'),
  }),
};

const ROLES = new Set<V1FieldRole>(['identity', 'selector', 'effect', 'note']);

/** Verifies every field role and ensures every selector/effect kind has a table row at shape load. */
export function verifySettingsShapes(
  sels: Readonly<Record<string, unknown>>,
  effs: Readonly<Record<string, unknown>>,
  shapes: Readonly<Record<string, Shape>> = SETTINGS_SHAPES,
): readonly V1SettingsNoteField[] {
  const notes: V1SettingsNoteField[] = [];
  const chk = (tbl: Readonly<Record<string, unknown>>, k: string, lbl: string, at: string) => {
    if (!Object.hasOwn(tbl, k)) throw new Error(`v1_settings_unknown_${lbl}_kind: ${k} at ${at}`);
  };
  const walk = (fk: V1SettingsFileKind, sh: Shape, pl: string): void => {
    if (sh.t === 'arr') return walk(fk, sh.item, `${pl}[]`);
    if (sh.t === 'branch') return (walk(fk, sh.then, pl), walk(fk, sh.other, pl));
    if (sh.t === 'tagged') {
      for (const [k, v] of Object.entries(sh.v)) walk(fk, v, `${pl}[${k}]`);
      return;
    }
    if (sh.t === 'oneOf') return void sh.keys.forEach((k) => chk(sels, k, 'selector', pl));
    if (sh.t !== 'obj') return;
    for (const s of sh.fixSel ?? []) chk(sels, s.kind, 'selector', pl);
    for (const e of sh.fixEff ?? []) chk(effs, e.kind, 'effect', pl);
    for (const imp of sh.imp ?? []) {
      for (const s of imp.selectors) chk(sels, s.kind, 'selector', pl);
      for (const e of imp.effects) chk(effs, e.kind, 'effect', pl);
    }
    for (const [rk, sp] of Object.entries(sh.f)) {
      const p = pl ? `${pl}.${fName(rk)}` : fName(rk);
      const at = `${fk}:${p}`;
      if (!ROLES.has(sp.role)) throw new Error(`v1_settings_missing_role: ${at}`);
      if (sp.role === 'selector' && sp.shape.t !== 'oneOf') chk(sels, sp.sk ?? '', 'selector', at);
      if (sp.role === 'effect') {
        if (sp.ek) chk(effs, sp.ek, 'effect', at);
        if (sp.emit) chk(sels, sp.emit[0], 'selector', at), chk(effs, sp.emit[1], 'effect', at);
      }
      if (sp.role === 'note') {
        if (!sp.note?.trim()) throw new Error(`v1_settings_missing_note_description: ${at}`);
        notes.push({ fileKind: fk, place: p, note: sp.note });
      }
      walk(fk, sp.shape, p);
    }
  };
  for (const [kind, sh] of Object.entries(shapes)) walk(kind as V1SettingsFileKind, sh, '');
  return Object.freeze(notes);
}

const joinPlace = (b: string, seg: string | number) =>
  typeof seg === 'number' ? `${b === '$' ? '' : b}[${seg}]` : b === '$' ? seg : `${b}.${seg}`;

/** Sole code that tests the types and structure of any settings document. */
export function checkShape(
  val: unknown,
  sh: Shape,
  pl: string,
): { place: string; code: StopCode } | null {
  const err = (code: StopCode, place = pl) => ({ place, code });
  if (sh.t === 'str') {
    if (typeof val !== 'string' || (!sh.empty && !val.trim())) return err('wrong type');
    return sh.re && !sh.re.test(val.trim()) ? err('unknown value') : null;
  }
  if (sh.t === 'bool') return typeof val === 'boolean' ? null : err('wrong type');
  if (sh.t === 'int')
    return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? null : err('wrong type');
  if (sh.t === 'enum') {
    if (typeof val !== typeof sh.vals[0]) return err('wrong type');
    return sh.vals.includes(val as string | number | boolean) ? null : err('unknown value');
  }
  if (sh.t === 'arr') {
    if (!Array.isArray(val)) return err('wrong type');
    for (let i = 0; i < val.length; i += 1) {
      const e = checkShape(val[i], sh.item, joinPlace(pl, i));
      if (e) return e;
    }
    return null;
  }
  if (val === null || typeof val !== 'object' || Array.isArray(val))
    return err(pl === '$' ? 'not a document' : 'wrong type');
  const rec = val as Record<string, unknown>;
  if (sh.t === 'branch')
    return checkShape(rec, Object.hasOwn(rec, sh.key) ? sh.then : sh.other, pl);
  if (sh.t === 'tagged') {
    const tp = joinPlace(pl, sh.tag);
    if (!Object.hasOwn(rec, sh.tag)) return err('missing field', tp);
    const tv = rec[sh.tag];
    if (typeof tv !== 'string') return err('wrong type', tp);
    return Object.hasOwn(sh.v, tv) ? checkShape(rec, sh.v[tv]!, pl) : err('unknown value', tp);
  }
  const keys = Object.keys(rec);
  if (sh.t === 'oneOf') {
    if (sh.kv && (Object.hasOwn(rec, sh.kv[0]) || Object.hasOwn(rec, sh.kv[1]))) {
      const kvShape = obj({ [sh.kv[0]]: idF(en(...sh.keys)), [sh.kv[1]]: idF(sh.val) });
      return checkShape(rec, kvShape, pl);
    }
    if (!keys.length) return err('no_member');
    if (keys.some((k) => !sh.keys.includes(k))) return err('unknown field');
    return keys.length !== 1
      ? err('wrong type')
      : checkShape(rec[keys[0]!], sh.val, joinPlace(pl, keys[0]!));
  }
  if (sh.nonEmpty && !keys.length) return err('no_member');
  const allowed = new Set(Object.keys(sh.f).map(fName));
  if (keys.some((k) => !allowed.has(k))) return err('unknown field');
  for (const [rk, sp] of Object.entries(sh.f)) {
    const k = fName(rk);
    if (rec[k] === undefined) {
      if (!rk.endsWith('?')) return err('missing field', joinPlace(pl, k));
      continue;
    }
    const e = checkShape(rec[k], sp.shape, joinPlace(pl, k));
    if (e) return e;
  }
  const hasAny = (ks: readonly string[]) =>
    ks.some(
      (k) => rec[k] !== undefined && (!Array.isArray(rec[k]) || (rec[k] as unknown[]).length > 0),
    );
  if (sh.reqAny && !hasAny(sh.reqAny[0])) return err('no_member', joinPlace(pl, sh.reqAny[1]));
  return null;
}

function selAtoms(sp: FieldSpec, val: unknown): SelAtom[] {
  const group = sp.grp ?? 'all';
  if (sp.shape.t === 'oneOf') {
    const r = val as Record<string, unknown>;
    const kv = sp.shape.kv;
    const [k, v] =
      kv && Object.hasOwn(r, kv[0]) ? [r[kv[0]] as string, r[kv[1]]] : Object.entries(r)[0]!;
    return [selA(k, v, group)];
  }
  if (sp.shape.t === 'arr' && sp.shape.item.t === 'obj') {
    const sf = Object.entries(sp.shape.item.f).find(([, f]) => f.role === 'selector')?.[0];
    const projected = sf ? (val as Record<string, unknown>[]).map((el) => el[fName(sf)]) : val;
    return [selA(sp.sk!, projected, group)];
  }
  if (sp.shape.t === 'obj') {
    const r = val as Record<string, unknown>;
    const sub: SelAtom[] = [];
    for (const [rk, s] of Object.entries(sp.shape.f)) {
      const v = r[fName(rk)];
      if (s.role === 'selector' && v !== undefined) sub.push(...selAtoms(s, v));
    }
    return [selA(sp.sk!, sub, group)];
  }
  return [selA(sp.sk!, val, group)];
}

/** Generic shape-driven entry extractor (zero field names). */
export function extractEntries(
  fk: V1SettingsFileKind,
  sh: Shape,
  val: unknown,
  inh: readonly SelAtom[],
  out: ExtractedEntry[],
  idx = 0,
): void {
  if (val == null) return;
  if (sh.t === 'branch')
    return extractEntries(
      fk,
      Object.hasOwn(val as object, sh.key) ? sh.then : sh.other,
      val,
      inh,
      out,
      idx,
    );
  if (sh.t === 'tagged')
    return extractEntries(fk, sh.v[(val as Record<string, string>)[sh.tag]!]!, val, inh, out, idx);
  if (sh.t === 'arr')
    return void (val as unknown[]).forEach((el, i) => extractEntries(fk, sh.item, el, inh, out, i));
  if (sh.t !== 'obj') return;
  const r = val as Record<string, unknown>;
  const scope = [...inh, ...(sh.fixSel ?? [])];
  for (const [rk, s] of Object.entries(sh.f)) {
    const v = r[fName(rk)];
    if (s.role === 'selector' && s.inherit && v !== undefined) scope.push(...selAtoms(s, v));
  }
  const push = (
    selectors: readonly SelAtom[],
    effects: readonly EffAtom[],
    index = out.length,
    identity: string | null = null,
    implicit?: true,
  ) =>
    out.push({
      fileKind: fk,
      index,
      identity,
      selectors,
      effects,
      ...(implicit ? { implicit } : {}),
    });
  if (sh.entry) {
    let id: string | null = null;
    const [sels, effs] = [[...scope], [...(sh.fixEff ?? [])]];
    for (const [rk, s] of Object.entries(sh.f)) {
      const v = r[fName(rk)];
      if (v === undefined || s.role === 'note') continue;
      if (s.role === 'identity') id = String(v);
      else if (s.role === 'selector' && !s.inherit) sels.push(...selAtoms(s, v));
      else if (s.role === 'effect' && s.ek) effs.push(effA(s.ek, v));
    }
    return void push(sels, effs, idx, id);
  }
  for (const imp of sh.imp ?? [])
    push([...scope, ...imp.selectors], imp.effects, out.length, null, true);
  const start = out.length;
  const deferred: [FieldSpec, unknown][] = [];
  for (const [rk, s] of Object.entries(sh.f)) {
    const v = r[fName(rk)];
    if (v === undefined || s.role !== 'effect') continue;
    if (s.emit) {
      const [sk, ek, ev, many] = s.emit;
      if (many)
        (v as unknown[]).forEach((el, i) => push([...scope, selA(sk, el)], [effA(ek, ev)], i));
      else push([...scope, selA(sk, v)], [effA(ek, ev)]);
    } else if (s.ek) deferred.push([s, v]);
    else extractEntries(fk, s.shape, v, scope, out, idx);
  }
  for (const [s, v] of deferred) {
    if (s.emitWhen !== undefined && v !== s.emitWhen) continue;
    const sibKeys = s.negSib
      ? out
          .slice(start)
          .flatMap((e) =>
            e.selectors.filter((x) => x.kind === 'file_scope_key').map((x) => String(x.value)),
          )
      : null;
    push(sibKeys ? [...scope, selA('not_in_selection_keys', sibKeys)] : scope, [effA(s.ek!, v)]);
  }
}
