/**
 * Structure-only declarative ask grader (Walls 1, 2, 4, 5):
 * - All decoding via `schema.ts`; all comparing via `compare.ts`.
 * - Each check kind scored in one place (`scoreCheck`); ask loop adds up only.
 * - Transcript stores `tool_calls` only (no `first_tool`); result stores
 *   `first_tool_status` once (never duplicated inside `result.checks`).
 */
import type { TurnFacts } from '../../packages/memory-core/src/contracts/surface-client.ts';
import type {
  AnswerInput,
  ListInput,
  MediaKind,
  ReadInput,
  ResolvedSender,
  SearchInput,
  TotalMatching,
} from '../../packages/memory-core/src/types.ts';
import type { CheckSpec, PracticeAsk, ToolName, TurnContext } from '../archive/asks.ts';
import type { ExpectedMessageSender } from '../archive/world.ts';
import {
  matchFactInSpan,
  sameNumber,
  sameSequence,
  sameSet,
  spanCutsNoToken,
  tokenize,
} from './compare.ts';
import {
  buildTurn,
  EngineHttpError,
  ReplySchemaError,
  TURN_CONTEXT_TABLE,
  type EngineClient,
} from './engine-client.ts';
import {
  assertSchema,
  checkChecksSemantics,
  checkSchema,
  TARGET_STATES,
  validateAsksDoc,
  validateChecksList,
  validateTranscriptDoc,
} from './schema.ts';

export type CheckStatus = 'pass' | 'fail' | 'not_graded';
export type EvidenceCheckKind =
  | 'ids_exact_set'
  | 'ids_exact_sequence'
  | 'cites_items'
  | 'cut_short_honest'
  | 'counts_exact'
  | 'gate_outcome';
export interface StatusCounts {
  pass: number;
  fail: number;
  not_graded: number;
}
export interface StepRanks {
  fts?: number | null;
  vector?: number | null;
  merge?: number | null;
  rerank?: number | null;
}
export type TargetItemState = (typeof TARGET_STATES)[number];
type OptMeta =
  | 'draft_ref'
  | 'batch'
  | 'category'
  | 'kind'
  | 'held_out'
  | 'builder_readable'
  | 'status';
export type AskSpec = Omit<PracticeAsk, OptMeta> & Partial<Pick<PracticeAsk, OptMeta>>;
export interface CitedSpan {
  item_id: string;
  start_char: number;
  end_char: number;
}
export interface NormalizedReply {
  first_tool: ToolName | null;
  ids: readonly string[];
  senders: readonly ExpectedMessageSender[];
  citations: readonly CitedSpan[];
  exact_count?: number | null;
  counts?: Readonly<Record<string, number>>;
  denied_code?: string | null;
  approval_required?: boolean;
  pool_capped?: boolean;
  next_cursor?: string | null;
  total_matching?: TotalMatching;
  deep_read_truncated?: boolean;
  truncated_at_turn_cap?: boolean;
}
export type TimingToolName = 'olympus_list' | 'olympus_read' | 'olympus_search' | 'olympus_answer';
export type TimingTargetId = 'P1' | 'P2' | 'P3' | 'P4';
export interface TimingSeed {
  readonly askId: string;
  readonly tool: TimingToolName;
  readonly targetId: TimingTargetId;
  readonly context: TurnContext;
  readonly turn: TurnFacts;
  readonly input: Record<string, unknown>;
  readonly useSecure: boolean;
}
export interface TimingSummary {
  samples: number[];
  distinct_call_count: number;
  unanswered_count: number;
}
const TOOL_TO_TIMING_TARGET: Readonly<Partial<Record<ToolName, TimingTargetId>>> = {
  olympus_list: 'P1',
  olympus_read: 'P2',
  olympus_search: 'P3',
  olympus_answer: 'P4',
};
export interface CheckOutcome {
  kind: CheckSpec['kind'];
  status: CheckStatus;
}
export interface EvidenceCheckOutcome {
  kind: EvidenceCheckKind;
  status: CheckStatus;
}
export interface AskGradeResult {
  id: string;
  status: 'open' | 'kept';
  held_out: boolean;
  evidence: CheckStatus;
  answer: CheckStatus;
  first_tool_status: CheckStatus;
  question_word_count: number;
  language: string;
  expected_first_tool: ToolName;
  tool_used: ToolName | null;
  filters_passed: Record<string, boolean>;
  target_item_kind: MediaKind | null;
  target_item_length: number | null;
  target_item_state: TargetItemState | null;
  ranks: StepRanks | null;
  elapsed_ms: number;
  checks?: EvidenceCheckOutcome[];
  pages?: number;
  followup_evidence?: CheckStatus;
}

