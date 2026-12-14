// Verifies model failures (HTTP 502 model_error) never masquerade as "Olympus isn't running".

import { describe, expect, test } from '../../../../testkit.ts';
import {
  EngineApiError,
  EngineUnavailableError,
  transportJson,
} from '../../src/surfaces/http-client.ts';
import {
  ENGINE_UNAVAILABLE_MESSAGE,
  REFUSAL_MESSAGES,
} from '../../src/surfaces/openclaw/http.ts';

describe('model_error HTTP 502 mapping', () => {
  test('OpenClaw fixedMessages client reports model_error instead of engine unavailable', async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: { code: 'model_error', message: 'delphi-source-answer: HTTP 400' },
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await transportJson(
        {
          baseUrl: 'http://127.0.0.1:18760',
          fetchFn,
          fixedMessages: REFUSAL_MESSAGES,
          unavailableMessage: ENGINE_UNAVAILABLE_MESSAGE,
        },
        'POST',
        '/v1/verbs/answer',
        { input: { question: 'check inbox' } },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught instanceof EngineApiError).toBe(true);
    expect(caught instanceof EngineUnavailableError).toBe(false);
    const apiErr = caught as EngineApiError;
    expect(apiErr.code).toBe('model_error');
    expect(apiErr.status).toBe(502);
    expect(apiErr.message).toContain('Olympus is still running');
    expect(apiErr.message).not.toContain("isn't running");
  });

  test('non-fixedMessages client preserves provider error detail on HTTP 502 model_error', async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'model_error',
            message: 'tinfoil-qwen: HTTP 402 — out of credits',
          },
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await transportJson(
        {
          baseUrl: 'http://127.0.0.1:18760',
          fetchFn,
        },
        'POST',
        '/v1/verbs/answer',
        { input: { question: 'check inbox' } },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught instanceof EngineApiError).toBe(true);
    expect(caught instanceof EngineUnavailableError).toBe(false);
    const apiErr = caught as EngineApiError;
    expect(apiErr.code).toBe('model_error');
    expect(apiErr.status).toBe(502);
    expect(apiErr.message).toBe('tinfoil-qwen: HTTP 402 — out of credits');
  });
});
