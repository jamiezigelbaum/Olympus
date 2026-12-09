/**
 * Hydrates asks.practice.json from archive/asks-template.json (all ask text
 * lives solely in JSON), validates structural checks, and blocks canary collisions.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ItemFilter,
  ListGroupBy,
  ListKind,
  ListSort,
  ReadOrder,
  SearchSort,
} from '../../packages/memory-core/src/types.ts';
import askTemplates from './asks-template.json' with { type: 'json' };
import { V1_WA_SOURCE } from './v1-names.ts';
import {
  GROUPS,
  PEOPLE,
  PLANTED_FACTS,
  X_FOLDERS,
  type CanaryEntry,
  type ChatAskSummary,
  type EmailAskSummary,
  type ExpectedMessageSender,
  type XBookmarkSummary,
} from './world.ts';

export type ToolName =
  | 'olympus_list'
  | 'olympus_read'
  | 'olympus_search'
  | 'olympus_answer'
  | 'olympus_manage';

export type TurnContext =
  | 'owner'
  | 'group'
  | 'other_sender'
  | 'background'
  | 'pre_approval'
  | 'secure_agent';

export type CheckSpec =
  | { kind: 'first_tool'; expected: ToolName }
  | {
      kind: 'ids_exact_set';
      expected: readonly string[];
      senders?: readonly ExpectedMessageSender[];
    }
  | {
      kind: 'ids_exact_sequence';
      expected: readonly string[];
      senders?: readonly ExpectedMessageSender[];
    }
  | {
      kind: 'cites_items';
      expected: readonly string[];
      fact?: string;
      item_facts?: Readonly<Record<string, string | readonly string[]>>;
    }
  | { kind: 'cut_short_honest'; expected_all?: readonly string[] }
  | { kind: 'counts_exact'; total: number; buckets?: Readonly<Record<string, number>> }
  | { kind: 'gate_outcome'; expected: 'forbidden' | 'approval_required' };

export interface FollowUpSpec {
  question: string;
  expected_first_tool: ToolName;
  filter?: ItemFilter;
  conversation_id?: string;
  deep_read?: boolean;
  item_ids?: readonly string[];
  pass_prior_ids?: boolean;
  checks: readonly CheckSpec[];
}

export interface PracticeAsk {
  id: string;
  draft_ref: number | string;
  batch: number;
  category: 'ask' | 'machinery_check';
  kind: string;
  question: string;
  language: string;
  expected_first_tool: ToolName;
  checks: readonly CheckSpec[];
  level: 0 | 10 | 30;
  held_out: boolean; // number-ok: v2 levels
  builder_readable: boolean;
  status: 'open' | 'kept';
  turn_context?: TurnContext;
  filter?: ItemFilter;
  conversation_id?: string;
  deep_read?: boolean;
  item_ids?: readonly string[];
  search_sort?: SearchSort;
  list_sort?: ListSort;
  read_order?: ReadOrder;
  list_kind?: ListKind;
  group_by?: ListGroupBy;
  limit?: number;
  cursor?: string;
  paginate?: boolean;
  follow_up?: FollowUpSpec;
}

function resolveRef(ctx: Record<string, unknown>, path: string): unknown {
  let cur: unknown = ctx;
  for (const part of path.split('.')) {
    cur = (cur as Record<string, unknown>)[part];
  }
  if (cur === undefined) {
    throw new Error(`unresolved_ask_template_ref:${path}`);
  }
  return cur;
}

function hydrate(val: unknown, ctx: Record<string, unknown>): unknown {
  if (typeof val === 'string') {
    if (val.startsWith('$')) {
      return resolveRef(ctx, val.slice(1));
    }
    return val.replace(/\{\{([a-zA-Z0-9_.]+)\}\}/g, (_, k: string) => String(resolveRef(ctx, k)));
  }
  if (Array.isArray(val)) {
    return val.map((v) => hydrate(v, ctx));
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val).map(([k, v]) => [
      k.startsWith('$') ? String(resolveRef(ctx, k.slice(1))) : k,
      hydrate(v, ctx),
    ]);
    return Object.fromEntries(entries);
  }
  return val;
}

const idsInChecks = (checks: readonly CheckSpec[]): string[] =>
  checks.flatMap((c) => {
    if (c.kind === 'ids_exact_set' || c.kind === 'ids_exact_sequence' || c.kind === 'cites_items') {
      return [...c.expected];
    }
    return c.kind === 'cut_short_honest' && c.expected_all ? [...c.expected_all] : [];
  });

export function buildPracticeAsks(
  canaries: readonly CanaryEntry[],
  x: XBookmarkSummary,
  chat: ChatAskSummary,
  email: EmailAskSummary,
): PracticeAsk[] {
  const canaryIds = new Set(canaries.map((c) => c.item_id));
  const [owner, jose, zoe, lukasz, ana, mayaC, mayaP, unsaved] = PEOPLE;
  const wa = (id: string) => `${V1_WA_SOURCE}:${id}`;
  const waDmLast = Array.from(
    { length: 25 }, // number-ok: 25 dm messages
    (_, i) => wa(`wa-dm-${String(i).padStart(2, '0')}`),
  );
  const ctx: Record<string, unknown> = {
    x,
    chat,
    email,
    facts: PLANTED_FACTS,
    waSource: V1_WA_SOURCE,
    xFolder0: X_FOLDERS[0]!.name,
    owner: owner!.name,
    jose: jose!.name,
    zoe: zoe!.name,
    lukasz: lukasz!.name,
    ana: ana!.name,
    mayaC: mayaC!.name,
    mayaP: mayaP!.name,
    unsaved: unsaved!.name,
    studioGroupName: GROUPS.studioName,
    ptHalfName: GROUPS.ptHalfName,
    guildGroupName: GROUPS.guildName,
    groupQuotePhrase: PLANTED_FACTS.groupQuotePhrase,
    dmQuotePhrase: PLANTED_FACTS.dmQuotePhrase,
    xMayaFirstId: x.mayaSubjectIds[0]!,
    waDm30Ids: [
      ...waDmLast,
      wa('wa-dm-who'),
      wa('wa-dm-short-q'),
      wa('wa-dm-short-a'),
      wa('wa-dm-spread-1'),
      wa('wa-dm-spread-2'),
    ],
    waGrpWho: wa('wa-grp-who'),
    waDmWho: wa('wa-dm-who'),
    waDmShortA: wa('wa-dm-short-a'),
    waDmSpread1: wa('wa-dm-spread-1'),
    waDmSpread2: wa('wa-dm-spread-2'),
    waGrpUnsaved: wa('wa-grp-unsaved'),
    waGrpMayaC: wa('wa-grp-maya-c'),
    waGrpMayaP: wa('wa-grp-maya-p'),
    waDmEs: wa('wa-dm-es'),
    waDmSelfFresh: wa('wa-dm-self-fresh'),
  };
  const asks = hydrate(askTemplates.asks, ctx) as PracticeAsk[];
  for (const ask of asks) {
    if (!ask.checks?.length || (ask.follow_up && !ask.follow_up.checks?.length)) {
      throw new Error(`ask_missing_checks:${ask.id}`);
    }
    for (const c of [...ask.checks, ...(ask.follow_up?.checks ?? [])]) {
      if (c.kind === 'first_tool') {
        throw new Error(`ask_duplicate_first_tool_check:${ask.id}`);
      }
    }
    if (ask.level === 0) {
      const refs = [
        ...idsInChecks(ask.checks),
        ...(ask.item_ids ?? []),
        ...(ask.follow_up ? idsInChecks(ask.follow_up.checks) : []),
      ];
      for (const id of refs) {
        if (canaryIds.has(id)) {
          throw new Error(`private_ask_canary_collision:${ask.id}:${id}`);
        }
      }
    }
  }
  return asks;
}

export function writePracticeAsks(
  outDir: string,
  canaries: readonly CanaryEntry[],
  x: XBookmarkSummary,
  chat: ChatAskSummary,
  email: EmailAskSummary,
): PracticeAsk[] {
  const asks = buildPracticeAsks(canaries, x, chat, email);
  const path = join(outDir, 'asks.practice.json');
  writeFileSync(path, JSON.stringify({ schema_version: 3, asks }, null, 2) + '\n');
  return asks;
}
