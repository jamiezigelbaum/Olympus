// L0 unit tests for Amendment 46 parts 1, 2, 3, and 5 in @olympus/memory-core.

import { describe, expect, test } from '../../../testkit.ts';
import { QUEUE_CONTRACT_METHODS } from '../conformance/no-side-doors.ts';
import {
  DEFAULT_LIMITS,
  mergeLimitsOverrides,
  type Connector,
  type ConnectorContext,
  type DirectSendHandoff,
  type FormattedMessage,
  type LimitsResponse,
  type OmittedReason,
  type Queue,
  type ReadResult,
  type SurfaceClient,
} from '../src/index.ts';

type AssertTrue<T extends true> = T;
type AssertFalse<T extends false> = T;

describe('L0 Amendment 46 (memory-core contracts)', () => {
  test('part 1: LimitsResponse and SurfaceClient.limits()', () => {
    const resolved = mergeLimitsOverrides({});
    const reply: LimitsResponse = {
      engine_version: '2.0.0-alpha.0',
      limits: resolved.entries,
    };

    type LimitsReturn =
      ReturnType<SurfaceClient['limits']> extends Promise<LimitsResponse> ? true : false;
    const _limitsReturnOk: AssertTrue<LimitsReturn> = true;

    expect(reply.engine_version).toBe('2.0.0-alpha.0');
    expect(reply.limits.length).toBe(Object.keys(DEFAULT_LIMITS).length);
    expect(_limitsReturnOk).toBe(true);
  });

  test('part 3: send_not_confirmed omitted reason, no DirectSendHandoff.receipt, and ack result', () => {
    const omitted: OmittedReason = 'send_not_confirmed';
    const messageReason: NonNullable<FormattedMessage['omitted_reason']> = 'send_not_confirmed';

    type HandoffHasReceipt = 'receipt' extends keyof DirectSendHandoff ? true : false;
    const _noReceipt: AssertFalse<HandoffHasReceipt> = false;

    type AckFn = NonNullable<SurfaceClient['acknowledgeDirectSend']>;
    type AckReturn =
      ReturnType<AckFn> extends Promise<{
        readonly acknowledged: true;
        readonly result: ReadResult;
      }>
        ? true
        : false;
    const _ackReturnOk: AssertTrue<AckReturn> = true;

    const handoff: DirectSendHandoff = {
      delivery_id: 'del-a46',
      owner_target: 'chat:owner',
      mode: 'inline_parts',
      parts: [{ index: 1, total: 1, text: 'hello' }],
    };

    expect(omitted).toBe('send_not_confirmed');
    expect(messageReason).toBe('send_not_confirmed');
    expect(handoff.delivery_id).toBe('del-a46');
    expect(_noReceipt).toBe(false);
    expect(_ackReturnOk).toBe(true);
  });

  test('part 5: Queue.withConnector signature and no-side-doors method list', () => {
    type WithConnParams = Parameters<Queue['withConnector']>;
    type AccountParamOk = WithConnParams[0] extends string ? true : false;
    type FnParams = Parameters<WithConnParams[1]>;
    type ConnectorParamOk = FnParams[0] extends Connector ? true : false;
    type ContextParamOk = FnParams[1] extends ConnectorContext ? true : false;

    const _accountOk: AssertTrue<AccountParamOk> = true;
    const _connectorOk: AssertTrue<ConnectorParamOk> = true;
    const _contextOk: AssertTrue<ContextParamOk> = true;

    expect(_accountOk).toBe(true);
    expect(_connectorOk).toBe(true);
    expect(_contextOk).toBe(true);
    expect(QUEUE_CONTRACT_METHODS).toContain('withConnector');
  });
});