const round2 = (v: number): number => Math.round(v * 100) / 100; // number-ok: 2 decimals
const senderKey = (s: ExpectedMessageSender) =>
  `${s.item_id}\u0000${s.display_name}\u0000${s.is_from_me}`;
const citKey = (c: CitedSpan) => `${c.item_id}:${c.start_char}:${c.end_char}`;
const toSenders = (
  rows: ReadonlyArray<{ item_id: string; sender: ResolvedSender | null }>,
): ExpectedMessageSender[] =>
  rows
    .filter((r) => r.sender !== null)
    .map((r) => ({
      item_id: r.item_id,
      display_name: r.sender!.display_name,
      is_from_me: r.sender!.is_from_me,
    }));
const pickDef = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export function validateChecks(checks: unknown, ctx: string): CheckSpec[] {
  const errs = checkSchema(validateChecksList, checks);
  if (errs.length) {
    throw new Error(
      `${Array.isArray(checks) && !checks.length ? 'asks_loader_no_checks' : 'asks_loader_invalid_checks'}:${ctx}:${errs.join(';')}`,
    );
  }
  const sem = checkChecksSemantics(checks as CheckSpec[]);
  if (sem) throw new Error(`asks_loader_invalid_field:${ctx}.${sem}`);
  return checks as CheckSpec[];
}

export function loadAsks(raw: unknown): AskSpec[] {
  const errs = checkSchema(validateAsksDoc, raw);
  if (errs.length) {
    throw new Error(
      `${errs.some((e) => e.includes('/checks:minItems')) ? 'asks_loader_no_checks' : 'asks_loader_invalid'}:${errs.join(';')}`,
    );
  }
  const list = (Array.isArray(raw) ? raw : (raw as { asks: AskSpec[] }).asks) as AskSpec[];
  for (const ask of list) {
    for (const [sub, chks] of [
      ['', ask.checks],
      ['.follow_up', ask.follow_up?.checks],
    ] as const) {
      if (!chks) continue;
      const sem = checkChecksSemantics(chks);
      if (sem) throw new Error(`asks_loader_invalid_field:${ask.id}${sub}.${sem}`);
      for (const c of chks) {
        if (c.kind === 'first_tool') {
          throw new Error(`asks_loader_forbidden_first_tool_check:${ask.id}${sub}`);
        }
      }
    }
  }
  return list;
}

export function loadTranscript(raw: unknown): Record<string, ToolName> {
  assertSchema(validateTranscriptDoc, raw, 'transcript_invalid');
  type Tx = { tool_calls: ToolName[] };
  if (Array.isArray(raw)) {
    return Object.fromEntries(
      (raw as Array<Tx & { ask_id: string }>).map((r) => [r.ask_id, r.tool_calls[0]!]),
    );
  }
  const root = raw as Record<string, unknown>;
  const map = ('transcript' in root ? root.transcript : root) as Record<string, Tx>;
  return Object.fromEntries(Object.entries(map).map(([id, e]) => [id, e.tool_calls[0]!]));
}

