import type { CheckSpec, PracticeAsk } from '../../archive/asks.ts';
import type { ExpectedMessageSender } from '../../archive/world.ts';
import type { StubReply } from './stub-engine.ts';

const mkSender = (s?: ExpectedMessageSender) =>
  s
    ? {
        person_id: null,
        identity_id: null,
        is_from_me: s.is_from_me,
        display_name: s.display_name,
        name_source: s.is_from_me ? 'owner' : 'contact',
      }
    : null;
const mkHit = (id: string, body = '', s?: ExpectedMessageSender) => ({
  item_id: id,
  chunk_id: null,
  score: 1,
  source: 'x',
  part: 'main',
  media_kind: 'text',
  title: null,
  parent_item_id: null,
  parent_title: null,
  attachment_count: 0,
  sender: mkSender(s),
  conversation_id: null,
  conversation_title: null,
  authored_at: null,
  saved_at: 0,
  canonical_url: null,
  secure: false,
  snippet: body.slice(0, 80), // number-ok: stub snippet
  span: { item_id: id, start_char: 0, end_char: Math.max(1, body.length) },
  heading: null,
  replies_to: [],
});
const mkCard = (id: string) => ({
  item_id: id,
  source: 'x',
  part: 'main',
  account_id: 'a1',
  media_kind: 'text',
  message_kind: 'message',
  title: null,
  parent_item_id: null,
  parent_title: null,
  attachment_count: 0,
  sender: null,
  conversation_id: null,
  conversation_title: null,
  folder_names: [],
  canonical_url: null,
  authored_at: null,
  saved_at: 0,
  saved_at_estimated: false,
  secure: false,
  tier_source: 'judge',
  extract_status: 'ready',
  preview: '',
});
const mkRead = (id: string, body = '') => ({
  item_id: id,
  source: 'x',
  part: 'main',
  media_kind: 'text',
  title: null,
  parent_item_id: null,
  parent_title: null,
  attachments: [],
  sender: null,
  authored_at: null,
  saved_at: 0,
  canonical_url: null,
  secure: false,
  verbatim: true,
  text: body,
  start_char: 0,
  end_char: Math.max(1, body.length),
  total_chars: body.length,
  heading: null,
});
const mkMsg = (id: string, display_name: string, is_from_me: boolean) => ({
  item_id: id,
  timestamp_ms: 1,
  sender: {
    person_id: null,
    identity_id: null,
    is_from_me,
    display_name,
    name_source: is_from_me ? 'owner' : 'contact',
  },
  message_kind: 'message',
  formatted_line: `${display_name}: msg`,
  text: 'msg',
  secure: false,
});
const cov = {
  searched_sources: ['gmail.email'],
  items_considered: 1,
  pending_extract_count: 0,
  pending_judge_count: 0,
  parked_failure_count: 0,
  unreadable_count: 0,
  partial_extract_count: 0,
  names_only_count: 0,
  stale_accounts: [],
};
const matchFields = (exp: Record<string, unknown>, act: Record<string, unknown>) =>
  Object.entries(exp).find(([k, v]) => JSON.stringify(act[k]) !== JSON.stringify(v))?.[0] ?? null;

