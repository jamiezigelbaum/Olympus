// Local loopback HTTP fake engine speaking v2/packages/olympus/src/engine/api-types.ts.
// Used by L5a SurfaceClient conformance and OpenClaw plugin tests (zero real data).

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  mergeLimitsOverrides,
  type ApprovalDecisionChannel,
  type ApprovalPromptRef,
  type DirectSendHandoff,
  type ItemCard,
  type LimitName,
  type ReadItemPayload,
  type ReadResult,
  type SearchHit,
  type TurnFacts,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ApprovalCheckRequest,
  type ApprovalCheckResponse,
  type ApprovalRecord,
  type DecideApprovalRequest,
  type DeliveryAckRequest,
  type EngineReadResult,
  type HealthResponse,
  type LimitsResponse,
  type ManageRequest,
  type StatusResponse,
  type VerbAnswerRequest,
  type VerbListRequest,
  type VerbReadRequest,
  type VerbSearchRequest,
} from '../../src/engine/api-types.ts';

export const APPROVAL_CHECK_PATH = ENGINE_V1_ROUTES.approvalCheck;
export const NON_OWNER_READ_REFUSAL = { items: [], omitted_secure_count: 0 };

function sortObjectKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

function requestHash(request: ApprovalCheckRequest): string {
  const shape = request.verb === 'manage' ? request.operation : request.input;
  const { call_id: _continuation, ...input } = shape as typeof shape & { call_id?: string };
  return createHash('sha256')
    .update(JSON.stringify([request.verb, input], sortObjectKeys))
    .digest('hex');
}

export interface RecordedEngineRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly body: unknown;
}

export interface FakeEngineOptions {
  readonly port?: number;
  readonly reply?: (
    request: RecordedEngineRequest,
    response: ServerResponse,
  ) => boolean | Promise<boolean>;
  readonly expectedBearer?: string;
  readonly askMeFirst?: boolean;
  readonly approvalChannels?: readonly ApprovalDecisionChannel[];
  readonly directSendHandoff?: DirectSendHandoff;
  readonly runningPollsBeforeDone?: number;
  readonly limitOverrides?: Partial<Record<LimitName, number>>;
  readonly failDeliveryAck?: boolean;
  readonly deliveryAckErrorMessage?: string;
  readonly standingJobGrants?: readonly {
    readonly job_id: string;
    readonly instructions_hash: string;
  }[];
  readonly searchHits?: readonly (SearchHit & {
    readonly content_withheld?: boolean;
    readonly tier?: number;
  })[];
  readonly searchCandidates?: readonly {
    readonly kind: string;
    readonly id: string;
    readonly title: string;
  }[];
  readonly redirectTarget?: string;
}

export interface FakeEngineHandle {
  readonly baseUrl: string;
  readonly requests: RecordedEngineRequest[];
  readonly approvals: Map<string, ApprovalRecord>;
  readonly deliveryAcks: { readonly delivery_id: string; readonly ack: DeliveryAckRequest }[];
  readonly appliedMutations: ManageRequest[];
  setAskMeFirst(enabled: boolean): void;
  setDirectSendHandoff(handoff: DirectSendHandoff | undefined): void;
  setRunningPollsBeforeDone(polls: number): void;
  setFailDeliveryAck(fail: boolean): void;
  setStandingJobGrants(
    grants: readonly { readonly job_id: string; readonly instructions_hash: string }[],
  ): void;
  setRedirectTarget(target: string | undefined): void;
  seedApproval(record: ApprovalRecord): void;
  close(): Promise<void>;
}

const SAMPLE_CARD: ItemCard = {
  item_id: 'item-1',
  source: 'demo-mail',
  part: 'inbox',
  account_id: 'acct-1',
  media_kind: 'email',
  message_kind: 'message',
  title: 'Quarterly Notes',
  parent_item_id: null,
  parent_title: null,
  attachment_count: 1,
  sender: {
    person_id: 'p-1',
    identity_id: 'id-1',
    is_from_me: false,
    display_name: 'Nadia Okafor',
    name_source: 'contact',
  },
  conversation_id: 'conv-1',
  conversation_title: 'Project Thread',
  folder_names: ['Archive'],
  canonical_url: null,
  authored_at: 1_760_000_000_000,
  saved_at: 1_760_000_000_000,
  saved_at_estimated: false,
  secure: false,
  tier_source: 'judge',
  extract_status: 'ready',
  preview: 'Synthetic preview text.',
};

