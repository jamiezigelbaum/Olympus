#!/usr/bin/env bun
/**
 * M0 Test 9 — Move Telegram Telethon session from v1 to v2 `credentials.enc`.
 *
 * Precondition: v1's Telegram capture service on this test machine MUST be
 * stopped first (Rule 6: one machine/process per live session).
 *
 * Reads v1's `api_id`, `api_hash`, and `.session` SQLite bytes read-only,
 * stores them encrypted in v2 `credentials.enc`, materializes the moved
 * `.session` into an isolated `0600` temp file, runs one cheap read-only check
 * (`telegram-check.py`), disconnects, and optionally checks v1's untouched
 * session sequentially after. Prints NO value.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  CredentialsEncStore,
  writeFileAtomicSync,
  type TelegramSessionCredentialEntry,
} from '../common/credentials-enc.ts';
import { assertValidResult } from '../common/validate-result.ts';
import {
  SIGNIN_CODES,
  SIGNIN_PROBE_RESULT_SCHEMA,
  type SigninCode,
  type SigninMoveResult,
} from './schema.ts';
import {
  locateV1TelegramSession,
  parseCommonCliArgs,
  readV1SecretsFileReadOnly,
  readV1WorkerEnvReadOnly,
  resolveV1Locations,
  type V1Locations,
} from './v1-reader.ts';

export type TelegramChecker = (input: {
  sessionPath: string;
  apiId: number;
  apiHash: string;
}) => { ok: boolean; code: SigninCode };

function toKnownCode(raw: unknown, fallback: SigninCode): SigninCode {
  if (typeof raw === 'string' && (SIGNIN_CODES as readonly string[]).includes(raw)) {
    return raw as SigninCode;
  }
  return fallback;
}

export function defaultTelegramChecker(pythonBin: string): TelegramChecker {
  const helperPath = resolve(dirname(import.meta.path), 'telegram-check.py');
  return ({ sessionPath, apiId, apiHash }) => {
    const res = spawnSync(pythonBin, [helperPath], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        OLYMPUS_TELEGRAM_SESSION_PATH: sessionPath,
        OLYMPUS_TELEGRAM_API_ID: String(apiId),
        OLYMPUS_TELEGRAM_API_HASH: apiHash,
      },
    });
    if (res.error) return { ok: false, code: 'telegram_check_failed' };
    try {
      const parsed = JSON.parse((res.stdout || '').trim()) as { ok?: unknown; code?: unknown };
      return {
        ok: parsed.ok === true,
        code: toKnownCode(parsed.code, parsed.ok === true ? 'ok' : 'telegram_check_failed'),
      };
    } catch {
      return { ok: false, code: 'telegram_check_failed' };
    }
  };
}

export function runMoveTelegram(options: {
  v1: V1Locations;
  v2Dir: string;
  sessionPathOverride?: string;
  pythonBin?: string;
  checkV1After?: boolean;
  checker?: TelegramChecker;
}): SigninMoveResult {
  const located = locateV1TelegramSession(options.v1, options.sessionPathOverride);
  if (!located.path) {
    return validate({
      source: 'telegram',
      tested: false,
      moved_works: false,
      code: 'missing_session_file',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'local_session',
      tied_to_v1_client_or_address: null,
    });
  }

  const secretRead = readV1SecretsFileReadOnly(options.v1);
  const workerEnv = readV1WorkerEnvReadOnly(options.v1);
  const apiIdStr =
    secretRead.secrets['telegram.personal.app.api_id']?.trim()
    || workerEnv.OLYMPUS_TELEGRAM_API_ID?.trim()
    || process.env.OLYMPUS_TELEGRAM_API_ID?.trim();
  const apiHash =
    secretRead.secrets['telegram.personal.app.api_hash']?.trim()
    || workerEnv.OLYMPUS_TELEGRAM_API_HASH?.trim()
    || process.env.OLYMPUS_TELEGRAM_API_HASH?.trim();

  if (!apiIdStr || !/^\d+$/.test(apiIdStr) || !apiHash) {
    return validate({
      source: 'telegram',
      tested: false,
      moved_works: false,
      code: 'missing_telegram_app_creds',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'local_session',
      tied_to_v1_client_or_address: null,
    });
  }

  const apiId = Number(apiIdStr);
  const sessionBytes = readFileSync(located.path);
  const store = new CredentialsEncStore({
    credentialsPath: join(options.v2Dir, 'credentials.enc'),
    keyFilePath: join(options.v2Dir, 'credentials.key'),
  });

  const entry: TelegramSessionCredentialEntry = {
    kind: 'telegram_session',
    source: 'telegram',
    handle: 'telegram.personal',
    api_id: apiId,
    api_hash: apiHash,
    session_sqlite_b64: sessionBytes.toString('base64'),
    updated_at_ms: Date.now(),
  };

  try {
    store.setAccount('telegram.primary', entry);
  } catch {
    return validate({
      source: 'telegram',
      tested: true,
      moved_works: false,
      code: 'credentials_enc_write_failed',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'local_session',
      tied_to_v1_client_or_address: null,
    });
  }

  const loaded = store.getAccount('telegram.primary');
  if (!loaded || loaded.kind !== 'telegram_session') {
    return validate({
      source: 'telegram',
      tested: true,
      moved_works: false,
      code: 'credentials_enc_read_failed',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'local_session',
      tied_to_v1_client_or_address: null,
    });
  }

  const checker = options.checker ?? defaultTelegramChecker(options.pythonBin ?? 'python3');
  const stageDir = mkdtempSync(join(tmpdir(), 'm0-t9-tg-'));
  let movedOutcome: { ok: boolean; code: SigninCode };
  try {
    const materialized = join(stageDir, 'moved.session');
    writeFileAtomicSync(materialized, Buffer.from(loaded.session_sqlite_b64, 'base64'), 0o600);
    movedOutcome = checker({
      sessionPath: materialized,
      apiId: loaded.api_id,
      apiHash: loaded.api_hash,
    });
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  // Sequentially check v1's untouched copy after the moved copy disconnected.
  let v1WorksAfter: boolean | null = null;
  let v1AfterCode: SigninCode | null = null;
  if (options.checkV1After !== false) {
    const v1Outcome = checker({
      sessionPath: located.path,
      apiId,
      apiHash,
    });
    v1WorksAfter = v1Outcome.ok;
    v1AfterCode = v1Outcome.code;
  }

  return validate({
    source: 'telegram',
    tested: true,
    moved_works: movedOutcome.ok,
    code: movedOutcome.code,
    v1_works_after: v1WorksAfter,
    v1_after_code: v1AfterCode,
    rotated_refresh_token: null,
    provenance: 'local_session',
    tied_to_v1_client_or_address: false,
  });
}

function validate(result: SigninMoveResult): SigninMoveResult {
  assertValidResult(result, SIGNIN_PROBE_RESULT_SCHEMA);
  return result;
}

if (import.meta.main) {
  const cli = parseCommonCliArgs(process.argv.slice(2));
  const v1 = resolveV1Locations({
    ...(cli.configDir ? { configDir: cli.configDir } : {}),
    ...(cli.dataDir ? { dataDir: cli.dataDir } : {}),
    ...(cli.captureDir ? { captureDir: cli.captureDir } : {}),
    ...(cli.stateDir ? { stateDir: cli.stateDir } : {}),
  });
  const result = runMoveTelegram({
    v1,
    v2Dir: cli.v2Dir,
    checkV1After: cli.checkV1After,
    ...(cli.extra['session-path'] ? { sessionPathOverride: cli.extra['session-path'] } : {}),
    ...(cli.extra['python'] ? { pythonBin: cli.extra['python'] } : {}),
  });
  const text = JSON.stringify(result, null, 2) + '\n';
  if (cli.outPath) {
    mkdirSync(dirname(cli.outPath), { recursive: true });
    writeFileSync(cli.outPath, text, 'utf8');
  } else {
    process.stdout.write(text);
  }
}