function mkCheckedReply(
  tool: string,
  checks: readonly CheckSpec[],
  itemTexts: Readonly<Record<string, string>>,
  checkReq?: StubReply['checkRequest'],
  paginate?: boolean,
): { single?: StubReply; p1?: StubReply; p2?: StubReply } {
  const facets = { by_source: [], by_year: [], by_person: [], by_folder: [] };
  const idCheck = checks.find(
    (c) => c.kind === 'ids_exact_set' || c.kind === 'ids_exact_sequence',
  ) as { expected: readonly string[]; senders?: readonly ExpectedMessageSender[] } | undefined;
  const cutCheck = checks.find((c) => c.kind === 'cut_short_honest') as
    | { expected_all?: readonly string[] }
    | undefined;
  const ids = idCheck?.expected ?? cutCheck?.expected_all ?? [];
  const sendersById = new Map((idCheck?.senders ?? []).map((s) => [s.item_id, s]));
  const cites = checks.find((c) => c.kind === 'cites_items') as
    | Extract<CheckSpec, { kind: 'cites_items' }>
    | undefined;
  const counts = checks.find((c) => c.kind === 'counts_exact') as
    | Extract<CheckSpec, { kind: 'counts_exact' }>
    | undefined;
  const gate = checks.find((c) => c.kind === 'gate_outcome') as
    | Extract<CheckSpec, { kind: 'gate_outcome' }>
    | undefined;
  if (gate?.expected === 'forbidden') {
    return {
      single: {
        httpStatus: 403, // number-ok: HTTP 403
        body: { ok: false, error: { code: 'forbidden', message: 'denied' } },
        checkRequest: checkReq,
      },
    };
  }
  if (tool === 'olympus_manage') {
    return {
      single: {
        body: {
          status: 'done',
          action: 'privacy',
          summary: 'approval required',
          approval_required: {
            approval_id: 'ap-1',
            approval_url: 'http://127.0.0.1/a',
            expires_at: 99,
            summary: 'approve', // number-ok: expiry
          },
        },
        checkRequest: checkReq,
      },
    };
  }
  if (tool === 'olympus_list') {
    if (counts) {
      const buckets = Object.entries(counts.buckets ?? {}).map(([label, count]) => ({
        key: label,
        label,
        count,
      }));
      return {
        single: {
          body: {
            status: 'done',
            kind: 'count',
            counts: buckets,
            exact_count: counts.total,
            total_matching: counts.total,
            next_cursor: null,
          },
          checkRequest: checkReq,
        },
      };
    }
    if (ids.length === 1 && ids[0]!.endsWith('@g.us')) {
      return {
        single: {
          body: {
            status: 'done',
            kind: 'conversations',
            conversations: [
              {
                conversation_id: ids[0],
                account_id: 'a1',
                source: 'wa',
                kind: 'group',
                title: ids[0],
                parent_conversation_id: null,
                last_item_at: 1,
                item_count: 12, // number-ok: count
              },
            ],
            total_matching: 1,
            next_cursor: null,
          },
          checkRequest: checkReq,
        },
      };
    }
    return {
      single: {
        body: {
          status: 'done',
          kind: 'items',
          items: ids.map(mkCard),
          total_matching: ids.length,
          next_cursor: null,
        },
        checkRequest: checkReq,
      },
    };
  }
  if (tool === 'olympus_search') {
    const mapHits = (slice: readonly string[]) =>
      slice.map((id) => mkHit(id, itemTexts[id] ?? '', sendersById.get(id)));
    if (paginate && ids.length > 2) {
      const mid = Math.ceil(ids.length / 2);
      const p2Check: StubReply['checkRequest'] = (req) =>
        req.input.cursor !== 'p2' ? 'cursor_p2' : checkReq ? checkReq(req) : null;
      return {
        p1: {
          body: {
            status: 'done',
            hits: mapHits(ids.slice(0, mid)),
            total_matching: ids.length,
            facets,
            next_cursor: 'p2',
            pool_capped: false,
          },
          checkRequest: checkReq,
        },
        p2: {
          body: {
            status: 'done',
            hits: mapHits(ids.slice(mid)),
            total_matching: ids.length,
            facets,
            pool_capped: false,
          },
          checkRequest: p2Check,
        },
      };
    }
    return {
      single: {
        body: {
          status: 'done',
          hits: mapHits(ids),
          total_matching: ids.length,
          facets,
          pool_capped: false,
        },
        checkRequest: checkReq,
      },
    };
  }
  if (tool === 'olympus_read') {
    const mAll = idCheck?.senders
      ? idCheck.senders.map((s) => mkMsg(s.item_id, s.display_name, s.is_from_me))
      : ids.map((id) => mkMsg(id, 'José Álvarez', false));
    if (paginate && ids.length > 2) {
      const mid = Math.ceil(ids.length / 2);
      const r2Check: StubReply['checkRequest'] = (req) =>
        req.input.cursor !== 'r2' ? 'cursor_r2' : checkReq ? checkReq(req) : null;
      return {
        p1: {
          body: {
            status: 'done',
            items: [],
            messages: mAll.slice(0, mid),
            omitted_secure_count: 0,
            next_cursor: 'r2',
          },
          checkRequest: checkReq,
        },
        p2: {
          body: {
            status: 'done',
            items: [],
            messages: mAll.slice(mid),
            omitted_secure_count: 0,
          },
          checkRequest: r2Check,
        },
      };
    }
    return {
      single: {
        body: {
          status: 'done',
          items: idCheck?.senders ? [] : ids.map((id) => mkRead(id, itemTexts[id] ?? '')),
          ...(idCheck?.senders ? { messages: mAll } : {}),
          omitted_secure_count: 0,
        },
        checkRequest: checkReq,
      },
    };
  }
  const citIds = cites?.expected ?? [];
  return {
    single: {
      body: {
        status: 'done',
        answer: 'ok',
        citations: citIds.map((id) => ({
          item_id: id,
          start_char: 0,
          end_char: Math.max(1, (itemTexts[id] ?? '').length),
          canonical_url: null,
          title: null,
          secure: false,
        })),
        coverage: cov,
        model_used: 'stub-ans',
        secure: false,
      },
      checkRequest: checkReq,
    },
  };
}

