// Schema-driven request validation for /v1/* routes (Named fixes 1-3, Amendments 11, 13, 15).
// Verb and manage schemas plus per-op field rules come directly from the public tool table
// (one description of each input). Small non-tool bodies are schemas as data below,
// evaluated by @cfworker/json-schema (MIT, zero dependencies, Draft-07).

import { type Schema, Validator } from '@cfworker/json-schema';
import type { Limits } from '@olympus/memory-core';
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
  IssueTokenRequest,
  ItemOriginalRequest,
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
  readonly itemOriginal: (raw: unknown) => ItemOriginalRequest;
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
  readonly issueToken: (raw: unknown) => IssueTokenRequest;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function compileSchema<T>(schema: JsonSchema, label: string): (raw: unknown) => T {
  const validator = new Validator(schema as Schema, '7', true);
  return (raw: unknown): T => {
    const res = validator.validate(raw);
    if (!res.valid) {
      let specific = res.errors[0];
      for (const err of res.errors) {
        const curLen = specific?.instanceLocation?.length ?? 0;
        const nextLen = err.instanceLocation?.length ?? 0;
        if (nextLen >= curLen) specific = err;
      }
      const loc =
        specific?.instanceLocation && specific.instanceLocation !== '#'
          ? `${label}${specific.instanceLocation.slice(1).replace(/\//g, '.')}`
          : label;
      throw new EngineApiError(
        'bad_request',
        specific ? `${loc}: ${specific.error}` : `Invalid ${label}`,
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

const bodyValidator = <T>(
  properties: Readonly<Record<string, JsonSchema>>,
  required?: readonly string[],
): ((raw: unknown) => T) => compileSchema<T>(obj(properties, required), 'body');

const SCHEDULED_JOB_SCHEMA: JsonSchema = {
  oneOf: [
    { type: 'null' },
    obj(
      {
        job_id: str(1),
        instructions_hash: str(1),
      },
      ['job_id', 'instructions_hash'],
    ),
  ],
};

const TURN_SCHEMA = obj(
  {
    session_id: str(1),
    turn_id: str(1),
    session_kind: strEnum([
      'owner_dm',
      'group',
      'channel',
      'cron',
      'subagent',
      'acp',
      'hook',
      'heartbeat',
      'local_mcp',
      'cli',
      'dashboard',
    ]),
    sender_is_owner: bool,
    scheduled_job: SCHEDULED_JOB_SCHEMA,
    supports_direct_send: bool,
    approval_channel: strEnum(['openclaw_card', 'mcp_elicitation', 'approval_page']),
  },
  ['session_id', 'session_kind', 'sender_is_owner', 'supports_direct_send', 'approval_channel'],
);

const ITEM_ORIGINAL_VALIDATOR = bodyValidator<ItemOriginalRequest>({ turn: TURN_SCHEMA }, ['turn']);
const DECIDE_VALIDATOR = bodyValidator<DecideApprovalRequest>(
  {
    decision: strEnum(['approve', 'deny']),
    channel: strEnum(['openclaw', 'dashboard_touch', 'mcp_elicitation']),
    turn: TURN_SCHEMA,
  },
  ['decision', 'channel'],
);
const DELIVERY_ACK_VALIDATOR = bodyValidator<DeliveryAckRequest>(
  { status: strEnum(['sent', 'failed']), error: str(), parts_sent: int(0), turn: TURN_SCHEMA },
  ['status'],
);
const INGEST_ENVELOPE_VALIDATOR = bodyValidator<IngestEnvelopeBody>(
  { account_id: str(1), source: str(1), part: str(1), batch: {} },
  ['account_id', 'source', 'part', 'batch'],
);
const UNLOCK_CHALLENGE_VALIDATOR = bodyValidator<UnlockChallengeRequest>(
  { purpose: strEnum(['register', 'authenticate', 'fresh_touch']), origin: str(1), label: str() },
  ['purpose', 'origin'],
);
const UNLOCK_PASSKEY_VALIDATOR = bodyValidator<UnlockVerifyPasskeyRequest>(
  { challenge_id: str(1), response_json: str(1), label: str() },
  ['challenge_id', 'response_json'],
);
const UNLOCK_PHRASE_VALIDATOR = bodyValidator<UnlockVerifyPhraseRequest>(
  { purpose: strEnum(['setup', 'authenticate', 'fresh_touch']), phrase: str(1) },
  ['purpose', 'phrase'],
);
const REDEEM_LINK_VALIDATOR = bodyValidator<RedeemOneTimeLinkRequest>({ token: str(1) }, ['token']);
const UNLOCK_REVOKE_VALIDATOR = bodyValidator<UnlockRevokeRequest>({ all: bool });
const ISSUE_TOKEN_VALIDATOR = bodyValidator<IssueTokenRequest>(
  {
    surface: strEnum(['mcp', 'openclaw', 'relay']),
    label: str(1),
    is_secure_model_agent: bool,
  },
  ['surface', 'label'],
);
const SIGN_IN_OAUTH_APP_VALIDATOR = bodyValidator<
  Extract<SignInSecretRequest, { readonly kind: 'oauth_app' }>
>(
  {
    kind: strEnum(['oauth_app']),
    source: str(1),
    client_id: str(1),
    client_secret: str(1),
  },
  ['kind', 'source', 'client_id'],
);
const SIGN_IN_API_KEY_VALIDATOR = bodyValidator<
  Extract<SignInSecretRequest, { readonly kind: 'api_key' }>
>(
  {
    kind: strEnum(['api_key']),
    source: str(1),
    api_key: str(1),
    display_name: str(1),
    account_id: str(1),
  },
  ['kind', 'source', 'api_key'],
);
const SIGN_IN_MODEL_KEY_VALIDATOR = bodyValidator<
  Extract<SignInSecretRequest, { readonly kind: 'model_provider_key' }>
>(
  {
    kind: strEnum(['model_provider_key']),
    provider: str(1),
    api_key: str(0),
  },
  ['kind', 'provider', 'api_key'],
);
const SIGN_IN_MODEL_PREF_VALIDATOR = bodyValidator<
  Extract<SignInSecretRequest, { readonly kind: 'model_preference' }>
>(
  {
    kind: strEnum(['model_preference']),
    local_first: bool,
  },
  ['kind', 'local_first'],
);
const SIGN_IN_SECRET_VALIDATOR = (raw: unknown): SignInSecretRequest => {
  if (!isRecord(raw)) throw new EngineApiError('bad_request', 'body must be an object');
  if (raw.kind === 'api_key') return SIGN_IN_API_KEY_VALIDATOR(raw);
  if (raw.kind === 'model_provider_key') return SIGN_IN_MODEL_KEY_VALIDATOR(raw);
  if (raw.kind === 'model_preference') return SIGN_IN_MODEL_PREF_VALIDATOR(raw);
  return SIGN_IN_OAUTH_APP_VALIDATOR(raw);
};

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

  const readInput = schemaOf('olympus_read');
  const answerInput = schemaOf('olympus_answer');
  const rawManage = schemaOf('olympus_manage');
  const manageProps = { ...(rawManage.properties as Record<string, JsonSchema>) };
  delete manageProps.call_id;
  const manageOpSchema: JsonSchema = { ...rawManage, properties: manageProps };

  const verbReq = <T>(input: JsonSchema) =>
    bodyValidator<T>({ input, turn: TURN_SCHEMA }, ['input', 'turn']);
  const checkReq = <V extends ApprovalCheckRequest['verb']>(
    verb: V,
    field: 'input' | 'operation',
    schema: JsonSchema,
  ) =>
    bodyValidator<Extract<ApprovalCheckRequest, { verb: V }>>(
      { verb: strEnum([verb]), [field]: schema, turn: TURN_SCHEMA },
      ['verb', field, 'turn'],
    );

  const validateList = verbReq<VerbListRequest>(schemaOf('olympus_list'));
  const validateRead = verbReq<VerbReadRequest>(readInput);
  const validateSearch = verbReq<VerbSearchRequest>(schemaOf('olympus_search'));
  const validateAnswer = verbReq<VerbAnswerRequest>(answerInput);
  const validateManageReq = bodyValidator<ManageRequest>(
    { operation: manageOpSchema, turn: TURN_SCHEMA, call_id: str() },
    ['operation', 'turn'],
  );
  const validateCheckRead = checkReq('read', 'input', readInput);
  const validateCheckAnswer = checkReq('answer', 'input', answerInput);
  const validateCheckManage = checkReq('manage', 'operation', manageOpSchema);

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
    itemOriginal: ITEM_ORIGINAL_VALIDATOR,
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
    issueToken: ISSUE_TOKEN_VALIDATOR,
  };
}
