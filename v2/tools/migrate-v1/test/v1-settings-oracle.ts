// A policy oracle for synthetic, approved archives. Derived from v1-archive:
// tier-classifier.ts, privacy-profile.ts, mail-source-scope.ts, gmail.ts,
// source-scope-approval.ts and source-ingestion-exclusions.ts.
// Chat floors are an LH compatibility shape, evaluated as a chat-matched
// provider floor. The flat mail compatibility shape uses v1's carried-sender rule.

// Xanthos, Bun 1.4.5: all 1,792 generated cases agreed with v1 functions.
// Tier rules 100, privacy 56, chat matching + floor 16, file scopes 100,
// mail scopes 248, exclusions 1,272.
import { V1_SNIFFER_TIERS } from '../../../proving-ground/archive/v1-names.ts';

export type Tier = 'public' | 'private' | 'secure' | 'secrets';
export type Access = 'whole' | 'names only' | 'skipped';
export type Decision = { access: Access; tier: Tier };
export type ItemFacts = {
  source: string;
  provider: string;
  path?: string;
  mimeType?: string;
  sizeBytes?: number;
  folders?: readonly string[];
  labels: readonly string[];
  sender: string; // Generated cases use single, plain addresses.
  received: number;
};
type Match = 'pathPrefix' | 'folderKey' | 'label' | 'sender' | 'chat' | 'source';
type Rule = {
  id: string;
  source?: string;
  match: Partial<Record<Match, string>> | { kind: Match; value: string };
  strength: 'prior' | 'force';
  tier: Tier;
};
type FileState = 'ingest' | 'metadata_only' | 'on_demand' | 'exclude';
type FileApproval = {
  source_id: string;
  whole_account: boolean;
  selections: readonly { key: string; state: FileState; ancestorKeys?: readonly string[] }[];
};
type MailScope = {
  content_after?: string;
  skipped_categories: readonly (keyof typeof categoryLabels)[];
  skipped_labels: readonly { id: string; name: string }[];
  skip_senders: readonly string[];
  always_private_senders: readonly string[];
};
type Media = {
  extensions: readonly string[];
  mime_prefixes: readonly string[];
  min_bytes?: number;
  max_bytes?: number;
};
type Exclusion = {
  id: string;
  mode: Exclude<FileState, 'ingest'>;
  sources?: readonly string[];
  path_prefixes?: readonly string[];
  folder_ids?: readonly { id: string; name: string }[];
  media?: Media;
  reason: string;
};
type Privacy = {
  kind: 'folder' | 'chat' | 'label' | 'sender';
  source_id: string;
  key?: string;
  value?: string;
};
type Document = {
  tier_rules: { rules: readonly Rule[] };
  privacy_profile: { rules: readonly Privacy[] };
  chat_floors: { floors: readonly { chat: string; source?: string; tier: Tier }[] };
  file_source_scopes: { approvals: readonly FileApproval[] };
  mail_source_scopes: {
    approvals?: readonly { mail_scope: MailScope; owner_tier_rules: readonly Rule[] }[];
    carried_owner_rules?: { always_private_senders: readonly string[] };
    mail_scope?: Pick<MailScope, 'always_private_senders'>;
  };
  ingestion_exclusions: { rules: readonly Exclusion[] };
};
export type SettingsKind = keyof Document;

export const tiers = ['public', 'private', 'secure', 'secrets'] as const;
export const accessKinds = ['skipped', 'names only', 'whole'] as const;
export const categoryLabels = {
  primary: `CATEGORY_${V1_SNIFFER_TIERS.low.toUpperCase()}`,
  social: 'CATEGORY_SOCIAL',
  promotions: 'CATEGORY_PROMOTIONS',
  updates: 'CATEGORY_UPDATES',
  forums: 'CATEGORY_FORUMS',
} as const;

const lower = (value: string) => value.trim().toLowerCase();
const contains = (list: readonly string[] | undefined, value: string) =>
  list?.some((entry) => lower(entry) === lower(value)) ?? false;
const under = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + '/');

function senderMatches(address: string, rule: string) {
  const sender = lower(address);
  const target = lower(rule);
  if (!target.startsWith('@')) return sender === target;
  const domain = target.slice(1);
  const senderDomain = sender.split('@')[1];
  return senderDomain === domain || senderDomain?.endsWith('.' + domain) === true;
}

