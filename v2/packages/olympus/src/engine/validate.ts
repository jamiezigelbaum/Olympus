// Schema-driven request validation for /v1/* routes (Named fixes 1-3, Amendments 11, 13, 15).
// Verb and manage schemas plus per-op field rules come directly from the public tool table
// (one description of each input). Small non-tool bodies are schemas as data below,
// evaluated by @cfworker/json-schema (MIT, zero dependencies, Draft-07).

import { type Schema, Validator } from '@cfworker/json-schema';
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
  SignInSecretRequest,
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
  readonly signInSecret: (raw: unknown) => SignInSecretRequest;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function compileSchema<T>(schema: JsonSchema, label: string): (raw: unknown) => T {
  const validator = new Validator(schema as Schema, '7', true);
  return (raw: unknown): T => {
    const res = validator.validate(raw);
    if (!res.valid) {
      const first = res.errors[0];
      const loc =
        first?.instanceLocation && first.instanceLocation !== '#'
          ? `${label}${first.instanceLocation.slice(1).replace(/\//g, '.')}`
          : label;
      throw new EngineApiError(
        'bad_request',
        first ? `${loc}: ${first.error}` : `Invalid ${label}`,
      );
    }
    return raw as T;
  };
}

const str = (minLength?: number): JsonSchema =>
  minLength !== undefined ? { type: 'string', minLength, pattern: '\\S' } : { type: 'string' };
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

const DECIDE_VALIDATOR = compileSchema<DecideApprovalRequest>(
  obj(
    {
      decision: strEnum(['approve', 'deny']),
      channel: strEnum(['openclaw', 'dashboard_touch', 'mcp_elicitation']),
    },
    ['decision', 'channel'],
  ),
  'body',
);
const DELIVERY_ACK_VALIDATOR = compileSchema<DeliveryAckRequest>(
  obj({ status: strEnum(['sent', 'failed']), error: str(), parts_sent: int(0) }, ['status']),
  'body',
);
const INGEST_ENVELOPE_VALIDATOR = compileSchema<IngestEnvelopeBody>(
  obj({ account_id: str(1), source: str(1), part: str(1), batch: {} }, [
    'account_id',
    'source',
    'part',
    'batch',
  ]),
  'body',
);
const UNLOCK_CHALLENGE_VALIDATOR = compileSchema<UnlockChallengeRequest>(
  obj(
    { purpose: strEnum(['register', 'authenticate', 'fresh_touch']), origin: str(1), label: str() },
    ['purpose', 'origin'],
  ),
  'body',
);
const UNLOCK_PASSKEY_VALIDATOR = compileSchema<UnlockVerifyPasskeyRequest>(
  obj({ challenge_id: str(1), response_json: str(1), label: str() }, [
    'challenge_id',
    'response_json',
  ]),
  'body',
);
const UNLOCK_PHRASE_VALIDATOR = compileSchema<UnlockVerifyPhraseRequest>(
  obj({ purpose: strEnum(['setup', 'authenticate', 'fresh_touch']), phrase: str(1) }, [
    'purpose',
    'phrase',
  ]),
  'body',
);
const REDEEM_LINK_VALIDATOR = compileSchema<RedeemOneTimeLinkRequest>(
  obj({ token: str(1) }, ['token']),
  'body',
);
const UNLOCK_REVOKE_VALIDATOR = compileSchema<UnlockRevokeRequest>(obj({ all: bool }), 'body');
const SIGN_IN_SECRET_VALIDATOR = compileSchema<SignInSecretRequest>(
  obj(
    {
      kind: strEnum(['oauth_app']),
      source: str(1),
      client_id: str(1),
      client_secret: str(1),
    },
    ['kind', 'source', 'client_id'],
  ),
  'body',
);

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

  const validateList = compileSchema<VerbListRequest>(
    obj({ input: listInput, turn: TURN_SCHEMA }, ['input', 'turn']),
    'body',
  );
  const validateRead = compileSchema<VerbReadRequest>(
    obj({ input: readInput, turn: TURN_SCHEMA }, ['input', 'turn']),
    'body',
  );
  const validateSearch = compileSchema<VerbSearchRequest>(
    obj({ input: searchInput, turn: TURN_SCHEMA }, ['input', 'turn']),
    'body',
  );
  const validateAnswer = compileSchema<VerbAnswerRequest>(
    obj({ input: answerInput, turn: TURN_SCHEMA }, ['input', 'turn']),
    'body',
  );
  const validateManageReq = compileSchema<ManageRequest>(
    obj({ operation: manageOpSchema, turn: TURN_SCHEMA, call_id: str() }, ['operation', 'turn']),
    'body',
  );
  const validateCheckRead = compileSchema<{
    verb: 'read';
    input: VerbReadRequest['input'];
    turn: TurnFacts;
  }>(
    obj({ verb: strEnum(['read']), input: readInput, turn: TURN_SCHEMA }, [
      'verb',
      'input',
      'turn',
    ]),
    'body',
  );
  const validateCheckAnswer = compileSchema<{
    verb: 'answer';
    input: VerbAnswerRequest['input'];
    turn: TurnFacts;
  }>(
    obj({ verb: strEnum(['answer']), input: answerInput, turn: TURN_SCHEMA }, [
      'verb',
      'input',
      'turn',
    ]),
    'body',
  );
  const validateCheckManage = compileSchema<{
    verb: 'manage';
    operation: ManageOperation;
    turn: TurnFacts;
  }>(
    obj({ verb: strEnum(['manage']), operation: manageOpSchema, turn: TURN_SCHEMA }, [
      'verb',
      'operation',
      'turn',
    ]),
    'body',
  );

  const checkManageOpFields = (op: Record<string, unknown>): ManageOperation => {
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
    verbList: validateList,
    verbRead: validateRead,
    verbSearch: validateSearch,
    verbAnswer: validateAnswer,
    manage(raw) {
      const req = validateManageReq(raw);
      checkManageOpFields(req.operation as unknown as Record<string, unknown>);
      return req;
    },
    approvalCheck(raw) {
      if (!isRecord(raw)) throw new EngineApiError('bad_request', 'body must be an object');
      if (raw.verb === 'read') return validateCheckRead(raw);
      if (raw.verb === 'answer') return validateCheckAnswer(raw);
      if (raw.verb === 'manage') {
        const checked = validateCheckManage(raw);
        checkManageOpFields(checked.operation as unknown as Record<string, unknown>);
        return checked;
      }
      throw new EngineApiError('bad_request', 'verb must be "read", "answer", or "manage"');
    },
    decideApproval: DECIDE_VALIDATOR,
    deliveryAck: DELIVERY_ACK_VALIDATOR,
    ingestEnvelope: INGEST_ENVELOPE_VALIDATOR,
    unlockChallenge: UNLOCK_CHALLENGE_VALIDATOR,
    unlockVerifyPasskey: UNLOCK_PASSKEY_VALIDATOR,
    unlockVerifyPhrase: UNLOCK_PHRASE_VALIDATOR,
    redeemOneTimeLink: REDEEM_LINK_VALIDATOR,
    unlockRevoke: UNLOCK_REVOKE_VALIDATOR,
    signInSecret: SIGN_IN_SECRET_VALIDATOR,
  };
}
