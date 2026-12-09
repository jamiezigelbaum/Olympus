// Schema-driven request validation for /v1/* routes (Named fixes 1-3, Amendments 11, 13, 15).
// Verb and manage schemas plus per-op field rules come directly from the public tool table
// (one description of each input). Small non-tool bodies are schemas as data below.

import type { Limits, TurnFacts } from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import {
  createToolTable,
  getToolDefinition,
  type JsonSchema,
  MANAGE_OP_FIELDS,
  type ManageFieldSpec,
} from '../surfaces/tools.ts';
import type {
  ApprovalCheckRequest,
  DecideApprovalRequest,
  DeliveryAckRequest,
  ManageOperation,
  ManageRequest,
  RedeemOneTimeLinkRequest,
  UnlockChallengeRequest,
  UnlockRevokeRequest,
  UnlockVerifyPasskeyRequest,
  UnlockVerifyPhraseRequest,
  VerbAnswerRequest,
  VerbListRequest,
  VerbReadRequest,
  VerbSearchRequest,
} from './api-types.ts';

export interface IngestEnvelopeBody {
  readonly account_id: string;
  readonly source: string;
  readonly part: string;
  readonly batch: unknown;
}

export interface EngineValidators {
  readonly verbList: (raw: unknown) => VerbListRequest;
  readonly verbRead: (raw: unknown) => VerbReadRequest;
  readonly verbSearch: (raw: unknown) => VerbSearchRequest;
  readonly verbAnswer: (raw: unknown) => VerbAnswerRequest;
  readonly manage: (raw: unknown) => ManageRequest;
  readonly approvalCheck: (raw: unknown) => ApprovalCheckRequest;
  readonly decideApproval: (raw: unknown) => DecideApprovalRequest;
  readonly deliveryAck: (raw: unknown) => DeliveryAckRequest;
  readonly ingestEnvelope: (raw: unknown) => IngestEnvelopeBody;
  readonly unlockChallenge: (raw: unknown) => UnlockChallengeRequest;
  readonly unlockVerifyPasskey: (raw: unknown) => UnlockVerifyPasskeyRequest;
  readonly unlockVerifyPhrase: (raw: unknown) => UnlockVerifyPhraseRequest;
  readonly redeemOneTimeLink: (raw: unknown) => RedeemOneTimeLinkRequest;
  readonly unlockRevoke: (raw: unknown) => UnlockRevokeRequest;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Single JSON Schema evaluator seam (Draft-07 subset used by tool and engine schemas). */
function checkSchema(schema: JsonSchema, value: unknown, path: string): string | null {
  if (Array.isArray(schema.oneOf)) {
    let matched = 0;
    for (const variant of schema.oneOf as JsonSchema[]) {
      if (checkSchema(variant, value, path) === null) matched += 1;
    }
    return matched === 1 ? null : `${path} does not match expected schema`;
  }
  const type = schema.type;
  if (type === 'null') return value === null ? null : `${path} must be null`;
  if (type === 'boolean') return typeof value === 'boolean' ? null : `${path} must be a boolean`;
  if (type === 'string') {
    if (typeof value !== 'string') return `${path} must be a string`;
    if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) {
      return `${path} must be non-empty`;
    }
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `${path} must be a finite number`;
    }
  } else if (type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      return `${path} must be an integer`;
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${path} must be >= ${schema.minimum}`;
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) return `${path} must be an array`;
    const itemSchema = schema.items as JsonSchema | undefined;
    if (itemSchema) {
      for (let i = 0; i < value.length; i += 1) {
        const err = checkSchema(itemSchema, value[i], `${path}[${i}]`);
        if (err) return err;
      }
    }
  } else if (type === 'object') {
    if (!isRecord(value)) return `${path} must be an object`;
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
    const required = (schema.required ?? []) as readonly string[];
    for (const key of required) {
      if (!(key in value) || value[key] === undefined) return `${path}.${key} is required`;
    }
    for (const [key, fieldVal] of Object.entries(value)) {
      if (fieldVal === undefined) continue;
      const propSchema = props[key];
      if (!propSchema) {
        if (schema.additionalProperties === false) return `Unexpected field ${path}.${key}`;
        continue;
      }
      const err = checkSchema(propSchema, fieldVal, `${path}.${key}`);
      if (err) return err;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `Invalid ${path}`;
  }
  return null;
}

function assertSchema<T>(schema: JsonSchema, value: unknown, label: string): T {
  const err = checkSchema(schema, value, label);
  if (err) throw new EngineApiError('bad_request', err);
  return value as T;
}

const str = (minLength?: number): JsonSchema =>
  minLength !== undefined ? { type: 'string', minLength } : { type: 'string' };
const bool: JsonSchema = { type: 'boolean' };
const int = (minimum?: number): JsonSchema =>
  minimum !== undefined ? { type: 'integer', minimum } : { type: 'integer' };
const strEnum = (values: readonly string[]): JsonSchema => ({
  type: 'string',
  enum: [...values],
});
const obj = (
  properties: Readonly<Record<string, JsonSchema>>,
  required?: readonly string[],
): JsonSchema => ({
  type: 'object',
  additionalProperties: false,
  ...(required ? { required: [...required] } : {}),
  properties,
});

const TURN_SCHEMA = obj(
  {
    session_id: str(1),
    turn_id: str(1),
    session_kind: strEnum(['owner_dm', 'group', 'channel', 'cron', 'dashboard', 'cli']),
    sender_is_owner: bool,
    scheduled_job: str(),
    supports_direct_send: bool,
    approval_channel: strEnum(['openclaw_card', 'mcp_elicitation', 'approval_page']),
  },
  ['session_id', 'session_kind', 'sender_is_owner', 'supports_direct_send', 'approval_channel'],
);

const DECIDE_SCHEMA = obj(
  {
    decision: strEnum(['approve', 'deny']),
    channel: strEnum(['openclaw', 'dashboard_touch', 'mcp_elicitation']),
  },
  ['decision', 'channel'],
);
const DELIVERY_ACK_SCHEMA = obj(
  { status: strEnum(['sent', 'failed']), error: str(), parts_sent: int(0) },
  ['status'],
);
const INGEST_ENVELOPE_SCHEMA = obj(
  { account_id: str(1), source: str(1), part: str(1), batch: {} },
  ['account_id', 'source', 'part', 'batch'],
);
const UNLOCK_CHALLENGE_SCHEMA = obj(
  { purpose: strEnum(['register', 'authenticate', 'fresh_touch']), origin: str(1), label: str() },
  ['purpose', 'origin'],
);
const UNLOCK_PASSKEY_SCHEMA = obj({ challenge_id: str(1), response_json: str(1), label: str() }, [
  'challenge_id',
  'response_json',
]);
const UNLOCK_PHRASE_SCHEMA = obj(
  { purpose: strEnum(['setup', 'authenticate', 'fresh_touch']), phrase: str(1) },
  ['purpose', 'phrase'],
);
const REDEEM_LINK_SCHEMA = obj({ token: str(1) }, ['token']);
const UNLOCK_REVOKE_SCHEMA = obj({ all: bool });

export function decodePathParam(raw: string, name: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded.trim()) throw new Error('empty');
    return decoded;
  } catch {
    throw new EngineApiError('bad_request', `Invalid path parameter "${name}"`);
  }
}

export function createEngineValidators(limits: Limits): EngineValidators {
  const tools = createToolTable({ limits });
  const schemaOf = (name: string): JsonSchema => getToolDefinition(name, tools)!.inputSchema;

  const listInput = schemaOf('olympus_list');
  const readInput = schemaOf('olympus_read');
  const searchInput = schemaOf('olympus_search');
  const answerInput = schemaOf('olympus_answer');
  const rawManage = schemaOf('olympus_manage');
  const manageProps = { ...(rawManage.properties as Record<string, JsonSchema>) };
  delete manageProps.call_id;
  const manageOpSchema: JsonSchema = { ...rawManage, properties: manageProps };

  const verbListReq = obj({ input: listInput, turn: TURN_SCHEMA }, ['input', 'turn']);
  const verbReadReq = obj({ input: readInput, turn: TURN_SCHEMA }, ['input', 'turn']);
  const verbSearchReq = obj({ input: searchInput, turn: TURN_SCHEMA }, ['input', 'turn']);
  const verbAnswerReq = obj({ input: answerInput, turn: TURN_SCHEMA }, ['input', 'turn']);
  const manageReq = obj({ operation: manageOpSchema, turn: TURN_SCHEMA, call_id: str() }, [
    'operation',
    'turn',
  ]);
  const checkReadReq = obj({ verb: strEnum(['read']), input: readInput, turn: TURN_SCHEMA }, [
    'verb',
    'input',
    'turn',
  ]);
  const checkAnswerReq = obj({ verb: strEnum(['answer']), input: answerInput, turn: TURN_SCHEMA }, [
    'verb',
    'input',
    'turn',
  ]);
  const checkManageReq = obj(
    { verb: strEnum(['manage']), operation: manageOpSchema, turn: TURN_SCHEMA },
    ['verb', 'operation', 'turn'],
  );

  const validateManageOperation = (raw: unknown): ManageOperation => {
    const op = assertSchema<Record<string, unknown>>(manageOpSchema, raw, 'operation');
    const action = op.action as keyof typeof MANAGE_OP_FIELDS;
    const actionSpec = MANAGE_OP_FIELDS[action];
    let fields: ManageFieldSpec;
    if (actionSpec.requiresOp) {
      const ops = actionSpec.ops as Readonly<Record<string, ManageFieldSpec>>;
      if (typeof op.op !== 'string' || !(op.op in ops)) {
        const validOps = Object.keys(ops).join(', ');
        throw new EngineApiError(
          'bad_request',
          `Action "${action}" requires a valid op (${validOps})`,
        );
      }
      fields = ops[op.op]!;
    } else {
      if (op.op !== undefined) {
        throw new EngineApiError('bad_request', `Field "op" is not allowed for action "${action}"`);
      }
      fields = actionSpec.fields;
    }
    const allowed = new Set(fields.allowed);
    for (const key of Object.keys(op)) {
      if (key === 'action' || key === 'op' || op[key] === undefined) continue;
      if (!allowed.has(key)) {
        const list = fields.allowed.length > 0 ? fields.allowed.join(', ') : 'none';
        throw new EngineApiError(
          'bad_request',
          `Field "${key}" is not allowed here; allowed fields: ${list}`,
        );
      }
    }
    for (const req of fields.required) {
      if (!(req in op) || op[req] === undefined) {
        throw new EngineApiError('bad_request', `Missing required field "${req}"`);
      }
    }
    for (const pair of fields.targetPairs ?? []) {
      const hasName = op[pair.name] !== undefined;
      const hasId = op[pair.id] !== undefined;
      if (hasName && hasId) {
        throw new EngineApiError('bad_request', `Provide "${pair.name}" or "${pair.id}", not both`);
      }
      if (pair.required && !hasName && !hasId) {
        throw new EngineApiError(
          'bad_request',
          `Missing required field "${pair.name}" or "${pair.id}"`,
        );
      }
    }
    return op as unknown as ManageOperation;
  };

  return {
    verbList: (raw) => assertSchema<VerbListRequest>(verbListReq, raw, 'body'),
    verbRead: (raw) => assertSchema<VerbReadRequest>(verbReadReq, raw, 'body'),
    verbSearch: (raw) => assertSchema<VerbSearchRequest>(verbSearchReq, raw, 'body'),
    verbAnswer: (raw) => assertSchema<VerbAnswerRequest>(verbAnswerReq, raw, 'body'),
    manage(raw) {
      const req = assertSchema<ManageRequest>(manageReq, raw, 'body');
      validateManageOperation(req.operation);
      return req;
    },
    approvalCheck(raw) {
      if (!isRecord(raw)) throw new EngineApiError('bad_request', 'body must be an object');
      if (raw.verb === 'read') {
        return assertSchema<{ verb: 'read'; input: VerbReadRequest['input']; turn: TurnFacts }>(
          checkReadReq,
          raw,
          'body',
        );
      }
      if (raw.verb === 'answer') {
        return assertSchema<{ verb: 'answer'; input: VerbAnswerRequest['input']; turn: TurnFacts }>(
          checkAnswerReq,
          raw,
          'body',
        );
      }
      if (raw.verb === 'manage') {
        const checked = assertSchema<{
          verb: 'manage';
          operation: ManageOperation;
          turn: TurnFacts;
        }>(checkManageReq, raw, 'body');
        validateManageOperation(checked.operation);
        return checked;
      }
      throw new EngineApiError('bad_request', 'verb must be "read", "answer", or "manage"');
    },
    decideApproval: (raw) => assertSchema<DecideApprovalRequest>(DECIDE_SCHEMA, raw, 'body'),
    deliveryAck: (raw) => assertSchema<DeliveryAckRequest>(DELIVERY_ACK_SCHEMA, raw, 'body'),
    ingestEnvelope: (raw) => assertSchema<IngestEnvelopeBody>(INGEST_ENVELOPE_SCHEMA, raw, 'body'),
    unlockChallenge: (raw) =>
      assertSchema<UnlockChallengeRequest>(UNLOCK_CHALLENGE_SCHEMA, raw, 'body'),
    unlockVerifyPasskey: (raw) =>
      assertSchema<UnlockVerifyPasskeyRequest>(UNLOCK_PASSKEY_SCHEMA, raw, 'body'),
    unlockVerifyPhrase: (raw) =>
      assertSchema<UnlockVerifyPhraseRequest>(UNLOCK_PHRASE_SCHEMA, raw, 'body'),
    redeemOneTimeLink: (raw) =>
      assertSchema<RedeemOneTimeLinkRequest>(REDEEM_LINK_SCHEMA, raw, 'body'),
    unlockRevoke: (raw) => assertSchema<UnlockRevokeRequest>(UNLOCK_REVOKE_SCHEMA, raw, 'body'),
  };
}