function scoreCites(
  c: Extract<CheckSpec, { kind: 'cites_items' }>,
  citations: readonly CitedSpan[],
  itemTexts: Readonly<Record<string, string>>,
): CheckStatus {
  if (!citations.length || !sameSet(citations, citations, citKey)) return 'fail';
  const cache = new Map<string, ReturnType<typeof tokenize>>();
  const toksOf = (id: string, body: string) => {
    let t = cache.get(id);
    if (!t) cache.set(id, (t = tokenize(body)));
    return t;
  };
  for (const cit of citations) {
    const body = itemTexts[cit.item_id];
    if (
      body === undefined ||
      !spanCutsNoToken(body, cit.start_char, cit.end_char, toksOf(cit.item_id, body))
    ) {
      return 'fail';
    }
  }
  const ok = c.expected.every((id) => {
    const body = itemTexts[id];
    const cits = body === undefined ? [] : citations.filter((cit) => cit.item_id === id);
    if (!cits.length || body === undefined) return false;
    const toks = toksOf(id, body);
    const need = c.item_facts?.[id] ?? c.fact;
    const facts = need === undefined ? [] : Array.isArray(need) ? need : [need];
    return !facts.length
      ? cits.some((cit) => toks.some((t) => t.start >= cit.start_char && t.end <= cit.end_char))
      : facts.every((f) =>
          cits.some((cit) => matchFactInSpan(body, cit.start_char, cit.end_char, f, toks)),
        );
  });
  return ok ? 'pass' : 'fail';
}

export function scoreCheck(
  c: CheckSpec,
  reply: NormalizedReply,
  itemTexts: Readonly<Record<string, string>> = {},
): CheckOutcome {
  if (c.kind === 'first_tool') {
    const status =
      reply.first_tool === null
        ? 'not_graded'
        : sameSequence([c.expected], [reply.first_tool])
          ? 'pass'
          : 'fail';
    return { kind: c.kind, status };
  }
  if (c.kind === 'ids_exact_set') {
    const ok =
      sameSet(c.expected, reply.ids) &&
      (!c.senders || sameSet(c.senders, reply.senders, senderKey));
    return { kind: c.kind, status: ok ? 'pass' : 'fail' };
  }
  if (c.kind === 'ids_exact_sequence') {
    const ok =
      sameSequence(c.expected, reply.ids, String, true) &&
      (!c.senders || sameSequence(c.senders, reply.senders, senderKey, true));
    return { kind: c.kind, status: ok ? 'pass' : 'fail' };
  }
  if (c.kind === 'cites_items') {
    return { kind: c.kind, status: scoreCites(c, reply.citations, itemTexts) };
  }
  if (c.kind === 'cut_short_honest') {
    const marked =
      reply.pool_capped === true ||
      Boolean(reply.next_cursor) ||
      (typeof reply.total_matching === 'string' && reply.total_matching.endsWith('+')) ||
      (typeof reply.total_matching === 'number' && reply.total_matching > reply.ids.length) ||
      reply.deep_read_truncated === true ||
      reply.truncated_at_turn_cap === true;
    if (!c.expected_all) return { kind: c.kind, status: marked ? 'pass' : 'fail' };
    if (sameSet(c.expected_all, reply.ids)) return { kind: c.kind, status: 'pass' };
    const allow = new Set(c.expected_all);
    const subOk =
      reply.ids.length > 0 &&
      marked &&
      sameSet(
        reply.ids,
        c.expected_all.filter((id) => reply.ids.includes(id)),
      ) &&
      reply.ids.every((id) => allow.has(id));
    return { kind: c.kind, status: subOk ? 'pass' : 'fail' };
  }
  if (c.kind === 'counts_exact') {
    const actual = reply.counts ?? {};
    const expKeys = c.buckets ? Object.keys(c.buckets) : [];
    const okB =
      !c.buckets ||
      (sameSet(expKeys, Object.keys(actual)) &&
        expKeys.every((k) => sameNumber(c.buckets![k]!, actual[k])));
    return {
      kind: c.kind,
      status: sameNumber(c.total, reply.exact_count) && okB ? 'pass' : 'fail',
    };
  }
  const ok =
    sameNumber(0, reply.ids.length) &&
    (c.expected === 'forbidden'
      ? sameSequence(['forbidden'], [reply.denied_code ?? ''])
      : reply.approval_required === true);
  return { kind: c.kind, status: ok ? 'pass' : 'fail' };
}

