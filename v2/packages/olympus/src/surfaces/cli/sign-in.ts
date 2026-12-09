// Terminal sign-in registration (`olympus sign-in <source>`, Lane L16, Amendment 44).
// Prompts without echo and posts directly to POST /v1/sign-in/secret with the CLI bearer token.

import {
  ENGINE_V1_ROUTES,
  type ApiErrorCode,
  type ApiErrorResponse,
  type SignInSecretRequest,
} from '../../engine/api-types.ts';
import { type InstallFacts, surfaceTokenPath } from '../../install-defaults.ts';
import { EngineUnavailableError, readSurfaceToken, resolveSurfaceInstall } from '../mcp/client.ts';

export interface CliSignInResult {
  readonly ok: true;
  readonly source: string;
}

export interface CliSignInOptions {
  readonly source: string;
  readonly dataDir?: string;
  readonly port?: number;
  readonly installFacts?: InstallFacts;
  readonly fetchImpl?: typeof fetch;
  readonly promptValues?: () => Promise<{
    readonly clientId: string;
    readonly clientSecret: string;
  }>;
}

interface TtyReadable {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): void;
  resume(): void;
  pause(): void;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

const SIGN_IN_ERROR_LINES: Readonly<Record<ApiErrorCode, string>> = {
  unauthorized: 'Sign-in registration refused: invalid or missing CLI token.',
  forbidden: 'Sign-in registration refused: this token cannot save app credentials.',
  not_found: 'Sign-in registration failed: unknown source.',
  bad_request: 'Sign-in registration failed: invalid source or app registration.',
  unlock_required: 'Sign-in registration refused: dashboard unlock is required.',
  fresh_touch_required: 'Sign-in registration refused: fresh dashboard touch is required.',
  approval_required: 'Sign-in registration refused: owner approval is required.',
  spending_cap_reached: 'Sign-in registration refused: spending cap reached.',
  rate_limited: 'Sign-in registration refused: too many requests; try again later.',
  engine_unavailable: 'Sign-in registration failed: Olympus engine is unavailable.',
  internal_error: 'Sign-in registration failed: engine error.',
};

const DEFAULT_SIGN_IN_ERROR = 'Sign-in registration failed.';

function fixedErrorLine(code: unknown): string {
  return typeof code === 'string' && Object.hasOwn(SIGN_IN_ERROR_LINES, code)
    ? SIGN_IN_ERROR_LINES[code as ApiErrorCode]
    : DEFAULT_SIGN_IN_ERROR;
}

function readHiddenLine(
  stdin: TtyReadable,
  stdout: { write(chunk: string): boolean },
  prompt: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chars: string[] = [];
    const finish = (cb: () => void): void => {
      stdin.off('data', onData);
      stdout.write('\n');
      cb();
    };
    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          finish(() => resolve(chars.join('')));
          return;
        }
        if (ch === '\u0003') {
          finish(() => reject(new Error('Sign-in registration cancelled.')));
          return;
        }
        if (ch === '\u007f' || ch === '\b') chars.pop();
        else if (ch >= ' ') chars.push(ch);
      }
    };
    stdin.on('data', onData);
    stdout.write(prompt);
  });
}

async function promptAppCredentials(): Promise<{
  readonly clientId: string;
  readonly clientSecret: string;
}> {
  const stdin = process.stdin as unknown as TtyReadable;
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('olympus sign-in requires an interactive terminal.');
  }
  stdin.setRawMode(true);
  stdin.resume();
  try {
    const clientId = (await readHiddenLine(stdin, process.stdout, 'App client ID: ')).trim();
    const clientSecret = (
      await readHiddenLine(stdin, process.stdout, 'App client secret: ')
    ).trim();
    return { clientId, clientSecret };
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

export async function runCliSignIn(options: CliSignInOptions): Promise<CliSignInResult> {
  const source = options.source.trim();
  if (!source) throw new Error('sign-in requires a source.');
  const install = resolveSurfaceInstall(
    { dataDir: options.dataDir, port: options.port },
    options.installFacts,
  );
  const token = await readSurfaceToken(surfaceTokenPath(install.dataDir, 'cli'));
  if (!token) throw new Error('CLI bearer token is missing. Run `olympus setup` first.');

  const { clientId, clientSecret } = options.promptValues
    ? await options.promptValues()
    : await promptAppCredentials();
  if (!clientId) throw new Error('App client ID cannot be empty.');

  const payload: SignInSecretRequest = {
    kind: 'oauth_app',
    source,
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
  };
  const fetchFn = options.fetchImpl ?? fetch;
  const url = `http://${install.host}:${install.port}${ENGINE_V1_ROUTES.signInSecret}`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'manual',
    });
  } catch (err) {
    throw new EngineUnavailableError(err);
  }
  if (!response.ok) {
    let code: unknown;
    try {
      const errBody = (await response.json()) as Partial<ApiErrorResponse>;
      code = errBody.error?.code;
    } catch {
      // Keep fixed safe error message without reading server text.
    }
    throw new Error(fixedErrorLine(code));
  }
  return { ok: true, source };
}

export const formatSignInPlain = (result: CliSignInResult): string =>
  `Saved app registration for ${result.source}.\n`;