export function buildPracticeStub(
  asks: readonly PracticeAsk[],
  itemTexts: Readonly<Record<string, string>>,
) {
  const replies: Record<string, StubReply> = {};
  const pagedReplies: Record<string, StubReply> = {};
  for (const a of asks) {
    const checkReq: StubReply['checkRequest'] = ({ input }) => {
      const optBad =
        (a.search_sort && input.sort !== a.search_sort) ||
        (a.list_sort && input.sort !== a.list_sort) ||
        (a.read_order && input.order !== a.read_order) ||
        (a.list_kind && input.kind !== a.list_kind) ||
        (a.group_by && input.group_by !== a.group_by) ||
        (a.limit !== undefined && input.limit !== a.limit) ||
        (a.conversation_id && input.conversation_id !== a.conversation_id) ||
        (a.deep_read !== undefined && input.deep_read !== a.deep_read);
      if (optBad) {
        return 'verb_opt';
      }
      if (!a.filter) {
        return null;
      }
      const act =
        a.expected_first_tool === 'olympus_list'
          ? input
          : ((input.filter ?? {}) as Record<string, unknown>);
      return matchFields(a.filter as Record<string, unknown>, act);
    };
    const b = mkCheckedReply(a.expected_first_tool, a.checks, itemTexts, checkReq, a.paginate);
    if (b.p1 && b.p2) {
      pagedReplies[`${a.id}:`] = b.p1;
      pagedReplies[`${a.id}:p2`] = b.p2;
      pagedReplies[`${a.id}:r2`] = b.p2;
    } else if (b.single) {
      replies[a.id] = b.single;
    }
    if (a.follow_up) {
      const f = a.follow_up;
      const priorCheck = a.checks.find(
        (c) => c.kind === 'ids_exact_set' || c.kind === 'ids_exact_sequence',
      ) as { expected?: readonly string[] } | undefined;
      const priorIds = priorCheck?.expected;
      const fb = mkCheckedReply(f.expected_first_tool, f.checks, itemTexts, ({ input }) => {
        const idsMismatch =
          f.pass_prior_ids &&
          priorIds &&
          JSON.stringify(input.item_ids) !== JSON.stringify(priorIds);
        if (idsMismatch) {
          return 'followup_ids';
        }
        if (!f.filter) {
          return null;
        }
        const act =
          f.expected_first_tool === 'olympus_list'
            ? input
            : ((input.filter ?? {}) as Record<string, unknown>);
        return matchFields(f.filter as Record<string, unknown>, act);
      });
      if (fb.single) {
        replies[`${a.id}:followup`] = fb.single;
      }
    }
  }
  return { replies, pagedReplies };
}