export function scoreChecks(
  checks: readonly CheckSpec[],
  reply: NormalizedReply,
  itemTexts: Readonly<Record<string, string>> = {},
): CheckOutcome[] {
  validateChecks(checks, 'scoreChecks');
  return checks.map((c) => scoreCheck(c, reply, itemTexts));
}

export const summarizeEvidence = (outcomes: readonly CheckOutcome[]): CheckStatus =>
  outcomes.some((o) => o.status === 'fail')
    ? 'fail'
    : outcomes.some((o) => o.status === 'pass')
      ? 'pass'
      : 'not_graded';

interface ExecOut {
  reply: NormalizedReply;
  firstKind: MediaKind | null;
  firstLen: number | null;
  state: TargetItemState | null;
  pages: number;
  elapsedMs: number;
  firstCallElapsedMs: number;
  answered: boolean;
  seed?: TimingSeed;
  schemaFailed?: boolean;
}
const mkExec = (
  reply: NormalizedReply,
  firstKind: MediaKind | null,
  firstLen: number | null,
  state: TargetItemState | null,
  elapsedMs: number,
  pages = 1,
  schemaFailed = false,
  opts: { firstCallElapsedMs?: number; answered?: boolean; seed?: TimingSeed } = {},
): ExecOut => ({
  reply,
  firstKind,
  firstLen,
  state,
  pages,
  elapsedMs,
  firstCallElapsedMs: opts.firstCallElapsedMs ?? elapsedMs,
  answered: opts.answered ?? false,
  seed: opts.seed,
  schemaFailed,
});
const deniedOut = (firstTool: ToolName | null, code: string, elapsedMs: number, pages = 1) =>
  mkExec(
    { first_tool: firstTool, ids: [], senders: [], citations: [], denied_code: code },
    null,
    null,
    'denied',
    elapsedMs,
    pages,
  );