const SAMPLE_READ_ITEM: ReadItemPayload = {
  item_id: 'item-secure-1',
  source: 'demo-docs',
  part: 'files',
  media_kind: 'document',
  title: 'Lease Clause Draft',
  parent_item_id: 'item-parent-1',
  parent_title: 'Lease Email',
  attachments: [
    {
      item_id: 'item-att-1',
      title: 'addendum.pdf',
      media_kind: 'document',
      extract_status: 'ready',
      secure: true,
    },
  ],
  sender: null,
  authored_at: 1_760_000_000_000,
  saved_at: 1_760_000_000_000,
  canonical_url: null,
  secure: true,
  verbatim: true,
  text: 'Synthetic verbatim clause text for tests.',
  start_char: 0,
  end_char: 41,
  total_chars: 41,
  heading: 'Section 1',
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function isNonOwnerCaller(turn: TurnFacts | undefined): boolean {
  if (!turn) return true;
  if (turn.session_kind === 'group' || turn.session_kind === 'channel') return true;
  if (turn.session_kind === 'owner_dm' && !turn.sender_is_owner) return true;
  return false;
}

export async function startFakeEngine(options: FakeEngineOptions = {}): Promise<FakeEngineHandle> {
  const requests: RecordedEngineRequest[] = [];
  const approvals = new Map<string, ApprovalRecord>();
  const approvalCallers = new Map<string, string>();
  const consumed = new Set<string>();
  const deliveryAcks: { readonly delivery_id: string; readonly ack: DeliveryAckRequest }[] = [];
  const appliedMutations: ManageRequest[] = [];
  const pollCounts = new Map<string, number>();

  const approvalChannels = options.approvalChannels ?? ['openclaw'];
  let askMeFirst = options.askMeFirst ?? false;
  let directSendHandoff = options.directSendHandoff;
  const pendingDeliveries = new Map<string, { result: ReadResult; chars: number; parts: number }>();
  let runningPollsBeforeDone = options.runningPollsBeforeDone ?? 0;
  let failDeliveryAck = options.failDeliveryAck ?? false;
  let standingJobGrants = [...(options.standingJobGrants ?? [])];
  let redirectTarget = options.redirectTarget;
  let approvalSeq = 0;

  const resolvedLimits = mergeLimitsOverrides(options.limitOverrides ?? {});

  const hasApproved = (requestHash: string): boolean => {
    for (const rec of approvals.values()) {
      if (rec.request_hash === requestHash && rec.status === 'approved') return true;
    }
    return false;
  };

  const hasStandingJobGrant = (turn: TurnFacts | undefined): boolean => {
    const job = turn?.scheduled_job;
    if (!job) return false;
    return standingJobGrants.some(
      (g) => g.job_id === job.job_id && g.instructions_hash === job.instructions_hash,
    );
  };

  const makePendingApproval = (
    kind: ApprovalRecord['kind'],
    requestHash: string,
    summary: string,
    metadata: Readonly<Record<string, unknown>>,
    caller?: string,
  ): ApprovalPromptRef => {
    for (const rec of approvals.values()) {
      if (
        rec.request_hash === requestHash &&
        rec.status === 'pending' &&
        rec.expires_at > Date.now() &&
        approvalCallers.get(rec.approval_id) === caller
      ) {
        return {
          approval_id: rec.approval_id,
          approval_url: `http://127.0.0.1/approve/${rec.approval_id}`,
          expires_at: rec.expires_at,
          summary: rec.summary,
        };
      }
    }
    approvalSeq += 1;
    const approval_id = `apr-${approvalSeq}`;
    const now = Date.now();
    const record: ApprovalRecord = {
      approval_id,
      kind,
      status: 'pending',
      request_hash: requestHash,
      caller_label: 'openclaw',
      summary,
      metadata,
      created_at: now,
      expires_at: now + resolvedLimits.values.APPROVAL_EXPIRY_MS,
      decided_at: null,
    };
    approvals.set(approval_id, record);
    if (caller !== undefined) approvalCallers.set(approval_id, caller);
    return {
      approval_id,
      approval_url: `http://127.0.0.1/approve/${approval_id}`,
      expires_at: record.expires_at,
      summary: record.summary,
    };
  };

  function approvalForCall(
    request: ApprovalCheckRequest,
    authorization: string | undefined,
    consume: boolean,
  ): ApprovalPromptRef | undefined {
    if (!request.turn.sender_is_owner || request.turn.session_kind !== 'owner_dm') return;
    if (request.verb === 'answer') return;
    const lowering =
      request.verb === 'manage' &&
      request.operation.action === 'privacy' &&
      request.operation.op === 'set_item_level' &&
      request.operation.level === 0;
    if (!lowering && (request.verb !== 'read' || !askMeFirst)) return;

    const hash = requestHash(request);
    const caller = JSON.stringify([authorization, request.turn.session_id]);
    const approved = [...approvals.values()].find(
      (record) =>
        record.request_hash === hash &&
        record.status === 'approved' &&
        record.expires_at > Date.now() &&
        approvalCallers.get(record.approval_id) === caller &&
        !consumed.has(record.approval_id),
    );
    if (approved) {
      if (consume) consumed.add(approved.approval_id);
      return;
    }
    const subject =
      request.verb === 'read'
        ? (request.input.item_ids?.join(', ') ?? 'filtered items')
        : 'item level';
    return makePendingApproval(
      lowering ? 'lower_level' : 'send_secure',
      hash,
      `Owner approval for ${subject}`,
      {},
      caller,
    );
  }

  const server: Server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0]!;
    const auth =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    const rawBody = method === 'POST' ? await readBody(req) : '';
    const body = rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : undefined;
    const request = { method, path, authorization: auth, body };
    requests.push(request);
    if (await options.reply?.(request, res)) return;

    if (redirectTarget) {
      res.statusCode = 302;
      res.setHeader('Location', redirectTarget);
      res.end();
      return;
    }

    if (options.expectedBearer && auth !== `Bearer ${options.expectedBearer}`) {
      sendJson(res, 401, {
        ok: false,
        error: { code: 'unauthorized', message: 'Invalid bearer token.' },
      });
      return;
    }

    if (method === 'GET' && path === ENGINE_V1_ROUTES.health) {
      const payload: HealthResponse = {
        status: 'ok',
        ready_for_reads: true,
        engine_version: '2.0.0-test',
        uptime_ms: 1000,
        pid: process.pid,
        started_at: Date.now(),
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === ENGINE_V1_ROUTES.limits) {
      const payload: LimitsResponse = {
        engine_version: '2.0.0-test',
        limits: resolvedLimits.entries,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === ENGINE_V1_ROUTES.status) {
      const payload: StatusResponse = {
        engine_version: '2.0.0-test',
        uptime_ms: 1000,
        summary_line: 'All sources healthy.',
        sources: [],
        needs_you: [],
        in_progress: {
          extracting: 0,
          judging: 0,
          embedding: 0,
          downloading_models: 0,
          estimated_remaining_ms: null,
        },
        spending: [],
        models: [],
        limits: resolvedLimits.entries,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === APPROVAL_CHECK_PATH) {
      const approval = approvalForCall(body as ApprovalCheckRequest, auth, false);
      const response: ApprovalCheckResponse = approval ? { approval_required: approval } : {};
      sendJson(res, 200, response);
      return;
    }

    if (method === 'GET' && path === ENGINE_V1_ROUTES.approvals) {
      sendJson(res, 200, { approvals: [...approvals.values()] });
      return;
    }

    if (method === 'POST' && path.startsWith('/v1/approvals/') && path.endsWith('/decide')) {
      const id = decodeURIComponent(path.slice('/v1/approvals/'.length, -'/decide'.length));
      const existing = approvals.get(id);
      if (!existing) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'not_found', message: 'Approval not found.' },
        });
        return;
      }
      const reqBody = body as DecideApprovalRequest;
      if (!approvalChannels.includes(reqBody.channel)) {
        sendJson(res, 403, {
          ok: false,
          error: {
            code: 'forbidden',
            message: 'Approval channel is not registered for this token.',
          },
        });
        return;
      }
      const updated: ApprovalRecord = {
        ...existing,
        status: reqBody.decision === 'approve' ? 'approved' : 'denied',
        decided_at: Date.now(),
        decided_by: reqBody.channel,
      };
      approvals.set(id, updated);
      sendJson(res, 200, { approval: updated });
      return;
    }

    if (method === 'POST' && path.startsWith('/v1/delivery/') && path.endsWith('/ack')) {
      const delivery_id = decodeURIComponent(path.slice('/v1/delivery/'.length, -'/ack'.length));
      deliveryAcks.push({ delivery_id, ack: body as DeliveryAckRequest });
      if (failDeliveryAck) {
        sendJson(res, 500, {
          ok: false,
          error: {
            code: 'internal_error',
            message: options.deliveryAckErrorMessage ?? 'Delivery ack store unavailable.',
          },
        });
        return;
      }
      const pending = pendingDeliveries.get(delivery_id);
      if (!pending) {
        sendJson(res, 404, { error: { code: 'not_found', message: 'Unknown fixture delivery' } });
        return;
      }
      pendingDeliveries.delete(delivery_id);
      const ack = body as DeliveryAckRequest;
      const result: ReadResult =
        ack.status === 'sent'
          ? {
              ...pending.result,
              items: pending.result.items.map((row) => ({
                ...row,
                omitted_reason: 'sent_to_owner',
              })),
              direct_send: { sent: true, chars: pending.chars, parts: pending.parts },
            }
          : pending.result;
      sendJson(res, 200, { acknowledged: true, result });
      return;
    }

    if (method === 'POST' && (path.startsWith('/v1/verbs/') || path === ENGINE_V1_ROUTES.manage)) {
      const payload = body as { input?: { call_id?: string }; call_id?: string };
      const incomingCallId = payload.input?.call_id ?? payload.call_id;
      if (runningPollsBeforeDone > 0) {
        const key = incomingCallId ?? `call-${path}-${requests.length}`;
        const seen = pollCounts.get(key) ?? 0;
        if (seen < runningPollsBeforeDone) {
          pollCounts.set(key, seen + 1);
          sendJson(res, 200, { status: 'running', call_id: key, stage: 'working' });
          return;
        }
      }
    }

    if (method === 'POST' && path === ENGINE_V1_ROUTES.verbList) {
      const reqBody = body as VerbListRequest;
      if (isNonOwnerCaller(reqBody.turn)) {
        sendJson(res, 200, {
          status: 'done',
          kind: reqBody.input.kind ?? 'items',
          items: [],
          total_matching: 0,
          next_cursor: null,
        });
        return;
      }
      sendJson(res, 200, {
        status: 'done',
        kind: reqBody.input.kind ?? 'items',
        items: [SAMPLE_CARD],
        total_matching: 1,
        next_cursor: null,
      });
      return;
    }

    if (method === 'POST' && path === ENGINE_V1_ROUTES.verbRead) {
      const reqBody = body as VerbReadRequest;
      if (isNonOwnerCaller(reqBody.turn)) {
        sendJson(res, 200, { status: 'done', ...NON_OWNER_READ_REFUSAL });
        return;
      }
      const isJobTurn =
        reqBody.turn.session_kind === 'cron' || reqBody.turn.session_kind === 'heartbeat';
      if (isJobTurn && !hasStandingJobGrant(reqBody.turn)) {
        const jobHash = `job:${reqBody.turn.scheduled_job?.job_id ?? 'none'}:${reqBody.turn.scheduled_job?.instructions_hash ?? 'none'}`;
        if (!hasApproved(jobHash)) {
          const approval_required = makePendingApproval(
            'scheduled_job_grant',
            jobHash,
            'Scheduled job requires standing owner approval for Secure content',
            { tool_name: 'olympus_read', item_ids: reqBody.input.item_ids ?? [] },
          );
          sendJson(res, 200, {
            status: 'done',
            items: [],
            omitted_secure_count: 1,
            approval_required,
          });
          return;
        }
      }
      const approval_required = approvalForCall({ verb: 'read', ...reqBody }, auth, true);
      if (approval_required) {
        sendJson(res, 200, {
          status: 'done',
          items: [],
          omitted_secure_count: 1,
          approval_required,
        });
        return;
      }
      const handoff = reqBody.input.send_to_owner ? directSendHandoff : undefined;
      const itemId = reqBody.input.item_ids?.[0] ?? SAMPLE_READ_ITEM.item_id;
      const row = { ...SAMPLE_READ_ITEM, item_id: itemId };
      const result: ReadResult = {
        items: [
          handoff
            ? { ...row, text: null, heading: null, omitted_reason: 'send_not_confirmed' }
            : { ...row, text: `Synthetic verbatim text for ${itemId}.` },
        ],
        ...(reqBody.input.filter ? { messages: [], next_cursor: 'cursor-page-2' } : {}),
        secure_marker: 'Confidential, sent at your request',
        omitted_secure_count: 0,
      };
      if (handoff) {
        const parts = handoff.attachment ? 1 : handoff.parts.length;
        const chars =
          handoff.attachment?.content.length ??
          handoff.parts.reduce((sum, part) => sum + part.text.length, 0);
        pendingDeliveries.set(handoff.delivery_id, { result, chars, parts });
      }
      const wire: { status: 'done' } & EngineReadResult = {
        status: 'done',
        ...result,
        ...(handoff ? { direct_send_handoff: handoff } : {}),
      };
      sendJson(res, 200, wire);
      return;
    }

    if (method === 'POST' && path === ENGINE_V1_ROUTES.verbSearch) {
      const reqBody = body as VerbSearchRequest;
      if (isNonOwnerCaller(reqBody.turn)) {
        sendJson(res, 200, {
          status: 'done',
          hits: [],
          total_matching: 0,
          facets: { by_source: [], by_year: [], by_person: [] },
          pool_capped: false,
        });
        return;
      }
      const hits = options.searchHits ?? [];
      sendJson(res, 200, {
        status: 'done',
        hits,
        total_matching: hits.length,
        facets: { by_source: [], by_year: [], by_person: [] },
        pool_capped: false,
        ...(options.searchCandidates ? { candidates: options.searchCandidates } : {}),
      });
      return;
    }

    if (method === 'POST' && path === ENGINE_V1_ROUTES.verbAnswer) {
      const reqBody = body as VerbAnswerRequest;
      sendJson(res, 200, {
        status: 'done',
        answer: isNonOwnerCaller(reqBody.turn) ? '' : 'Synthetic cited answer.',
        citations: [],
        coverage: {
          searched_sources: [],
          items_considered: 0,
          pending_extract_count: 0,
          pending_judge_count: 0,
          parked_failure_count: 0,
          unreadable_count: 0,
          partial_extract_count: 0,
          stale_accounts: [],
        },
        model_used: 'synthetic-model',
        secure: false,
      });
      return;
    }

    if (method === 'POST' && path === ENGINE_V1_ROUTES.manage) {
      const reqBody = body as ManageRequest;
      const approval_required = approvalForCall({ verb: 'manage', ...reqBody }, auth, true);
      if (approval_required) {
        sendJson(res, 200, {
          status: 'done',
          action: reqBody.operation.action,
          summary: 'Approval required to lower item level.',
          approval_required,
        });
        return;
      }
      appliedMutations.push(reqBody);
      sendJson(res, 200, {
        status: 'done',
        action: reqBody.operation.action,
        summary: `Completed ${reqBody.operation.action}.`,
      });
      return;
    }

    sendJson(res, 404, {
      ok: false,
      error: { code: 'not_found', message: `Unknown route ${path}` },
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind fake engine');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    requests,
    approvals,
    deliveryAcks,
    appliedMutations,
    setAskMeFirst(enabled) {
      askMeFirst = enabled;
    },
    setDirectSendHandoff(handoff) {
      directSendHandoff = handoff;
    },
    setRunningPollsBeforeDone(polls) {
      runningPollsBeforeDone = polls;
    },
    setFailDeliveryAck(fail) {
      failDeliveryAck = fail;
    },
    setStandingJobGrants(grants) {
      standingJobGrants = [...grants];
    },
    setRedirectTarget(target) {
      redirectTarget = target;
    },
    seedApproval(record) {
      approvals.set(record.approval_id, record);
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
