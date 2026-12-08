/**
 * Hydrates asks.practice.json from archive/asks-template.json (all ask text
 * lives solely in JSON, never in TypeScript) and enforces zero canary collisions.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import askTemplates from './asks-template.json' with { type: 'json' };
import { V1_WA_SOURCE } from './v1-names.ts';
import { GROUPS, PEOPLE, PLANTED_FACTS, X_FOLDERS, type CanaryEntry, type ChatAskSummary, type ExpectedMessageSender, type XBookmarkSummary } from './world.ts';

export type VerbName = 'list' | 'read' | 'search' | 'answer' | 'manage';
export type TurnContext = 'owner' | 'group' | 'other_sender' | 'background' | 'pre_approval' | 'secure_agent';
export interface FollowUpSpec { question: string; expected_first_verb?: VerbName; expected_item_ids: string[]; confirmed_fact?: string; }
export interface PracticeAsk {
  id: string; draft_ref: number | string; batch: number; category: 'ask' | 'machinery_check'; kind: string; question: string; language: string;
  expected_first_verb: VerbName; expected_item_ids: string[]; expected_conversation_ids?: string[]; expected_senders?: ExpectedMessageSender[];
  confirmed_fact?: string; expected_denial?: boolean; level: 0 | 10 | 30; held_out: boolean; builder_readable: boolean; // number-ok: v2 privacy levels
  status: 'open' | 'kept'; turn_context?: TurnContext; filter?: Record<string, unknown>; search_sort?: 'relevance' | 'newest';
  list_sort?: 'newest_saved' | 'newest_authored' | 'oldest_authored'; read_order?: 'newest_first' | 'oldest_first';
  list_kind?: 'items' | 'conversations' | 'folders' | 'count'; group_by?: 'source' | 'folder' | 'chat' | 'person' | 'year';
  limit?: number; cursor?: string; paginate?: boolean; expected_order?: boolean; expected_exact_messages?: boolean;
  expected_counts?: Record<string, number>; follow_up?: FollowUpSpec;
}
function resolveRef(ctx: Record<string, unknown>, path: string): unknown {
  let cur: unknown = ctx; for (const part of path.split('.')) cur = (cur as Record<string, unknown>)[part];
  if (cur === undefined) throw new Error(`unresolved_ask_template_ref:${path}`); return cur;
}
function hydrate(val: unknown, ctx: Record<string, unknown>): unknown {
  if (typeof val === 'string') return val.startsWith('$') ? resolveRef(ctx, val.slice(1)) : val.replace(/\{\{([a-zA-Z0-9_.]+)\}\}/g, (_, k: string) => String(resolveRef(ctx, k)));
  if (Array.isArray(val)) return val.map((v) => hydrate(v, ctx));
  return val && typeof val === 'object' ? Object.fromEntries(Object.entries(val).map(([k, v]) => [k, hydrate(v, ctx)])) : val;
}
export function buildPracticeAsks(canaries: readonly CanaryEntry[], x: XBookmarkSummary, chat: ChatAskSummary): PracticeAsk[] {
  const canaryIds = new Set(canaries.map((c) => c.item_id)); const [, jose, zoe, lukasz, ana, mayaC] = PEOPLE;
  const wa = (id: string) => `${V1_WA_SOURCE}:${id}`;
  const waDmLast = Array.from({ length: 25 }, (_, i) => wa(`wa-dm-${String(i).padStart(2, '0')}`)); // number-ok: 25 DM items
  const ctx: Record<string, unknown> = {
    x, chat, facts: PLANTED_FACTS, waSource: V1_WA_SOURCE, xFolder0: X_FOLDERS[0]!.name, xExpectedCounts: { total: x.totalActive, ...x.folderCounts },
    jose: jose!.name, zoe: zoe!.name, lukasz: lukasz!.name, ana: ana!.name, mayaC: mayaC!.name,
    studioGroupName: GROUPS.studioName, ptHalfName: GROUPS.ptHalfName, guildGroupName: GROUPS.guildName,
    groupQuotePhrase: PLANTED_FACTS.groupQuotePhrase, dmQuotePhrase: PLANTED_FACTS.dmQuotePhrase,
    waDm30Ids: [...waDmLast, wa('wa-dm-who'), wa('wa-dm-short-q'), wa('wa-dm-short-a'), wa('wa-dm-spread-1'), wa('wa-dm-spread-2')],
    waGrpWho: wa('wa-grp-who'), waDmWho: wa('wa-dm-who'), waDmShortA: wa('wa-dm-short-a'), waDmSpread1: wa('wa-dm-spread-1'), waDmSpread2: wa('wa-dm-spread-2'), waGrpUnsaved: wa('wa-grp-unsaved'), waGrpMayaC: wa('wa-grp-maya-c'), waGrpMayaP: wa('wa-grp-maya-p'), waDmEs: wa('wa-dm-es'), waDmSelfFresh: wa('wa-dm-self-fresh'),
  };
  const asks = hydrate(askTemplates.asks, ctx) as PracticeAsk[];
  for (const ask of asks) if (ask.level === 0) for (const id of [...ask.expected_item_ids, ...(ask.follow_up?.expected_item_ids ?? [])]) if (canaryIds.has(id)) throw new Error(`private_ask_canary_collision:${ask.id}:${id}`);
  return asks;
}
export function writePracticeAsks(outDir: string, canaries: readonly CanaryEntry[], x: XBookmarkSummary, chat: ChatAskSummary): PracticeAsk[] {
  const asks = buildPracticeAsks(canaries, x, chat);
  writeFileSync(join(outDir, 'asks.practice.json'), JSON.stringify({ schema_version: 1, asks }, null, 2) + '\n');
  return asks;
}