function ruleMatches(rule: Rule, item: ItemFacts) {
  // v1's persisted matcher is a one-of, with an optional ANDed provider guard.
  if (rule.source !== undefined && rule.source !== item.provider) return false;
  const [kind, value] =
    'kind' in rule.match ? [rule.match.kind, rule.match.value] : Object.entries(rule.match)[0]!;
  switch (kind) {
    case 'pathPrefix': {
      const prefix = lower(value).replace(/\/+$/, '');
      return (
        item.path !== undefined && (!prefix || under(lower(item.path).replace(/\/+$/, ''), prefix))
      );
    }
    case 'folderKey':
    case 'chat':
      return contains(item.folders, value);
    case 'label':
      return contains(item.labels, value);
    case 'sender':
      return senderMatches(item.sender, value);
    case 'source':
      return lower(item.provider) === lower(value);
    default:
      throw new Error('Unrecognized oracle rule selector: ' + kind);
  }
}

function strongest(values: readonly Tier[], fallback: Tier): Tier {
  return values.length ? tiers[Math.max(...values.map((tier) => tiers.indexOf(tier)))]! : fallback;
}

function ownerTier(rules: readonly Rule[], item: ItemFacts): Tier {
  const matching = rules.filter((rule) => ruleMatches(rule, item));
  const forced = matching.filter(({ strength }) => strength === 'force');
  if (forced.length)
    return strongest(
      forced.map(({ tier }) => tier),
      'private',
    );
  const prior = strongest(
    matching.map(({ tier }) => tier),
    'private',
  );
  return prior === 'secrets' ? 'secure' : prior;
}

function privacyTier(rules: readonly Privacy[], item: ItemFacts): Tier {
  return rules.some((rule) => {
    if (rule.source_id !== item.source) return false;
    const match =
      rule.kind === 'folder'
        ? rule.source_id === 'dropbox.files'
          ? 'pathPrefix'
          : 'folderKey'
        : rule.kind;
    return ruleMatches(
      {
        id: 'privacy',
        tier: 'secure',
        strength: 'prior',
        match: { [match]: rule.kind === 'sender' ? rule.value : rule.key },
      },
      item,
    );
  })
    ? 'secure'
    : 'private';
}

function fileAccess(doc: Document['file_source_scopes'], item: ItemFacts): Access {
  const approval = doc.approvals.find(({ source_id }) => source_id === item.source);
  if (!approval) return 'whole'; // No policy for this source in this document.
  const selections = new Map(approval.selections.map(({ key, state }) => [key, state]));
  const matched = (item.folders ?? []).flatMap((key) => selections.get(key) ?? []);
  if (matched.includes('exclude') || (!approval.whole_account && !matched.length)) return 'skipped';
  return matched.some((state) => state !== 'ingest') ? 'names only' : 'whole';
}

function mailDecision(doc: Document['mail_source_scopes'], item: ItemFacts): Decision {
  if (item.source !== 'gmail.email') return { tier: 'private', access: 'whole' };
  const approval = doc.approvals?.[0];
  const scope = approval?.mail_scope;
  const senders =
    scope?.always_private_senders ??
    doc.carried_owner_rules?.always_private_senders ??
    doc.mail_scope?.always_private_senders ??
    [];
  const tier = ownerTier(
    [
      ...(approval?.owner_tier_rules ?? []),
      ...senders.map(
        (sender): Rule => ({
          id: 'always-private',
          source: 'gmail',
          match: { sender },
          strength: 'force',
          tier: 'secure',
        }),
      ),
    ],
    item,
  );
  if (!scope) return { tier, access: 'whole' };
  const denied = [
    'SPAM',
    'TRASH',
    ...scope.skipped_categories.map((category) => categoryLabels[category]),
    ...scope.skipped_labels.map(({ id }) => id),
  ];
  if (
    denied.some((label) => contains(item.labels, label)) ||
    scope.skip_senders.some((rule) => senderMatches(item.sender, rule))
  ) {
    return { tier, access: 'skipped' };
  }
  const cutoff = Math.floor(Date.parse(scope.content_after ?? '') / 1_000) * 1_000;
  return { tier, access: item.received < cutoff ? 'names only' : 'whole' };
}

function exclusionPath(path: string | undefined) {
  if (path === undefined || path.includes('\0')) return undefined;
  const parts = path.normalize('NFC').trim().split(/[\\/]/).filter(Boolean);
  return parts.length && !parts.some((part) => part === '.' || part === '..')
    ? '/' + parts.join('/').toLowerCase()
    : undefined;
}

