// Local loopback HTTP fake engine speaking v2/packages/olympus/src/engine/api-types.ts.
// Used by L5a SurfaceClient conformance and OpenClaw plugin tests (zero real data).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type {
  ApprovalPromptRef,
  DirectSendHandoff,
  ItemCard,
  ReadItemPayload,
  TurnFacts,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type ApprovalRecord,
  type DecideApprovalRequest,
  type DeliveryAckRequest,
  type EngineReadResult,
  type HealthResponse,
  type ManageRequest,
  type VerbAnswerRequest,
  type VerbListRequest,
  type VerbReadRequest,
  type VerbSearchRequest,
} from '../../src/engine/api-types.ts';

export interface RecordedEngineRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly body: unknown;
}

export interface FakeEngineOptions {
  readonly expectedBearer?: string;
  readonly askMeFirst?: boolean;
  readonly directSendHandoff?: DirectSendHandoff;
  readonly runningPollsBeforeDone?: number;
}

export interface FakeEngineHandle {
  readonly baseUrl: string;
  readonly requests: RecordedEngineRequest[];
  readonly approvals: Map<string, ApprovalRecord>;
  readonly deliveryAcks: { readonly delivery_id: string; readonly ack: DeliveryAckRequest }[];
  setAskMeFirst(enabled: boolean): void;
  setDirectSendHandoff(handoff: DirectSendHandoff | undefined): void;
  setRunningPollsBeforeDone(polls: number): void;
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
  const deliveryAcks: { readonly delivery_id: string; readonly ack: DeliveryAckRequest }[] = [];
  const pollCounts = new Map<string, number>();

  let askMeFirst = options.askMeFirst ?? false;
  let directSendHandoff = options.directSendHandoff;
  let runningPollsBeforeDone = options.runningPollsBeforeDone ?? 0;
  let approvalSeq = 0;

  const hasApproved = (requestHash: string): boolean => {
    for (const rec of approvals.values()) {
      if (rec.request_hash === requestHash && rec.status === 'approved') return true;
    }
    return false;
  };

  const makePendingApproval = (
    kind: ApprovalRecord['kind'],
    requestHash: string,
    summary: string,
  ): ApprovalPromptRef => {
    for (const rec of approvals.values()) {
      if (rec.request_hash === requestHash && rec.status === 'pending') {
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
      metadata: { item_title: 'Lease Clause Draft' },
      created_at: now,
      expires_at: now + 600_000,
      decided_at: null,
    };
    approvals.set(approval_id, record);
    return {
      approval_id,
      approval_url: `http://127.0.0.1/approve/${approval_id}`,
      expires_at: record.expires_at,
      summary: record.summary,
    };
  };

  const server: Server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0]!;
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    const rawBody = method === 'POST' ? await readBody(req) : '';
    const body = rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : undefined;
    requests.push({ method, path, authorization: auth, body });

    if (options.expectedBearer && auth !== `Bearer ${options.expectedBearer}`) {
      sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'Invalid bearer token.' } });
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

    if (method === 'POST' && path.startsWith('/v1/approvals/') && path.endsWith('/decide')) {
      const id = decodeURIComponent(path.slice('/v1/approvals/'.length, -'/decide'.length));
      const existing = approvals.get(id);
      if (!existing) {
        sendJson(res, 404, { ok: false, error: { code: 'not_found', message: 'Approval not found.' } });
        return;
      }
      const reqBody = body as DecideApprovalRequest;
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
      sendJson(res, 200, { acknowledged: true });
      return;
    }

    // Async call_id simulation for verbs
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
        sendJson(res, 200, { status: 'done', kind: reqBody.input.kind ?? 'items', items: [], total_matching: 0, next_cursor: null });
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
        sendJson(res, 200, { status: 'done', items: [], omitted_secure_count: 0 });
        return;
      }
      const reqHash = `read:${JSON.stringify(reqBody.input.item_ids ?? reqBody.input.filter ?? [])}`;
      if (askMeFirst && !hasApproved(reqHash)) {
        const approval_required = makePendingApproval(
          'send_secure',
          reqHash,
          'Read Secure document "Lease Clause Draft" (demo-docs)',
        );
        sendJson(res, 200, {
          status: 'done',
          items: [],
          omitted_secure_count: 1,
          approval_required,
        });
        return;
      }
      const result: { status: 'done' } & EngineReadResult = {
        status: 'done',
        items: reqBody.input.send_to_owner && directSendHandoff ? [] : [SAMPLE_READ_ITEM],
        ...(reqBody.input.filter ? { messages: [], next_cursor: 'cursor-page-2' } : {}),
        ...(reqBody.input.send_to_owner && directSendHandoff ? { direct_send_handoff: directSendHandoff } : {}),
        secure_marker: 'Secure, sent at your request',
        omitted_secure_count: 0,
      };
      sendJson(res, 200, result);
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
      sendJson(res, 200, {
        status: 'done',
        hits: [],
        total_matching: 0,
        facets: { by_source: [], by_year: [], by_person: [] },
        pool_capped: false,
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
      if (
        reqBody.operation.action === 'privacy' &&
        reqBody.operation.op === 'set_item_level' &&
        reqBody.operation.level === 0
      ) {
        const reqHash = `lower:${reqBody.operation.item_id ?? 'unknown'}`;
        if (!hasApproved(reqHash)) {
          const approval_required = makePendingApproval(
            'lower_level',
            reqHash,
            `Lower "Lease Clause Draft" (${reqBody.operation.item_id ?? 'item'}) to Private`,
          );
          sendJson(res, 200, {
            status: 'done',
            action: 'privacy',
            summary: 'Approval required to lower item level.',
            approval_required,
          });
          return;
        }
      }
      sendJson(res, 200, {
        status: 'done',
        action: reqBody.operation.action,
        summary: `Completed ${reqBody.operation.action}.`,
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: { code: 'not_found', message: `Unknown route ${path}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind fake engine');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    requests,
    approvals,
    deliveryAcks,
    setAskMeFirst(enabled) { askMeFirst = enabled; },
    setDirectSendHandoff(handoff) { directSendHandoff = handoff; },
    setRunningPollsBeforeDone(polls) { runningPollsBeforeDone = polls; },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