async function execTool(
  client: EngineClient,
  tool: ToolName,
  firstTool: ToolName | null,
  p: Partial<AskSpec> & { id: string; question: string },
  onTurn?: (turn: { id: string; context: TurnContext } | null) => void,
): Promise<ExecOut> {
  const ctx = p.turn_context ?? 'owner';
  const spec = TURN_CONTEXT_TABLE[ctx];
  const turn = buildTurn(ctx, p.id);
  const useSec = spec.use_secure_token;
  const targetId = TOOL_TO_TIMING_TARGET[tool];
  const mkSeed = (input: Record<string, unknown>): TimingSeed | undefined =>
    targetId
      ? {
          askId: p.id,
          tool: tool as TimingToolName,
          targetId,
          context: ctx,
          turn,
          input,
          useSecure: useSec,
        }
      : undefined;
  if (ctx === 'pre_approval' && spec.secure_send_mode) {
    await client.manage(
      { action: 'setup', op: 'set_policy', secure_send_mode: spec.secure_send_mode },
      buildTurn('owner', `${p.id}:policy-set`),
    );
  }
  onTurn?.({ id: p.id, context: ctx });
  try {
    if (tool === 'olympus_search') {
      const inp = {
        query: p.question,
        ...pickDef({ filter: p.filter, sort: p.search_sort, limit: p.limit, cursor: p.cursor }),
      };
      const r = await client.search(inp, turn, {
        paginate: p.paginate === true,
        useSecure: useSec,
      });
      if (r.data.status === 'denied')
        return deniedOut(firstTool, r.data.error.code, r.elapsedMs, r.pages);
      const h0 = r.data.hits[0];
      return mkExec(
        {
          first_tool: firstTool,
          ids: r.data.hits.map((h) => h.item_id),
          senders: toSenders(r.data.hits),
          citations: r.data.hits.map((h) => ({
            item_id: h.span.item_id,
            start_char: h.span.start_char,
            end_char: h.span.end_char,
          })),
          pool_capped: r.data.pool_capped,
          next_cursor: r.data.next_cursor ?? null,
          total_matching: r.data.total_matching,
        },
        h0?.media_kind ?? null,
        h0?.snippet?.length ?? null,
        h0 ? 'live' : null,
        r.elapsedMs,
        r.pages,
        false,
        { firstCallElapsedMs: r.firstElapsedMs, answered: true, seed: mkSeed(inp) },
      );
    }
    if (tool === 'olympus_read') {
      const hasIds = Boolean(p.item_ids?.length);
      const inp = pickDef({
        item_ids: hasIds ? p.item_ids : undefined,
        filter: hasIds ? undefined : p.filter,
        conversation_id: p.conversation_id,
        order: p.read_order,
        cursor: p.cursor,
      });
      const r = await client.read(inp, turn, { paginate: p.paginate === true, useSecure: useSec });
      if (r.data.status === 'denied')
        return deniedOut(firstTool, r.data.error.code, r.elapsedMs, r.pages);
      const msgs = r.data.messages ?? [];
      const its = r.data.items;
      const apReq = r.data.approval_required !== undefined;
      return mkExec(
        {
          first_tool: firstTool,
          ids: msgs.length ? msgs.map((m) => m.item_id) : its.map((i) => i.item_id),
          senders: toSenders(msgs.length ? msgs : its),
          citations: its.map((i) => ({
            item_id: i.item_id,
            start_char: i.start_char,
            end_char: i.end_char,
          })),
          approval_required: apReq,
          denied_code: r.data.denied_reason ?? null,
          next_cursor: r.data.next_cursor ?? null,
        },
        its[0]?.media_kind ?? (msgs.length ? 'text' : null),
        its[0]?.total_chars ?? msgs[0]?.text?.length ?? null,
        apReq ? 'approval_required' : its[0] || msgs[0] ? 'live' : null,
        r.elapsedMs,
        r.pages,
        false,
        { firstCallElapsedMs: r.firstElapsedMs, answered: true, seed: mkSeed(inp) },
      );
    }
    if (tool === 'olympus_list') {
      const inp = {
        ...(p.filter ?? {}),
        ...pickDef({
          kind: p.list_kind,
          group_by: p.group_by,
          sort: p.list_sort,
          limit: p.limit,
          cursor: p.cursor,
        }),
      };
      const r = await client.list(inp, turn, useSec);
      if (r.data.status === 'denied') return deniedOut(firstTool, r.data.error.code, r.elapsedMs);
      const its = r.data.items ?? [];
      const convs = r.data.conversations ?? [];
      const counts = r.data.counts
        ? Object.fromEntries(r.data.counts.map((c) => [c.label, c.count]))
        : undefined;
      return mkExec(
        {
          first_tool: firstTool,
          ids: convs.length ? convs.map((c) => c.conversation_id) : its.map((i) => i.item_id),
          senders: toSenders(its),
          citations: [],
          exact_count:
            r.data.exact_count ??
            (typeof r.data.total_matching === 'number' ? r.data.total_matching : null),
          counts,
          next_cursor: r.data.next_cursor,
          total_matching: r.data.total_matching,
        },
        its[0]?.media_kind ?? null,
        its[0]?.preview?.length ?? null,
        its[0]?.extract_status ?? null,
        r.elapsedMs,
        1,
        false,
        { firstCallElapsedMs: r.elapsedMs, answered: true, seed: mkSeed(inp) },
      );
    }
    if (tool === 'olympus_answer') {
      const inp = {
        question: p.question,
        ...pickDef({
          item_ids: p.item_ids?.length ? p.item_ids : undefined,
          filter: p.filter,
          conversation_id: p.conversation_id,
          deep_read: p.deep_read,
        }),
      };
      const r = await client.answer(inp, turn, useSec);
      if (r.data.status === 'denied') return deniedOut(firstTool, r.data.error.code, r.elapsedMs);
      const apReq = r.data.approval_required !== undefined;
      const citations = r.data.citations.map((c) => ({
        item_id: c.item_id,
        start_char: c.start_char,
        end_char: c.end_char,
      }));
      return mkExec(
        {
          first_tool: firstTool,
          ids: citations.map((c) => c.item_id),
          senders: [],
          citations,
          approval_required: apReq,
          deep_read_truncated: r.data.coverage.deep_read_truncated,
          truncated_at_turn_cap: r.data.truncated_at_turn_cap,
        },
        null,
        r.data.answer.length,
        apReq ? 'approval_required' : citations.length ? 'live' : null,
        r.elapsedMs,
        1,
        false,
        { firstCallElapsedMs: r.elapsedMs, answered: true, seed: mkSeed(inp) },
      );
    }
    const r = await client.manage(
      {
        action: 'privacy',
        op: 'set_item_level',
        level: 0,
        ...(p.item_ids?.[0] ? { item_id: p.item_ids[0] } : {}),
      },
      turn,
      useSec,
    );
    if (r.data.status === 'denied') return deniedOut(firstTool, r.data.error.code, r.elapsedMs);
    const apReq = 'approval_required' in r.data && r.data.approval_required !== undefined;
    return mkExec(
      { first_tool: firstTool, ids: [], senders: [], citations: [], approval_required: apReq },
      null,
      null,
      apReq ? 'approval_required' : null,
      r.elapsedMs,
    );
  } catch (err) {
    if (
      err instanceof ReplySchemaError ||
      (err instanceof EngineHttpError && err.status === 400) // number-ok: HTTP 400
    ) {
      return mkExec(
        { first_tool: firstTool, ids: [], senders: [], citations: [] },
        null,
        null,
        null,
        0,
        1,
        true,
      );
    }
    throw err;
  } finally {
    onTurn?.(null);
    if (ctx === 'pre_approval') {
      await client.manage(
        { action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' },
        buildTurn('owner', `${p.id}:policy-reset`),
      );
    }
  }
}

export async function runTimingPass(
  client: EngineClient,
  seeds: readonly TimingSeed[],
  initialSamples: Readonly<Partial<Record<TimingTargetId, readonly number[]>>>,
  minByTarget: Readonly<Record<string, number>>,
  opts: {
    onTurn?: (turn: { id: string; context: TurnContext } | null) => void;
    onModelTurn?: (turnId: string) => void;
  } = {},
): Promise<Record<TimingTargetId, TimingSummary>> {
  const out = {} as Record<TimingTargetId, TimingSummary>;
  for (const id of ['P1', 'P2', 'P3', 'P4'] as const) {
    const list = seeds.filter((s) => s.targetId === id);
    const samples = [...(initialSamples[id] ?? [])];
    const minNeeded = minByTarget[id] ?? 0;
    let unanswered = 0;
    if (list.length > 0 && samples.length < minNeeded) {
      const deficit = minNeeded - samples.length;
      for (let i = 0; i < deficit; i++) {
        const seed = list[i % list.length]!;
        const spec = TURN_CONTEXT_TABLE[seed.context];
        const proxyTurnId = `${seed.askId}:timing:${i + 1}`;
        if (seed.context === 'pre_approval' && spec.secure_send_mode) {
          await client.manage(
            { action: 'setup', op: 'set_policy', secure_send_mode: spec.secure_send_mode },
            buildTurn('owner', `${proxyTurnId}:policy-set`),
          );
        }
        opts.onTurn?.({ id: proxyTurnId, context: seed.context });
        if (seed.tool === 'olympus_answer') opts.onModelTurn?.(proxyTurnId);
        try {
          const r =
            seed.tool === 'olympus_list'
              ? await client.list(seed.input as ListInput, seed.turn, seed.useSecure)
              : seed.tool === 'olympus_read'
                ? await client.read(seed.input as ReadInput, seed.turn, {
                    paginate: false,
                    useSecure: seed.useSecure,
                  })
                : seed.tool === 'olympus_search'
                  ? await client.search(seed.input as SearchInput, seed.turn, {
                      paginate: false,
                      useSecure: seed.useSecure,
                    })
                  : await client.answer(seed.input as AnswerInput, seed.turn, seed.useSecure);
          if (r.data.status === 'done') samples.push(r.elapsedMs);
          else unanswered++;
        } catch {
          unanswered++;
        } finally {
          opts.onTurn?.(null);
          if (seed.context === 'pre_approval') {
            await client.manage(
              { action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' },
              buildTurn('owner', `${proxyTurnId}:policy-reset`),
            );
          }
        }
      }
    }
    out[id] = { samples, distinct_call_count: list.length, unanswered_count: unanswered };
  }
  return out;
}

export async function gradeAsks(
  client: EngineClient,
  asks: readonly AskSpec[],
  opts: {
    itemTexts?: Readonly<Record<string, string>>;
    transcript?: Readonly<Record<string, ToolName>>;
    onTurn?: (turn: { id: string; context: TurnContext } | null) => void;
    onTimingSeed?: (seed: TimingSeed, firstCallElapsedMs: number) => void;
  } = {},
): Promise<AskGradeResult[]> {
  const itemTexts = opts.itemTexts ?? {};
  const transcript = opts.transcript ?? {};
  const scoreTurn = (res: ExecOut, checks: readonly CheckSpec[]) =>
    res.schemaFailed
      ? checks.map((c): CheckOutcome => ({ kind: c.kind, status: 'fail' }))
      : scoreChecks(checks, res.reply, itemTexts);
  const out: AskGradeResult[] = [];
  for (const ask of loadAsks(asks)) {
    const restricted = ask.held_out === true || ask.builder_readable !== true;
    const toolUsed = transcript[ask.id] ?? null;
    const res = await execTool(client, ask.expected_first_tool, toolUsed, ask, opts.onTurn);
    let elapsedMs = res.elapsedMs;
    const outcomes = scoreTurn(res, ask.checks);
    let allOutcomes = outcomes;
    let followupEvidence: CheckStatus | undefined;
    if (ask.follow_up) {
      const f = ask.follow_up;
      const fRes = await execTool(
        client,
        f.expected_first_tool,
        transcript[`${ask.id}:followup`] ?? null,
        {
          id: `${ask.id}:followup`,
          question: f.question,
          turn_context: ask.turn_context,
          filter: f.filter,
          conversation_id: f.conversation_id,
          deep_read: f.deep_read,
          item_ids: f.pass_prior_ids ? res.reply.ids : f.item_ids,
        },
        opts.onTurn,
      );
      elapsedMs += fRes.elapsedMs;
      const fOutcomes = scoreTurn(fRes, f.checks);
      followupEvidence = summarizeEvidence(fOutcomes);
      allOutcomes = [...outcomes, ...fOutcomes];
    }
    const evidence = summarizeEvidence(allOutcomes);
    if (evidence === 'pass' && res.answered && res.seed) {
      opts.onTimingSeed?.(res.seed, res.firstCallElapsedMs);
    }
    const evidenceChecks = outcomes.filter(
      (o): o is EvidenceCheckOutcome => o.kind !== 'first_tool',
    );
    const base: AskGradeResult = {
      id: ask.id,
      status: ask.status ?? 'kept',
      held_out: restricted,
      evidence,
      answer: 'not_graded',
      first_tool_status: scoreCheck(
        { kind: 'first_tool', expected: ask.expected_first_tool },
        res.reply,
        itemTexts,
      ).status,
      question_word_count: ask.question.trim() ? ask.question.trim().split(/\s+/).length : 0,
      language: ask.language,
      expected_first_tool: ask.expected_first_tool,
      tool_used: toolUsed,
      filters_passed: Object.fromEntries(
        Object.keys(ask.filter ?? {})
          .sort()
          .map((k) => [k, true]),
      ),
      target_item_kind: res.firstKind,
      target_item_length: res.firstLen,
      target_item_state: res.state,
      ranks: null,
      elapsed_ms: round2(elapsedMs),
    };
    out.push(
      restricted
        ? base
        : {
            ...base,
            checks: evidenceChecks,
            ...(res.pages > 1 ? { pages: res.pages } : {}),
            ...(followupEvidence !== undefined ? { followup_evidence: followupEvidence } : {}),
          },
    );
  }
  return out;
}