function mediaMatches(media: Media, item: ItemFacts) {
  const leaf = item.path?.split(/[\\/]/).at(-1)?.trim() ?? '';
  const dot = leaf.lastIndexOf('.');
  const extension = dot > 0 && dot < leaf.length - 1 ? lower(leaf.slice(dot)) : undefined;
  const mime = item.mimeType && lower(item.mimeType);
  const matchesType =
    media.extensions.some((ext) => '.' + lower(ext).replace(/^\./, '') === extension) ||
    media.mime_prefixes.some((prefix) => mime?.startsWith(lower(prefix)));
  const hasBound = media.min_bytes !== undefined || media.max_bytes !== undefined;
  const size = item.sizeBytes;
  if (matchesType) {
    return (
      !hasBound ||
      size === undefined ||
      (size >= (media.min_bytes ?? 0) && size <= (media.max_bytes ?? Infinity))
    );
  }
  // With no readable type, a known size inside the bounds can answer alone.
  return (
    hasBound &&
    extension === undefined &&
    (!mime || mime === 'application/octet-stream') &&
    size !== undefined &&
    size >= (media.min_bytes ?? 0) &&
    size <= (media.max_bytes ?? Infinity)
  );
}

function exclusionAccess(doc: Document['ingestion_exclusions'], item: ItemFacts): Access {
  const rules = doc.rules.filter(({ sources = [] }) => {
    const names = sources.map(lower);
    return (
      !names.length ||
      (!names.includes('!' + item.source) && (names.includes('*') || names.includes(item.source)))
    );
  });
  const path = exclusionPath(item.path);
  if (!path && rules.some(({ path_prefixes }) => path_prefixes?.length)) return 'skipped';
  // After the source guard, path and folder criteria are alternatives.
  // v1's parser requires media to be a separate rule from either.
  for (const mode of ['exclude', 'metadata_only', 'on_demand'] as const) {
    const matched = rules.some(
      (rule) =>
        rule.mode === mode &&
        (rule.path_prefixes?.some((prefix) => path && under(path, exclusionPath(prefix)!)) ||
          rule.folder_ids?.some(({ id }) => !item.folders || item.folders.includes(id)) ||
          (rule.media && mediaMatches(rule.media, item))),
    );
    if (matched) return mode === 'exclude' ? 'skipped' : 'names only';
  }
  return 'whole';
}

const evaluate: { [K in SettingsKind]: (doc: Document[K], item: ItemFacts) => Decision } = {
  tier_rules: (doc, item) => ({ access: 'whole', tier: ownerTier(doc.rules, item) }),
  privacy_profile: (doc, item) => ({ access: 'whole', tier: privacyTier(doc.rules, item) }),
  chat_floors: (doc, item) => ({
    access: 'whole',
    tier: strongest(
      [
        'private',
        ...doc.floors
          .filter((floor) =>
            ruleMatches(
              { ...floor, id: 'floor', strength: 'force', match: { chat: floor.chat } },
              item,
            ),
          )
          .map(({ tier }) => tier),
      ],
      'private',
    ),
  }),
  file_source_scopes: (doc, item) => ({ access: fileAccess(doc, item), tier: 'private' }),
  mail_source_scopes: mailDecision,
  ingestion_exclusions: (doc, item) => ({ access: exclusionAccess(doc, item), tier: 'private' }),
};

export function v1Decision<K extends SettingsKind>(
  kind: K,
  document: Document[K],
  item: ItemFacts,
): Decision {
  const result = evaluate[kind](document, item);
  return result.tier === 'secrets' ? { ...result, access: 'skipped' } : result;
}

// v1-archive, src/core/messaging-chat-kinds.ts:16-66 and
// src/workers/engine/dashboard/dashboard-messaging-service.ts:26-29,45-48,59-68.
// The dashboard validates the permitted kinds and exact JIDs and retains the
// trimmed bridge string, including the owner's ordering of the scopes.
// Xanthos, Bun 1.4.5: 11 of 11 inputs agreed with retainApprovedCaptureScope.
export const whatsappScopeKey = 'OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS';
export function v1WhatsAppCaptureScope(raw: string): string | undefined {
  const scope = raw.trim();
  if (scope === '*') return scope;
  const validEntry = (entry: string) =>
    ['kind:dm', 'kind:group', 'kind:community'].includes(entry) ||
    (!entry.startsWith('kind') && /^[A-Za-z0-9._:-]{1,192}@[A-Za-z0-9.-]{1,63}$/.test(entry));
  return scope.split(',').every((entry) => validEntry(entry.trim())) ? scope : undefined;
}

export const whatsappScopeCases = [
  '*',
  '  kind:group , workshop@g.us  ',
  'kind:community,kind:dm',
  'workshop@g.us',
  'kind:dm,kind:dm,workshop@g.us,workshop@g.us',
  '',
  '*,kind:dm',
  'kind:channel',
  'kind:dm,',
  'workshop',
  'kind@g.us',
] as const;
